import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Loading, PageHeader, Status, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { useCan } from '../can';

const PRIO: Record<string, string> = {
  P0: 'bg-red-600 text-white', P1: 'bg-orange-100 text-orange-800 ring-1 ring-orange-200', P2: 'bg-amber-50 text-amber-800 ring-1 ring-amber-200', P3: 'bg-stone-100 text-stone-600',
};
export const Prio = ({ p }: { p: string }) => <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${PRIO[p]}`}>{p}</span>;

export function SecurityPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['security'], queryFn: () => get('/security'), refetchInterval: 10_000 });
  const fixAll = useMutation({
    mutationFn: (ref: string) => post('/vulnerabilities/fix-all', { ref }),
    onSuccess: (r: any) => { toast(`Correctif programmé sur ${r.queued} site(s) : sauvegarde, mise à jour, contrôle`); queryClient.invalidateQueries({ queryKey: ['security'] }); },
  });
  const feed = useMutation({ mutationFn: () => post('/security/feed/sync'), onSuccess: (r: any) => toast(`${r.vulnerabilities} vulnérabilités chargées, ${r.opened} nouvelle(s) alerte(s)`), onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const groups = new Map<string, any[]>();
  for (const f of q.data.findings) groups.set(f.ref, [...(groups.get(f.ref) ?? []), f]);
  return (
    <>
      <PageHeader title="Sécurité" subtitle="Failles et fichiers suspects ouverts, tous sites confondus." actions={isStaff(me) && <button className="btn-ghost" disabled={feed.isPending} onClick={() => feed.mutate()}>Mettre à jour la base de vulnérabilités</button>} />
      <div className="mb-6 grid grid-cols-4 gap-3">
        {['P0', 'P1', 'P2', 'P3'].map((p) => (
          <div key={p} className="card p-4"><div className="flex items-center justify-between"><Prio p={p} /><span className="text-xs text-stone-500">{({ P0: 'immédiat', P1: '< 24 h', P2: '< 7 j', P3: 'régulier' } as any)[p]}</span></div><div className="mt-2 text-2xl font-semibold tabular-nums">{q.data.byPriority[p]}</div></div>
        ))}
      </div>
      {isStaff(me) && <SensitiveFilesDefault superadmin={me?.role === 'superadmin'} />}
      {isStaff(me) && <Intrusions />}
      {isStaff(me) && <HostAccess />}
      {groups.size === 0 ? <Empty>Aucune alerte ouverte.</Empty> : (
        <div className="space-y-3">
          {[...groups.entries()].map(([ref, list]) => (
            <div key={ref} className="card p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2"><Prio p={list[0].priority} /><span className="font-medium">{list[0].title}</span></div>
                  <div className="mt-1 text-xs text-stone-500">{list[0].component} · {list.length} site(s) concerné(s){list[0].fixed_version ? ` · corrigé en ${list[0].fixed_version}` : ' · pas encore de correctif'}</div>
                </div>
                {isStaff(me) && list[0].kind === 'vulnerability' && list[0].fixed_version && (
                  <button className="btn-primary" disabled={fixAll.isPending} onClick={() => { if (confirm(`Corriger sur ${list.length} site(s) ? Une sauvegarde est faite avant chaque mise à jour.`)) fixAll.mutate(ref); }}>Corriger partout</button>
                )}
              </div>
              <ul className="mt-3 divide-y divide-stone-100 text-sm">
                {list.map((f) => (
                  <li key={f.id} className="flex items-center justify-between py-1.5">
                    <Link className="text-brand-700 hover:underline" to={`/environments/${f.environment_id}/security`}>{f.client} — {f.site} ({f.environment_name})</Link>
                    <span className="text-xs text-stone-500">{f.installed_version && `version ${f.installed_version} · `}{fmtDate(f.detected_at)} · <Status task value={f.status === 'fixing' ? 'running' : 'queued'} /></span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

const CLASS: Record<string, string> = { intruder: 'Fichier intrus', core: 'Cœur WordPress', official: 'Extension officielle', premium: 'Extension premium', custom: 'Fichier du client', sensitive: 'Fichier sensible', media: 'Média' };
export function EnvironmentSecurity({ envId }: { envId: number }) {
  const can = useCan();
  const q = useQuery({ queryKey: ['env', envId, 'security'], queryFn: () => get(`/environments/${envId}/security`) });
  const toast = useToast();
  const [ignoring, setIgnoring] = useState<any>(null);
  const [reason, setReason] = useState('');
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId] });
  const scan = useMutation({ mutationFn: () => post(`/environments/${envId}/security/scan`), onSuccess: () => { toast('Analyse lancée'); inv(); } });
  const fix = useMutation({ mutationFn: (id: number) => post(`/findings/${id}/fix`), onSuccess: () => { toast('Correctif programmé'); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const ignore = useMutation({ mutationFn: () => post(`/findings/${ignoring.id}/ignore`, { reason, falsePositive: ignoring.kind === 'malware' }), onSuccess: () => { setIgnoring(null); setReason(''); inv(); } });
  const restore = useMutation({ mutationFn: (id: number) => post(`/quarantine/${id}/restore`), onSuccess: () => { toast('Fichier restauré'); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const open = q.data.findings.filter((f: any) => ['open', 'fixing'].includes(f.status));
  const closed = q.data.findings.filter((f: any) => !['open', 'fixing'].includes(f.status));
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <p className="text-sm text-stone-600">Dernière analyse : {q.data.lastScan ? fmtDate(q.data.lastScan) : 'jamais'}. Une analyse complète a lieu chaque nuit.</p>
        <button className="btn-primary" disabled={scan.isPending} onClick={() => scan.mutate()}>Analyser maintenant</button>
      </div>
      <SensitiveFiles envId={envId} canEdit={can('settings')} />
      <section>
        <h3 className="mb-2 text-sm font-semibold">Alertes ouvertes</h3>
        {open.length === 0 ? <Empty>Aucune alerte ouverte.</Empty> : (
          <div className="card divide-y divide-stone-100">
            {open.map((f: any) => (
              <div key={f.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2"><Prio p={f.priority} /><span className="truncate text-sm font-medium">{f.title}</span></div>
                  <div className="mt-0.5 text-xs text-stone-500">
                    {f.kind === 'malware' ? `${CLASS[f.component] ?? f.component} — à valider : retrait du code injecté à partir de la dernière version saine (jamais de suppression)` : `${f.component} ${f.installed_version}${f.fixed_version ? ` → ${f.fixed_version}` : ' — pas encore de correctif (protection WAF recommandée)'}`}
                    {f.details?.last_fix === 'rolled_back' && <span className="ml-2 text-red-700">dernière tentative annulée (site en erreur après mise à jour)</span>}
                  </div>
                </div>
                <div className="flex gap-2">
                  {can('deploy') && f.kind === 'vulnerability' && f.fixed_version && <button className="btn-primary" disabled={fix.isPending || f.status === 'fixing'} onClick={() => fix.mutate(f.id)}>{f.status === 'fixing' ? 'Correction…' : 'Corriger'}</button>}
                  {can('deploy') && <button className="btn-ghost" onClick={() => setIgnoring(f)}>{f.kind === 'malware' ? 'Faux positif' : 'Ignorer'}</button>}
                </div>
              </div>
            ))}
          </div>
        )}
        {ignoring && (
          <form className="card mt-3 flex items-end gap-2 p-3" onSubmit={(e) => { e.preventDefault(); ignore.mutate(); }}>
            <div className="flex-1"><label className="label">Motif (journalisé)</label><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} minLength={5} required /></div>
            <button className="btn-ghost" type="button" onClick={() => setIgnoring(null)}>Annuler</button><button className="btn-primary">Confirmer</button>
            <div className="w-full"><ErrorBox error={ignore.error} /></div>
          </form>
        )}
      </section>
      <section>
        <h3 className="mb-2 text-sm font-semibold">Quarantaine <span className="font-normal text-stone-500">(restaurable 30 jours)</span></h3>
        {q.data.quarantine.length === 0 ? <Empty>Aucun fichier en quarantaine.</Empty> : (
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Fichier</th><th className="th">Signature</th><th className="th">Date</th><th className="th">État</th><th className="th" /></tr></thead>
            <tbody>{q.data.quarantine.map((x: any) => (
              <tr key={x.id}><td className="td font-mono text-xs">{x.original_path}</td><td className="td text-xs">{x.signature}</td><td className="td text-stone-500">{fmtDate(x.created_at)}</td><td className="td text-xs">{({ held: 'En quarantaine', restored: 'Restauré', deleted: 'Supprimé' } as any)[x.status]}</td>
                <td className="td text-right">{can('deploy') && x.status === 'held' && <button className="text-xs text-brand-700 hover:underline" onClick={() => { if (confirm('Restaurer ce fichier ? Il sera marqué comme faux positif.')) restore.mutate(x.id); }}>Restaurer</button>}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      {q.data.components.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold">Inventaire WordPress</h3>
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Type</th><th className="th">Composant</th><th className="th">Version</th><th className="th">État</th></tr></thead>
            <tbody>{q.data.components.map((c: any) => <tr key={`${c.type}-${c.slug}`}><td className="td text-xs">{c.type}</td><td className="td">{c.slug}{c.premium && <span className="ml-2 rounded bg-violet-50 px-1 text-[10px] text-violet-700">premium</span>}</td><td className="td font-mono text-xs">{c.version}</td><td className="td text-xs">{c.active ? 'actif' : 'inactif'}</td></tr>)}</tbody>
          </table></div>
        </section>
      )}
      {closed.length > 0 && <p className="text-xs text-stone-500">{closed.length} alerte(s) résolue(s) dans l'historique.</p>}
    </div>
  );
}

export function CompliancePage() {
  const q = useQuery({ queryKey: ['compliance'], queryFn: () => get('/compliance') });
  if (!q.data) return <Loading error={q.error} />;
  const icon = { pass: '✓', fail: '✕', unknown: '?', na: '–' } as Record<string, string>;
  const color = { pass: 'text-emerald-600', fail: 'text-red-600', unknown: 'text-amber-600', na: 'text-stone-400' } as Record<string, string>;
  return (
    <>
      <PageHeader title="Conformité" subtitle={`Contrôles techniques automatisés et leur base légale · vérifiés le ${fmtDate(q.data.checkedAt)}. Document de travail : à faire valider par un juriste.`}
        actions={<button className="btn-ghost" onClick={() => queryClient.invalidateQueries({ queryKey: ['compliance'] })}>Revérifier</button>} />
      <div className="card divide-y divide-stone-100">
        {q.data.controls.map((c: any) => (
          <details key={c.id} className="group p-3">
            <summary className="flex cursor-pointer list-none items-center gap-3">
              <span className={`w-5 text-center font-bold ${color[c.status]}`}>{icon[c.status]}</span>
              <span className="w-8 font-mono text-xs text-stone-500">{c.id}</span>
              <span className="flex-1 text-sm font-medium">{c.title}</span>
              <span className="hidden text-xs text-stone-500 md:block">{c.legal.join(' · ')}</span>
            </summary>
            <div className="ml-16 mt-2 space-y-1 text-xs text-stone-600">
              <div><b>Critère :</b> {c.criterion}</div>
              <div><b>Bases légales :</b> {c.legal.join(' ; ')}</div>
              <pre className="overflow-auto rounded bg-stone-50 p-2 font-mono text-[11px]">{JSON.stringify(c.evidence, null, 2)}</pre>
            </div>
          </details>
        ))}
      </div>
    </>
  );
}

export function AbusePage() {
  const q = useQuery({ queryKey: ['abuse'], queryFn: () => get('/abuse') });
  const toast = useToast();
  const decide = useMutation({
    mutationFn: ({ id, status, suspend }: any) => post(`/abuse/${id}/decide`, { status, decision: prompt('Décision motivée (envoyée au client) :') || '', suspendEnvironment: suspend }),
    onSuccess: () => { toast('Décision enregistrée'); queryClient.invalidateQueries({ queryKey: ['abuse'] }); }, onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title="Signalements" subtitle="Contenus illicites signalés via le formulaire public (/signaler). Chaque décision est motivée et journalisée." />
      {q.data.length === 0 ? <Empty>Aucun signalement.</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Réf.</th><th className="th">URL</th><th className="th">Catégorie</th><th className="th">Environnement</th><th className="th">Reçu</th><th className="th">État</th><th className="th" /></tr></thead>
          <tbody>{q.data.map((r: any) => (
            <tr key={r.id}>
              <td className="td font-mono text-xs">SIG-{String(r.id).padStart(6, '0')}</td><td className="td max-w-xs truncate text-xs" title={r.description}>{r.url}</td><td className="td text-xs">{r.category}</td>
              <td className="td text-xs">{r.environment ?? 'non hébergé ici'}</td><td className="td text-xs text-stone-500">{fmtDate(r.created_at)}</td><td className="td text-xs">{r.status}</td>
              <td className="td whitespace-nowrap text-right">{r.status === 'received' && <>
                <button className="mr-2 text-xs text-red-700 hover:underline" onClick={() => decide.mutate({ id: r.id, status: 'actioned', suspend: !!r.environment_id })}>Retenir et suspendre</button>
                <button className="text-xs text-stone-600 hover:underline" onClick={() => decide.mutate({ id: r.id, status: 'rejected', suspend: false })}>Rejeter</button></>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

export function PublicAbusePage() {
  const [f, setF] = useState({ url: '', category: 'phishing', description: '', email: '' });
  const m = useMutation({ mutationFn: () => post('/public/abuse', { ...f, email: f.email || undefined }) });
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <div className="card w-full max-w-lg p-6">
        <h1 className="text-lg font-semibold">Signaler un contenu illicite</h1>
        <p className="mb-4 text-sm text-stone-500">Hameçonnage, logiciel malveillant, contenu illégal, atteinte aux droits d'auteur, spam.</p>
        {m.data ? <p className="rounded bg-emerald-50 p-3 text-sm text-emerald-800">Signalement reçu sous la référence <b>{(m.data as any).reference}</b>. Il sera examiné dans les meilleurs délais.</p> : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
            <div><label className="label">Adresse de la page</label><input className="input" type="url" required value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} /></div>
            <div><label className="label">Catégorie</label><select className="input" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
              <option value="phishing">Hameçonnage</option><option value="malware">Logiciel malveillant</option><option value="illegal">Contenu illégal</option><option value="copyright">Droits d'auteur</option><option value="spam">Spam</option><option value="other">Autre</option></select></div>
            <div><label className="label">Description (motifs du signalement)</label><textarea className="input" rows={4} minLength={20} required value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
            <div><label className="label">Votre e-mail (facultatif, pour être informé de la suite)</label><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></div>
            <ErrorBox error={m.error} />
            <button className="btn-primary" disabled={m.isPending}>Envoyer</button>
          </form>
        )}
      </div>
    </div>
  );
}

const SCENARIOS: Record<string, string> = {
  'crowdsecurity/ssh-bf': 'Force brute SSH', 'crowdsecurity/http-wordpress-scan': 'Scan WordPress', 'crowdsecurity/http-bad-user-agent': 'Robot malveillant',
  'crowdsecurity/http-probing': 'Sondage de pages', 'crowdsecurity/http-sensitive-files': 'Recherche de fichiers sensibles',
};

function Intrusions() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['intrusions'], queryFn: () => get('/security/intrusions'), refetchInterval: 60_000 });
  const unblock = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => post(`/security/intrusions/${id}/unblock`, { reason }),
    onSuccess: () => { toast('Adresse débloquée'); queryClient.invalidateQueries({ queryKey: ['intrusions'] }); },
  });
  if (!q.data) return null;
  return (
    <section className="card mb-6 p-4 text-sm">
      <h3 className="mb-1 font-semibold">Intrusions bloquées</h3>
      {!q.data.available ? <p className="text-stone-500">La prévention d'intrusion (CrowdSec sur l'hôte, via l'agent serveur) n'est pas encore active sur ce serveur.</p>
        : q.data.decisions.length === 0 ? <p className="text-stone-500">Aucune adresse bloquée en ce moment.</p> : (<>
          <p className="mb-2 text-stone-600">{q.data.decisions.length} adresse(s) bloquée(s) : {Object.entries(q.data.byScenario).map(([k, n]) => `${SCENARIOS[k] ?? k} (${n})`).join(', ')}.</p>
          <ul className="divide-y divide-stone-100">{q.data.decisions.map((d: any) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
              <span><span className="font-mono">{d.ip}</span> <span className="text-stone-500">— {SCENARIOS[d.scenario] ?? d.scenario}{d.origin === 'CAPI' ? ' (liste communautaire)' : ` · ${d.events} événement(s)`} · jusqu'au {fmtDate(d.until)}</span></span>
              <button className="btn-ghost" onClick={() => { const reason = prompt(`Débloquer ${d.ip} ? Motif (journalisé) :`); if (reason) unblock.mutate({ id: d.id, reason }); }}>Débloquer</button>
            </li>
          ))}</ul>
        </>)}
      <ErrorBox error={unblock.error} />
    </section>
  );
}

function HostAccess() {
  const [days, setDays] = useState(7);
  const q = useQuery({ queryKey: ['server', 'ssh', days], queryFn: () => get(`/server/ssh?days=${days}`), refetchInterval: 60_000 });
  const ar = useQuery({ queryKey: ['server', 'archives'], queryFn: () => get('/server/archives') });
  if (!q.data) return null;
  const d = q.data;
  const sum = (k: string) => d.perDay.reduce((n: number, x: any) => n + (x[k] ?? 0), 0);
  const kept = ar.data?.archives.filter((a: any) => !a.deleted_at) ?? [];
  return (
    <section className="card mb-6 p-4 text-sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Accès SSH au serveur</h3>
        <div role="group" aria-label="Période" className="flex gap-1">{[7, 30, 90].map((n) => (
          <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)} className={`rounded-full border px-3 py-1 text-xs ${days === n ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{n} jours</button>
        ))}</div>
      </div>
      {!d.available ? <p className="text-stone-500">Le suivi des connexions SSH au serveur démarre avec l'agent serveur installé sur l'hôte.</p> : (<>
        <div className="mb-3 grid grid-cols-3 gap-3">
          <div className="rounded-md bg-stone-50 p-3"><div className="text-xs text-stone-500">Mots de passe refusés</div><div className="text-xl font-semibold tabular-nums">{sum('failures')}</div></div>
          <div className="rounded-md bg-stone-50 p-3"><div className="text-xs text-stone-500">Comptes inexistants essayés</div><div className="text-xl font-semibold tabular-nums">{sum('invalid_users')}</div></div>
          <div className="rounded-md bg-stone-50 p-3"><div className="text-xs text-stone-500">Connexions réussies</div><div className="text-xl font-semibold tabular-nums">{sum('successes')}</div></div>
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-stone-500">Adresses les plus actives</h4>
            {d.top.length === 0 ? <p className="text-stone-500">Aucune tentative refusée.</p> : (
              <table className="w-full"><tbody>{d.top.map((t: any) => (
                <tr key={t.ip} className="border-t border-stone-100">
                  <td className="py-1 font-mono">{t.ip}{t.blocked && <span className="ml-2 rounded bg-emerald-50 px-1.5 py-0.5 font-sans text-xs text-emerald-800">bloquée</span>}</td>
                  <td className="py-1 text-right tabular-nums">{t.attempts}</td>
                  <td className="py-1 pl-3 text-xs text-stone-500">{(t.users ?? []).join(', ')} · {fmtDate(t.last_at)}</td>
                </tr>
              ))}</tbody></table>
            )}
          </div>
          <div>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-stone-500">Connexions réussies</h4>
            {d.logins.length === 0 ? <p className="text-stone-500">Aucune sur la période.</p> : (
              <ul className="divide-y divide-stone-100">{d.logins.map((l: any, i: number) => (
                <li key={i} className="flex flex-wrap justify-between gap-2 py-1">
                  <span><b>{l.username}</b> depuis <span className="font-mono">{l.ip}</span>{l.method && <span className="text-stone-500"> ({l.method})</span>}{l.new_ip && <span className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">nouvelle adresse</span>}</span>
                  <span className="text-xs text-stone-500">{fmtDate(l.at)}</span>
                </li>
              ))}</ul>
            )}
          </div>
        </div>
      </>)}
      {ar.data && (
        <p className="mt-3 border-t border-stone-100 pt-3 text-xs text-stone-500">
          Journaux bruts archivés chaque nuit ({ar.data.compression}) dans <span className="font-mono">{ar.data.location}</span>, gardés {ar.data.retention_days} jours.
          {kept.length > 0 && <> {kept.length} archive(s) : {fmtBytes(Number(ar.data.totals.original))} compressés en {fmtBytes(Number(ar.data.totals.compressed))} ({Math.round((100 * Number(ar.data.totals.compressed)) / Number(ar.data.totals.original))} %).</>}
        </p>
      )}
    </section>
  );
}

