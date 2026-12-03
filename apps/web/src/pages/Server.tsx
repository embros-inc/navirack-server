import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { LineChart } from '../components/LineChart';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { get } from '../api';
import { fmtDate, Loading, PageHeader } from '../components/ui';
import { Gauge } from './Mail';
import { Bar, JoinCommand, ServerAdmin, STATUS } from './Servers';
import { useMe } from '../me';

const JOBS: Record<string, string> = { backups: 'Sauvegardes', retention: 'Rétention des sauvegardes', reconcile: 'Réconciliation avec le moteur', catalog: 'Catalogue des versions', 'security-scan': 'Analyse de sécurité', scans: 'Analyse de sécurité', 'security-digest': 'Résumé sécurité', 'log-retention': 'Purge des journaux', usage: 'Mesure des ressources', uptime: 'Disponibilité des sites', 'wp-auto-update': 'Mises à jour WordPress automatiques', certificates: 'Certificats HTTPS', 'host-sample': 'Mesure du serveur et accès SSH', 'host-rollup': 'Moyennes horaires du serveur', 'log-archive': 'Archives compressées des journaux', cron: 'Tâches planifiées des sites' };

/** Old address of the main server's page: now /servers/<id>. */
export function LegacyServerRedirect() {
  const q = useQuery({ queryKey: ['servers'], queryFn: () => get('/servers') });
  if (!q.data) return <Loading error={q.error} />;
  const local = q.data.find((s: any) => s.is_local);
  return <Navigate to={local ? `/servers/${local.id}` : '/servers'} replace />;
}

/** One server: placement and administration, then the machine's health. */
export function ServerPage() {
  const { id } = useParams();
  const me = useMe();
  const [join, setJoin] = useState<any>(null);
  const q = useQuery({ queryKey: ['servers', id], queryFn: () => get(`/servers/${id}`), refetchInterval: 30_000 });
  if (!q.data) return <Loading error={q.error} />;
  const s = q.data.server;
  return (
    <>
      <div className="mb-1 text-xs text-stone-500"><Link to="/servers" className="hover:underline">Serveurs</Link> /</div>
      <PageHeader title={<>{s.name}{s.is_local && <span className="ml-2 align-middle rounded bg-stone-100 px-1.5 py-0.5 text-xs font-normal text-stone-600">principal</span>}</>}
        subtitle={`${STATUS[s.status]} · ${s.is_local ? 'héberge le panneau' : s.agent_ok ? `agent ${s.agent_version ?? '—'} connecté` : s.agent_seen_at ? `agent déconnecté depuis le ${fmtDate(s.agent_seen_at)}` : 'agent jamais connecté'}`}
        actions={me.role === 'superadmin' && <div className="flex flex-wrap items-center gap-1"><ServerAdmin s={s} onJoin={setJoin} /></div>} />
      {join && <JoinCommand join={join} />}
      <section className="card mb-6 grid gap-x-8 gap-y-3 p-4 md:grid-cols-2" aria-label="Placement des sites">
        <Bar label="Environnements placés ici" used={s.sites} max={s.capacity_sites} unit="" />
        <Bar label="Mémoire réservée par les forfaits" used={s.memory_mb} max={s.capacity_memory_mb} unit=" Mo" />
      </section>
      {s.is_local ? <LocalHealth /> : <RemoteHealth d={q.data} />}
    </>
  );
}

function Machine({ host }: { host: any }) {
  const memUsed = host.mem_total_mb - host.mem_free_mb;
  return (
    <section className="card space-y-3 p-4"><h3 className="text-sm font-semibold">Machine</h3>
      <Gauge label="Mémoire (Mo)" used={memUsed} max={host.mem_total_mb} />
      {host.disk && <Gauge label="Disque (Go)" used={host.disk.total_gb - host.disk.free_gb} max={host.disk.total_gb} />}
      <div className="text-xs text-stone-600">Charge 1 / 5 / 15 min : <span className="font-mono">{host.load.join(' · ')}</span> <span className="text-stone-400">({host.cpus} cœurs)</span></div>
    </section>
  );
}

