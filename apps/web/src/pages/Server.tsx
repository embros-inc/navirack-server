import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { LineChart } from '../components/LineChart';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { get } from '../api';
import { fmtDate, Loading, PageHeader } from '../components/ui';
import { Gauge } from './Mail';

const JOBS: Record<string, string> = { backups: 'Sauvegardes', retention: 'Rétention des sauvegardes', reconcile: 'Réconciliation avec le moteur', catalog: 'Catalogue des versions', 'security-scan': 'Analyse de sécurité', scans: 'Analyse de sécurité', 'security-digest': 'Résumé sécurité', 'log-retention': 'Purge des journaux', usage: 'Mesure des ressources', uptime: 'Disponibilité des sites', 'wp-auto-update': 'Mises à jour WordPress automatiques', certificates: 'Certificats HTTPS', 'host-sample': 'Mesure du serveur et accès SSH', 'host-rollup': 'Moyennes horaires du serveur', 'log-archive': 'Archives compressées des journaux', cron: 'Tâches planifiées des sites' };

export function ServerPage() {
  const q = useQuery({ queryKey: ['server'], queryFn: () => get('/server'), refetchInterval: 15_000 });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  const memUsed = d.host.mem_total_mb - d.host.mem_free_mb;
  return (
    <>
      <PageHeader title="Serveur" subtitle={`${d.host.hostname} · ${d.host.cpus} processeur(s) · démarré depuis ${d.host.uptime_h} h · panneau ${d.panel.version} (schéma ${d.panel.schema})`} />
      <div className="mb-6 grid gap-4 md:grid-cols-3">
        <section className="card space-y-3 p-4"><h3 className="text-sm font-semibold">Machine</h3>
          <Gauge label="Mémoire (Mo)" used={memUsed} max={d.host.mem_total_mb} />
          {d.host.disk && <Gauge label="Disque (Go)" used={d.host.disk.total_gb - d.host.disk.free_gb} max={d.host.disk.total_gb} />}
          <div className="text-xs text-stone-600">Charge 1 / 5 / 15 min : <span className="font-mono">{d.host.load.join(' · ')}</span> <span className="text-stone-400">({d.host.cpus} cœurs)</span></div>
        </section>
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
      <section className="card mb-6 p-4 text-sm">
        <h3 className="mb-2 text-sm font-semibold">Système d'exploitation</h3>
        {!d.system ? <p className="text-stone-500">Disponible quand l'agent serveur est installé sur l'hôte (le panneau tourne dans un conteneur et ne voit pas les paquets du système).</p> : (
          <div className="flex flex-wrap items-start gap-x-8 gap-y-2">
            <div><div className="text-stone-500">Système</div><div className="font-medium">{d.system.os}</div><div className="text-xs text-stone-500">noyau {d.system.kernel}</div></div>
            <div><div className="text-stone-500">Mises à jour en attente</div><div className="font-medium">{d.system.updates}{d.system.security_updates > 0 && <span className="text-red-700"> dont {d.system.security_updates} de sécurité</span>}</div></div>
            <div><div className="text-stone-500">Redémarrage</div><div className={d.system.reboot_required ? 'font-medium text-amber-700' : 'font-medium'}>{d.system.reboot_required ? 'nécessaire (noyau ou bibliothèques mis à jour)' : 'non nécessaire'}</div></div>
            <div><div className="text-stone-500">Mises à jour de sécurité automatiques</div><div className={d.system.auto_security_updates === false ? 'font-medium text-amber-700' : 'font-medium'}>{d.system.auto_security_updates == null ? 'inconnu' : d.system.auto_security_updates ? 'activées' : 'désactivées'}</div>
              {d.system.auto_security_updates === false && <div className="text-xs text-stone-500">Option <span className="font-mono">--security-updates</span> de l'installeur.</div>}</div>
            <div className="text-xs text-stone-400 sm:ml-auto">Vérifié le {fmtDate(d.system.checked_at)}</div>
          </div>
        )}
      </section>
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