const SENSITIVE_EXAMPLES = ['.env', '.git/', '.htaccess', '.htpasswd', 'error_log', '*.log', '*.sql', '*.sql.gz', '*.bak', 'wp-config.php.old', 'composer.json'];

/** Sensitive files of one site: blocked by the proxy unless the client chooses to serve them, with a disclaimer. */
function SensitiveFiles({ envId, canEdit }: { envId: number; canEdit: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'sensitive-files'], queryFn: () => get(`/environments/${envId}/sensitive-files`) });
  const [asking, setAsking] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const save = useMutation({
    mutationFn: (b: { mode: string; accept_waiver?: boolean }) => api('PUT', `/environments/${envId}/sensitive-files`, b),
    onSuccess: (r: any) => {
      setAsking(false); setAccepted(false);
      queryClient.setQueryData(['env', envId, 'sensitive-files'], r);
      toast(r.live ? 'Appliqué tout de suite, sans redémarrage' : r.deploymentId ? 'Appliqué au redéploiement en cours' : 'Enregistré : appliqué au prochain déploiement');
    },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return null;
  const d = q.data;
  const choices = [
    { mode: 'inherit', label: `Réglage du serveur (${d.server_default ? 'bloqués' : 'accessibles'})` },
    { mode: 'block', label: 'Toujours bloqués' },
    { mode: 'allow', label: 'Accessibles' },
  ];
  return (
    <section className="card p-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h3 className="font-semibold">Fichiers sensibles</h3>
          <p className="mt-1 text-stone-600">
            {d.blocked
              ? 'Bloqués : le serveur répond 403 à toute demande de ces fichiers, même s\'ils sont présents dans le site.'
              : 'Accessibles : n\'importe qui peut télécharger ces fichiers s\'ils sont présents dans le site.'}
          </p>
          <p className="mt-2 flex flex-wrap gap-1">{SENSITIVE_EXAMPLES.map((x) => <code key={x} className="rounded bg-stone-100 px-1.5 py-0.5 text-xs">{x}</code>)}<span className="text-xs text-stone-500">et autres fichiers de configuration, de sauvegarde ou de clés.</span></p>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${d.blocked ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200' : 'bg-red-50 text-red-800 ring-1 ring-red-200'}`}>{d.blocked ? 'Protégé' : 'Non protégé'}</span>
      </div>
      {canEdit && (
        <div role="radiogroup" aria-label="Fichiers sensibles" className="mt-3 flex flex-wrap gap-1">
          {choices.map((c) => (
            <button key={c.mode} type="button" role="radio" aria-checked={d.mode === c.mode} disabled={save.isPending}
              onClick={() => { if (c.mode === 'allow') { if (d.mode !== 'allow') setAsking(true); } else if (c.mode !== d.mode) save.mutate({ mode: c.mode }); }}
              className={`rounded-full border px-3 py-1 text-xs ${d.mode === c.mode ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600 hover:border-stone-300'}`}>{c.label}</button>
          ))}
        </div>
      )}
      {asking && (
        <form className="mt-3 rounded-md border border-red-200 bg-red-50/60 p-3" onSubmit={(e) => { e.preventDefault(); save.mutate({ mode: 'allow', accept_waiver: true }); }}>
          <p className="font-medium text-red-900">Nous vous recommandons de garder ces fichiers bloqués.</p>
          <p className="mt-1 text-red-900/80">Ils contiennent souvent des mots de passe de base de données, des clés d'API ou des données personnelles. C'est votre site et votre choix : vous pouvez les rendre accessibles, mais vous en prenez la responsabilité.</p>
          <label className="mt-3 flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} required />
            <span>{d.waiver_text}</span>
          </label>
          <div className="mt-3 flex gap-2">
            <button className="btn-ghost" type="button" onClick={() => { setAsking(false); setAccepted(false); }}>Garder bloqués</button>
            <button className="btn-primary" disabled={!accepted || save.isPending}>Rendre accessibles</button>
          </div>
        </form>
      )}
      {d.mode === 'allow' && d.waiver && (
        <p className="mt-3 text-xs text-stone-500">Décharge acceptée par {d.waiver.email} le {fmtDate(d.waiver.at)} (version {d.waiver.version}), enregistrée dans le journal d'audit.</p>
      )}
    </section>
  );
}

/** Server setting (staff view, superadmin edit): sensitive files blocked on every site that did not choose otherwise. */
function SensitiveFilesDefault({ superadmin }: { superadmin: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['settings', 'sensitive-files'], queryFn: () => get('/settings/sensitive-files') });
  const save = useMutation({
    mutationFn: (block: boolean) => api('PUT', '/settings/sensitive-files', { block }),
    onSuccess: (r: any) => { queryClient.invalidateQueries({ queryKey: ['settings', 'sensitive-files'] }); toast(`Appliqué tout de suite sur ${r.live} site(s)${r.pending ? `, au prochain déploiement sur ${r.pending}` : ''}`); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return null;
  const d = q.data;
  return (
    <section className="card mb-6 flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
      <div className="max-w-2xl">
        <h3 className="font-semibold">Fichiers sensibles bloqués par défaut</h3>
        <p className="mt-1 text-stone-600">.env, .git, .htaccess, journaux, sauvegardes SQL, clés… Le serveur répond 403 sur tous les sites, sauf ceux dont le client a choisi de les rendre accessibles en acceptant une décharge.
          {d.sites_allowing > 0 && <> <strong>{d.sites_allowing} site(s)</strong> les rendent accessibles.</>}</p>
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={d.block} disabled={!superadmin || save.isPending}
          onChange={(e) => { if (e.target.checked || confirm('Rendre les fichiers sensibles accessibles sur tous les sites qui suivent le réglage du serveur ? Ce n\'est pas recommandé.')) save.mutate(e.target.checked); }} />
        <span>{d.block ? 'Activé' : 'Désactivé'}</span>
      </label>
    </section>
  );
}