function SystemSection({ system, className = 'mb-6' }: { system: any; className?: string }) {
  return (
    <section className={`card p-4 text-sm ${className}`}>
      <h3 className="mb-2 text-sm font-semibold">Système d'exploitation</h3>
      {!system ? <p className="text-stone-500">Disponible quand l'agent serveur est installé sur l'hôte (le panneau tourne dans un conteneur et ne voit pas les paquets du système).</p> : (
        <div className="flex flex-wrap items-start gap-x-8 gap-y-2">
          <div><div className="text-stone-500">Système</div><div className="font-medium">{system.os}</div><div className="text-xs text-stone-500">noyau {system.kernel}</div></div>
          <div><div className="text-stone-500">Mises à jour en attente</div><div className="font-medium">{system.updates}{system.security_updates > 0 && <span className="text-red-700"> dont {system.security_updates} de sécurité</span>}</div></div>
          <div><div className="text-stone-500">Redémarrage</div><div className={system.reboot_required ? 'font-medium text-amber-700' : 'font-medium'}>{system.reboot_required ? 'nécessaire (noyau ou bibliothèques mis à jour)' : 'non nécessaire'}</div></div>
          <div><div className="text-stone-500">Mises à jour de sécurité automatiques</div><div className={system.auto_security_updates === false ? 'font-medium text-amber-700' : 'font-medium'}>{system.auto_security_updates == null ? 'inconnu' : system.auto_security_updates ? 'activées' : 'désactivées'}</div>
            {system.auto_security_updates === false && <div className="text-xs text-stone-500">Option <span className="font-mono">--security-updates</span> de l'installeur.</div>}</div>
          <div className="text-xs text-stone-400 sm:ml-auto">Vérifié le {fmtDate(system.checked_at)}</div>
        </div>
      )}
    </section>
  );
}

/** A secondary server, as its agent reports it. */
function RemoteHealth({ d }: { d: any }) {
  if (!d.server.agent_ok) return <div className="card p-4 text-sm text-stone-600">L'agent de ce serveur ne s'est pas connecté récemment : son état ne peut pas être lu. Vérifiez que le service <span className="font-mono">gsm-agent</span> tourne sur la machine et qu'elle joint le panneau en HTTPS.</div>;
  const old = d.error && /unknown method/.test(d.error);
  return (
    <>
      {d.error && <div className="card mb-4 p-4 text-sm text-amber-800">{old ? "L'agent de ce serveur est trop ancien pour transmettre l'état de la machine. Relancez l'installeur avec --join pour le mettre à jour." : `Lecture incomplète : ${d.error}`}</div>}
      {d.host && <p className="mb-3 text-sm text-stone-500">{d.host.hostname} · {d.host.cpus} processeur(s) · démarré depuis {d.host.uptime_h} h</p>}
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        {d.host && <Machine host={d.host} />}
        <SystemSection system={d.system} className={d.host ? 'md:col-span-2' : 'md:col-span-3'} />
      </div>
      <p className="text-xs text-stone-500">L'historique des ressources, les services reliés et les tâches automatiques concernent le serveur principal, qui fait tourner le panneau.</p>
    </>
  );
}

/** The panel's own host: machine, panel internals, history, services and scheduled jobs. */
function LocalHealth() {
  const q = useQuery({ queryKey: ['server'], queryFn: () => get('/server'), refetchInterval: 15_000 });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  return (
    <>
      <p className="mb-3 text-sm text-stone-500">{d.host.hostname} · {d.host.cpus} processeur(s) · démarré depuis {d.host.uptime_h} h · panneau {d.panel.version} (schéma {d.panel.schema})</p>
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <Machine host={d.host} />
        <section className="card p-4 text-sm"><h3 className="mb-2 text-sm font-semibold">Panneau</h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            <dt className="text-stone-500">Mémoire</dt><dd>{d.panel.rss_mb} Mo</dd>
            <dt className="text-stone-500">Base</dt><dd>{d.database.size_mb} Mo · {d.database.latency_ms} ms</dd>
            <dt className="text-stone-500">File d'opérations</dt><dd>{d.queue.running} en cours, {d.queue.queued} en attente{d.queue.oldest_queued_s > 300 && <span className="text-amber-700"> (la plus ancienne depuis {Math.round(d.queue.oldest_queued_s / 60)} min)</span>}</dd>
            <dt className="text-stone-500">Échecs (24 h)</dt><dd className={d.queue.failed_24h ? 'text-red-700' : ''}>{d.queue.failed_24h}</dd>
            <dt className="text-stone-500">E-mails en attente</dt><dd>{d.outbox.queued}{d.outbox.failed > 0 && <span className="text-red-700"> · {d.outbox.failed} en échec</span>}</dd>
          </dl>
        </section>
        <section className="card p-4 text-sm"><h3 className="mb-2 text-sm font-semibold">Hébergé</h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            <dt className="text-stone-500">Clients</dt><dd>{d.counts.clients}</dd><dt className="text-stone-500">Sites</dt><dd>{d.counts.sites}</dd>
            <dt className="text-stone-500">Environnements</dt><dd>{d.counts.running} en ligne / {d.counts.environments}</dd><dt className="text-stone-500">Boîtes mail</dt><dd>{d.counts.mailboxes}</dd>
          </dl>
        </section>
      </div>
      <History />
      <SystemSection system={d.system} />
      <div className="grid gap-4 md:grid-cols-2">
        <section><h3 className="mb-2 text-sm font-semibold">Services reliés</h3>
          <div className="card divide-y divide-stone-100">{d.services.map((s: any) => (
            <div key={s.name} className="flex items-center gap-3 p-3 text-sm">
              {s.ok ? <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" /> : <CircleAlert className="h-5 w-5 shrink-0 text-red-600" />}
              <div className="min-w-0"><div className="font-medium">{s.name} <span className="font-normal text-stone-400">({s.driver})</span></div>{s.detail && <div className="truncate text-xs text-stone-500">{s.detail}</div>}</div>
            </div>
          ))}</div>
        </section>
        <section><h3 className="mb-2 text-sm font-semibold">Tâches automatiques (dernière exécution)</h3>
          <div className="card divide-y divide-stone-100 text-sm">{d.scheduler.length === 0 ? <div className="p-3 text-stone-500">Aucune exécution pour l'instant.</div> : d.scheduler.map((j: any) => (
            <div key={j.job} className="flex justify-between gap-3 p-3"><span>{JOBS[j.job] ?? j.job}</span><span className="text-xs text-stone-500">{fmtDate(j.last_run)}</span></div>
          ))}</div>
        </section>
      </div>
    </>
  );
}


const RANGES: [string, string][] = [['24h', '24 heures'], ['7d', '7 jours'], ['30d', '30 jours']];

function History() {
  const [range, setRange] = useState('24h');
  const q = useQuery({ queryKey: ['server', 'metrics', range], queryFn: () => get(`/server/metrics?range=${range}`), refetchInterval: range === '24h' ? 60_000 : false });
  const pts = q.data?.points ?? [];
  const fmt1 = (v: number) => v.toLocaleString('fr-FR', { maximumFractionDigits: 1 });
  return (
    <section className="card mb-6 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Historique {q.data && <span className="font-normal text-stone-500">(pas de {q.data.step})</span>}</h3>
        <div role="group" aria-label="Période" className="flex gap-1">{RANGES.map(([k, label]) => (
          <button key={k} type="button" aria-pressed={range === k} onClick={() => setRange(k)}
            className={`rounded-full border px-3 py-1 text-xs ${range === k ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{label}</button>
        ))}</div>
      </div>
      {q.isLoading ? <p className="text-sm text-stone-500">Chargement…</p> : pts.length < 2 ? <p className="text-sm text-stone-500">Les mesures commencent : une par minute. Revenez dans quelques minutes{range !== '24h' && ' (les moyennes horaires apparaissent après la première heure)'}.</p> : (
        <div className="grid gap-5 lg:grid-cols-3">
          <LineChart title="Processeur (moyenne)" unit="%" max={100} format={fmt1} points={pts.map((p: any) => ({ t: p.t, v: p.cpu }))} extra={(i) => `pic ${fmt1(pts[i].cpu_max)} % · charge ${fmt1(pts[i].load)}`} />
          <LineChart title="Mémoire utilisée" unit="Mo" format={(v) => Math.round(v).toLocaleString('fr-FR')} reference={pts.at(-1).mem_total} referenceLabel="mémoire totale" points={pts.map((p: any) => ({ t: p.t, v: p.mem }))} extra={(i) => `panneau ${pts[i].panel} Mo`} />
          <LineChart title="Disque utilisé" unit="Go" format={fmt1} reference={pts.at(-1).disk_total} referenceLabel="taille du disque" points={pts.map((p: any) => ({ t: p.t, v: p.disk }))} />
        </div>
      )}
    </section>
  );
}
