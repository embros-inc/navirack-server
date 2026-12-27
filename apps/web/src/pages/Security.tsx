import { useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useParams } from 'react-router';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Loading, PageHeader, Status, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { useCan } from '../can';
import { ShowMore, usePages } from '../components/Paged';
import { t } from '../i18n';
import { HourGrid, localHour } from '../components/HourGrid';
import { EgressPolicy, IpBans, SecurityAdvisor } from './NetworkSecurity';

const PRIO: Record<string, string> = {
  P0: 'bg-red-700 text-on-status', P1: 'bg-red-50 text-red-800 ring-1 ring-red-200', P2: 'bg-amber-50 text-amber-800 ring-1 ring-amber-200', P3: 'bg-stone-100 text-stone-600',
};
export const Prio = ({ p }: { p: string }) => <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${PRIO[p]}`}>{p}</span>;

/** Old addresses of the sections, when they were all on the same page. */
const OLD_ANCHORS: Record<string, string> = { '#ip-bans': 'blocked', '#egress': 'egress', '#advisor': 'advisor' };

/** Security of the platform, one subject per page (menu: areas.tsx). A customer only has the alerts of their sites. */
export function SecurityPage() {
  const { page } = useParams();
  const { hash } = useLocation();
  const me = useMe();
  const owner = me.role === 'superadmin';
  if (!page) return isStaff(me) && OLD_ANCHORS[hash] ? <Navigate to={`/security/${OLD_ANCHORS[hash]}`} replace /> : <SecurityAlerts />;
  if (!isStaff(me)) return <Navigate to="/security" replace />;
  const view = (title: string, subtitle: string, content: ReactNode) => <><PageHeader title={title} subtitle={subtitle} />{content}</>;
  switch (page) {
    case 'advisor': return view(t('Security advisor'), t('What to improve on this platform, and where.'), <SecurityAdvisor />);
    case 'antivirus': return view(t('Antivirus'), t('Scans of every site, now or at set hours.'), <><ServerScan /><ScanSchedule superadmin={owner} /></>);
    case 'sensitive-files': return view(t('Sensitive files'), t('Files that visitors should never be able to open.'), <SensitiveFilesDefault superadmin={owner} />);
    case 'blocked': return view(t('Blocked addresses'), t('Who is kept out of the panel and of the servers, and why.'), <><IpBans owner={owner} /><Intrusions /></>);
    case 'ssh': return view(t('SSH access'), t('Logins and attempts on the main server.'), <HostAccess />);
    case 'egress': return view(t('Outgoing requests'), t('Which addresses the panel may contact for your customers.'), <EgressPolicy owner={owner} />);
    default: return <Navigate to="/security" replace />;
  }
}

/** The sites concerned by one alert: the first ones, the others on demand. */
function AlertSites({ g }: { g: any }) {
  const [pages, setPages] = useState(0);
  const more = useQuery<any[]>({ queryKey: ['security', 'sites', g.ref, pages], queryFn: () => get(`/security/groups/sites?limit=${Math.min(200, pages * 50)}&ref=${encodeURIComponent(g.ref)}`), enabled: pages > 0, placeholderData: keepPreviousData });
  const sites = (pages && more.data) || g.sites;
  return (
    <>
      <ul className="mt-3 divide-y divide-stone-100 text-sm">
        {sites.map((f: any) => (
          <li key={f.id} className="flex items-center justify-between py-1.5">
            <Link className="text-brand-700 hover:underline" to={`/environments/${f.environment_id}/security`}>{f.client} — {f.site} ({f.environment_name})</Link>
            <span className="text-xs text-stone-500">{f.installed_version && `version ${f.installed_version} · `}{fmtDate(f.detected_at)} · <Status task value={f.status === 'fixing' ? 'running' : 'queued'} /></span>
          </li>
        ))}
      </ul>
      {sites.length < g.total && (pages < 4
        ? <button type="button" className="mt-2 text-sm text-brand-700 hover:underline" disabled={more.isFetching} onClick={() => setPages(pages + 1)}>{t('Show more ({n} left)', { n: g.total - sites.length })}</button>
        : <p className="mt-2 text-sm text-stone-500">{t('and {n} more', { n: g.total - sites.length })}</p>)}
    </>
  );
}

function SecurityAlerts() {
  const me = useMe();
  const toast = useToast();
  const q = usePages<any>(['security', 'groups'], '/security/groups', { limit: 20, refetchInterval: 10_000 });
  const fixAll = useMutation({
    mutationFn: (ref: string) => post('/vulnerabilities/fix-all', { ref }),
    onSuccess: (r: any) => { toast(t('Fix scheduled on {queued} site(s): backup, update, check', { queued: r.queued })); queryClient.invalidateQueries({ queryKey: ['security'] }); },
  });
  const feed = useMutation({ mutationFn: () => post('/security/feed/sync'), onSuccess: (r: any) => toast(t('{vulnerabilities} vulnerabilities loaded, {opened} new alert(s)', { vulnerabilities: r.vulnerabilities, opened: r.opened })), onError: (e: any) => toast(e.message, 'error') });
  if (!q.items) return <Loading error={q.error} />;
  const byPriority = (q.first as any)?.byPriority ?? {};
  return (
    <>
      <PageHeader title={isStaff(me) ? t('Alerts') : t('Security')} subtitle={t('Open flaws and suspicious files, across all sites.')} actions={isStaff(me) && me.vulnerabilityFeed && <button className="btn-ghost" disabled={feed.isPending} onClick={() => feed.mutate()}>{t('Update the vulnerability database')}</button>} />
      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {['P0', 'P1', 'P2', 'P3'].map((p) => (
          <div key={p} className="card p-4"><div className="flex items-center justify-between"><Prio p={p} /><span className="text-xs text-stone-500">{({ P0: t('immediate'), P1: '< 24 h', P2: '< 7 j', P3: t('regular') } as any)[p]}</span></div><div className="mt-2 text-2xl font-semibold tabular-nums">{byPriority[p] ?? 0}</div></div>
        ))}
      </div>
      {q.items.length === 0 ? <Empty>Aucune alerte ouverte.</Empty> : (
        <div className="space-y-3">
          {q.items.map((g) => (
            <div key={g.ref} className="card p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2"><Prio p={g.priority} /><span className="font-medium">{g.title}</span></div>
                  <div className="mt-1 text-xs text-stone-500">{g.component} · {g.total} site(s) concerné(s){g.fixed_version ? t(' · fixed in {value}', { value: g.fixed_version }) : t(' · no fix yet')}</div>
                </div>
                {isStaff(me) && g.kind === 'vulnerability' && g.fixed_version && (
                  <button className="btn-primary" disabled={fixAll.isPending} onClick={() => { if (confirm(t('Fix on {length} site(s)? A backup is made before each update.', { length: g.total }))) fixAll.mutate(g.ref); }}>Corriger partout</button>
                )}
              </div>
              <AlertSites g={g} />
            </div>
          ))}
          <ShowMore q={q} />
        </div>
      )}
    </>
  );
}

const CLASS: Record<string, string> = { intruder: 'Fichier intrus', core: t('WordPress core'), official: 'Extension officielle', premium: 'Extension premium', custom: t('Customer file'), sensitive: 'Fichier sensible', media: t('Media') };
export function EnvironmentSecurity({ envId }: { envId: number }) {
  const can = useCan();
  const q = useQuery({ queryKey: ['env', envId, 'security'], queryFn: () => get(`/environments/${envId}/security`) });
  const toast = useToast();
  const [ignoring, setIgnoring] = useState<any>(null);
  const [reason, setReason] = useState('');
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId] });
  const scan = useMutation({ mutationFn: () => post(`/environments/${envId}/security/scan`), onSuccess: (r: any) => { toast(r.already ? t('A scan of this site is already under way') : t('Scan started')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const fix = useMutation({ mutationFn: (id: number) => post(`/findings/${id}/fix`), onSuccess: () => { toast(t('Fix scheduled')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const ignore = useMutation({ mutationFn: () => post(`/findings/${ignoring.id}/ignore`, { reason, falsePositive: ignoring.kind === 'malware' }), onSuccess: () => { setIgnoring(null); setReason(''); inv(); } });
  const restore = useMutation({ mutationFn: (id: number) => post(`/quarantine/${id}/restore`), onSuccess: () => { toast(t('File restored')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const open = q.data.findings.filter((f: any) => ['open', 'fixing'].includes(f.status));
  const closed = q.data.findings.filter((f: any) => !['open', 'fixing'].includes(f.status));
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <p className="text-sm text-stone-600">{t('Last scan: {date}.', { date: q.data.lastScan ? fmtDate(q.data.lastScan) : t('never') })}</p>
        <button className="btn-primary" disabled={scan.isPending} onClick={() => scan.mutate()}>Analyser maintenant</button>
      </div>
      <section>
        <h3 className="mb-2 text-sm font-semibold">Alertes ouvertes</h3>
        {open.length === 0 ? <Empty>Aucune alerte ouverte.</Empty> : (
          <div className="card divide-y divide-stone-100">
            {open.map((f: any) => (
              <div key={f.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2"><Prio p={f.priority} /><span className="truncate text-sm font-medium">{f.title}</span></div>
                  <div className="mt-0.5 text-xs text-stone-500">
                    {f.kind === 'malware' ? t('{value}: to approve: removal of the injected code based on the last clean version (never a deletion)', { value: CLASS[f.component] ?? f.component }) : `${f.component} ${f.installed_version}${f.fixed_version ? ` → ${f.fixed_version}` : ' — pas encore de correctif (protection WAF recommandée)'}`}
                    {f.details?.last_fix === 'rolled_back' && <span className="ml-2 text-red-700">{t('last attempt cancelled (site in error after the update)')}</span>}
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
            <div className="flex-1"><label className="label">{t('Reason (logged)')}</label><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} minLength={5} required /></div>
            <button className="btn-ghost" type="button" onClick={() => setIgnoring(null)}>{t('Cancel')}</button><button className="btn-primary">{t('Confirm')}</button>
            <div className="w-full"><ErrorBox error={ignore.error} /></div>
          </form>
        )}
      </section>
      <section>
        <h3 className="mb-2 text-sm font-semibold">Quarantaine <span className="font-normal text-stone-500">(restaurable 30 jours)</span></h3>
        {q.data.quarantine.length === 0 ? <Empty>Aucun fichier en quarantaine.</Empty> : (
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Fichier</th><th className="th">Signature</th><th className="th">{t('Date')}</th><th className="th">{t('State')}</th><th className="th" /></tr></thead>
            <tbody>{q.data.quarantine.map((x: any) => (
              <tr key={x.id}><td className="td font-mono text-xs">{x.original_path}</td><td className="td text-xs">{x.signature}</td><td className="td text-stone-500">{fmtDate(x.created_at)}</td><td className="td text-xs">{({ held: 'En quarantaine', restored: t('Restored'), deleted: t('Deleted') } as any)[x.status]}</td>
                <td className="td text-right">{can('deploy') && x.status === 'held' && <button className="text-xs text-brand-700 hover:underline" onClick={() => { if (confirm(t('Restore this file? It will be marked as a false positive.'))) restore.mutate(x.id); }}>Restaurer</button>}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      {q.data.components.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold">Inventaire WordPress</h3>
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Type</th><th className="th">Composant</th><th className="th">Version</th><th className="th">{t('State')}</th></tr></thead>
            <tbody>{q.data.components.map((c: any) => <tr key={`${c.type}-${c.slug}`}><td className="td text-xs">{c.type}</td><td className="td">{c.slug}{c.premium && <span className="ml-2 rounded bg-sky-50 px-1 text-[10px] text-sky-800">premium</span>}</td><td className="td font-mono text-xs">{c.version}</td><td className="td text-xs">{c.active ? 'actif' : 'inactif'}</td></tr>)}</tbody>
          </table></div>
        </section>
      )}
      {closed.length > 0 && <p className="text-xs text-stone-500">{closed.length} alerte(s) résolue(s) dans l'historique.</p>}
    </div>
  );
}

/** What protects a site all the time: the scheduled scan and the files it never serves. */
export function EnvironmentProtection({ envId }: { envId: number }) {
  const can = useCan();
  return (
    <div className="space-y-6">
      <EnvScanSchedule envId={envId} canEdit={can('settings')} />
      <SensitiveFiles envId={envId} canEdit={can('settings')} />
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
      <PageHeader title={t('Compliance')} subtitle={t('Automated technical checks and their legal basis · checked on {value}. Working document: to be approved by a lawyer.', { value: fmtDate(q.data.checkedAt) })}
        actions={<button className="btn-ghost" onClick={() => queryClient.invalidateQueries({ queryKey: ['compliance'] })}>{t('Check again')}</button>} />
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
              <div><b>{t('Criterion:')}</b> {c.criterion}</div>
              <div><b>{t('Legal bases:')}</b> {c.legal.join(' ; ')}</div>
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
    mutationFn: ({ id, status, suspend }: any) => post(`/abuse/${id}/decide`, { status, decision: prompt(t('Reasoned decision (sent to the customer):')) || '', suspendEnvironment: suspend }),
    onSuccess: () => { toast(t('Decision saved')); queryClient.invalidateQueries({ queryKey: ['abuse'] }); }, onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title="Signalements" subtitle={t('Illegal content reported through the public form (/signaler). Each decision is reasoned and logged.')} />
      {q.data.length === 0 ? <Empty>Aucun signalement.</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">{t('Ref.')}</th><th className="th">URL</th><th className="th">{t('Category')}</th><th className="th">Environnement</th><th className="th">{t('Received')}</th><th className="th">{t('State')}</th><th className="th" /></tr></thead>
          <tbody>{q.data.map((r: any) => (
            <tr key={r.id}>
              <td className="td font-mono text-xs">SIG-{String(r.id).padStart(6, '0')}</td><td className="td max-w-xs truncate text-xs" title={r.description}>{r.url}</td><td className="td text-xs">{r.category}</td>
              <td className="td text-xs">{r.environment ?? t('not hosted here')}</td><td className="td text-xs text-stone-500">{fmtDate(r.created_at)}</td><td className="td text-xs">{r.status}</td>
              <td className="td whitespace-nowrap text-right">{r.status === 'received' && <>
                <button className="mr-2 text-xs text-red-700 hover:underline" onClick={() => decide.mutate({ id: r.id, status: 'actioned', suspend: !!r.environment_id })}>{t('Uphold and suspend')}</button>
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
        <h1 className="text-lg font-semibold">{t('Report illegal content')}</h1>
        <p className="mb-4 text-sm text-stone-500">Hameçonnage, logiciel malveillant, contenu illégal, atteinte aux droits d'auteur, spam.</p>
        {m.data ? <p className="rounded bg-emerald-50 p-3 text-sm text-emerald-800">{t('Report received under the reference')}{' '}<b>{(m.data as any).reference}</b>{t('. It will be reviewed as soon as possible.')}</p> : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
            <div><label className="label">{t('Page address')}</label><input className="input" type="url" required value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} /></div>
            <div><label className="label">{t('Category')}</label><select className="input" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
              <option value="phishing">{t('Phishing')}</option><option value="malware">Logiciel malveillant</option><option value="illegal">{t('Illegal content')}</option><option value="copyright">Droits d'auteur</option><option value="spam">Spam</option><option value="other">Autre</option></select></div>
            <div><label className="label">{t('Description (reasons for the report)')}</label><textarea className="input" rows={4} minLength={20} required value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
            <div><label className="label">{t('Your e-mail (optional, to hear about the outcome)')}</label><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></div>
            <ErrorBox error={m.error} />
            <button className="btn-primary" disabled={m.isPending}>{t('Send')}</button>
          </form>
        )}
      </div>
    </div>
  );
}

const SCENARIOS: Record<string, string> = {
  'crowdsecurity/ssh-bf': 'Force brute SSH', 'crowdsecurity/http-wordpress-scan': 'Scan WordPress', 'crowdsecurity/http-bad-user-agent': 'Robot malveillant',
  'crowdsecurity/http-probing': t('Page probing'), 'crowdsecurity/http-sensitive-files': t('Sensitive file scanning'),
};

/** Antivirus over every site of the server in one run: ClamAV loads its signatures (about 1 GB) once for all. */
function ServerScan() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['security', 'server-scan'], queryFn: () => get('/security/server-scan'), refetchInterval: (r) => (['queued', 'running'].includes((r.state.data as any)?.last?.status) ? 5_000 : 60_000) });
  const start = useMutation({
    mutationFn: () => post('/security/server-scan', {}),
    onSuccess: () => { toast(t('Server-wide scan started')); queryClient.invalidateQueries({ queryKey: ['security', 'server-scan'] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const last = q.data?.last;
  const busy = last && ['queued', 'running'].includes(last.status);
  return (
    <section className="card mb-6 flex flex-wrap items-start justify-between gap-3 p-4 text-sm">
      <div className="min-w-0 max-w-prose">
        <h3 className="mb-1 font-semibold">{t('Antivirus on the whole server')}</h3>
        <p className="text-stone-600">{t('Every site in one pass: the antivirus loads its signatures once instead of once per site. To scan a single site, open its Security tab. The scheduled scan below already covers every site this way.')}</p>
        {last && (
          <p className="mt-2 flex flex-wrap items-center gap-2 text-stone-600">
            {t('Last run: {date}', { date: fmtDate(last.finished_at ?? last.created_at) })} <Status task value={last.status} />
          </p>
        )}
        {last?.status === 'failed' && last.error && <p className="mt-1 text-red-700">{last.error}</p>}
      </div>
      <button className="btn-primary" disabled={start.isPending || busy} onClick={() => start.mutate()}>{busy ? t('Scan in progress…') : t('Scan the whole server')}</button>
    </section>
  );
}

const hoursText = (hours: number[]) => hours.map(localHour).join(', ');

/** Platform hours of the scheduled antivirus scan (at least one a day) and whether clients may switch it off. */
function ScanSchedule({ superadmin }: { superadmin: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['security', 'scan-schedule'], queryFn: () => get('/security/scan-schedule') });
  const [f, setF] = useState<any>(null);
  const save = useMutation({
    mutationFn: () => api('PUT', '/security/scan-schedule', { hours: f.hours, clientsMayDisable: f.clientsMayDisable }),
    onSuccess: (r: any) => {
      toast(r.reenabled ? t('Scan schedule saved: {n} site(s) scanned again', { n: r.reenabled }) : t('Scan schedule saved'));
      setF(null); queryClient.invalidateQueries({ queryKey: ['security', 'scan-schedule'] });
    },
  });
  if (!q.data) return null;
  const v = f ?? q.data;
  const edit = (patch: any) => setF({ ...v, ...patch });
  return (
    <section className="card mb-6 space-y-3 p-4 text-sm" aria-labelledby="scan-schedule-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="scan-schedule-title" className="font-semibold">{t('Scheduled antivirus scan')}</h3>
        <span className="text-xs text-stone-500">{t('{n} scan(s) a day', { n: v.hours.length })} · {hoursText(v.hours)}</span>
      </div>
      <p className="max-w-prose text-stone-600">{t('Every site is scanned at these hours, at least once a day, on every server where the antivirus is on. A site can choose its own hours in its Security tab.')}</p>
      <HourGrid hours={v.hours} disabled={!superadmin} onChange={(hours) => edit({ hours })} />
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" disabled={!superadmin} checked={v.clientsMayDisable} onChange={(e) => edit({ clientsMayDisable: e.target.checked })} />
        <span>{t('Clients may switch the scheduled scan of their sites off')}
          <span className="block text-xs text-stone-500">{t('Unticked, the sites where it is off are scanned again at the hours above.')}</span></span>
      </label>
      {(q.data.environments.custom > 0 || q.data.environments.off > 0) && (
        <p className="text-xs text-stone-500">{t('{custom} site(s) with their own hours, {off} with the scheduled scan off.', q.data.environments)}</p>
      )}
      <ErrorBox error={save.error} />
      {superadmin ? (f && <div className="flex gap-2"><button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button><button className="btn-ghost" onClick={() => setF(null)}>{t('Cancel')}</button></div>)
        : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
    </section>
  );
}

/** Scheduled scan of one site: the platform's hours, its own, or off. */
function EnvScanSchedule({ envId, canEdit }: { envId: number; canEdit: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'scan-schedule'], queryFn: () => get(`/environments/${envId}/scan-schedule`) });
  const [f, setF] = useState<any>(null);
  const save = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/scan-schedule`, f.mode === 'custom' ? { mode: 'custom', hours: f.hours } : { mode: f.mode }),
    onSuccess: (r: any) => { toast(t('Scan schedule saved')); setF(null); queryClient.setQueryData(['env', envId, 'scan-schedule'], r); },
  });
  if (!q.data) return null;
  const v = f ?? q.data;
  const edit = (patch: any) => setF({ ...v, ...patch });
  const modes: [string, string, string][] = [
    ['default', t('Platform schedule'), hoursText(v.platform_hours)],
    ['custom', t('My own hours'), t('At least once a day')],
    ...(v.may_disable ? [['off', t('No scheduled scan'), t('Scans by hand only')] as [string, string, string]] : []),
  ];
  return (
    <section className="card space-y-3 p-4 text-sm" aria-labelledby="env-scan-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="env-scan-title" className="font-semibold">{t('Scheduled antivirus scan')}</h3>
        <span className="text-xs text-stone-500">{q.data.effective_hours ? `${t('{n} scan(s) a day', { n: q.data.effective_hours.length })} · ${hoursText(q.data.effective_hours)}` : t('Off')}</span>
      </div>
      <div role="radiogroup" aria-labelledby="env-scan-title" className="grid gap-2 sm:grid-cols-3">
        {modes.map(([mode, label, hint]) => (
          <label key={mode} className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 ${v.mode === mode ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
            <input type="radio" name={`scan-mode-${envId}`} className="mt-1" disabled={!canEdit} checked={v.mode === mode} onChange={() => edit({ mode })} />
            <span><span className="block font-medium">{label}</span><span className="block text-xs text-stone-500">{hint}</span></span>
          </label>
        ))}
      </div>
      {v.mode === 'custom' && <HourGrid hours={v.hours} disabled={!canEdit} onChange={(hours) => edit({ hours })} />}
      {v.mode === 'off' && <p className="text-xs text-amber-800">{t('This site is no longer scanned automatically: a hidden malware could stay unnoticed. You can still scan it by hand.')}</p>}
      <ErrorBox error={save.error} />
      {f && canEdit && <div className="flex gap-2"><button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button><button className="btn-ghost" onClick={() => setF(null)}>{t('Cancel')}</button></div>}
    </section>
  );
}

function Intrusions() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['intrusions'], queryFn: () => get('/security/intrusions'), refetchInterval: 60_000 });
  const unblock = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => post(`/security/intrusions/${id}/unblock`, { reason }),
    onSuccess: () => { toast(t('Address unblocked')); queryClient.invalidateQueries({ queryKey: ['intrusions'] }); },
  });
  if (!q.data) return null;
  return (
    <section className="card mb-6 p-4 text-sm">
      <h3 className="mb-1 font-semibold">{t('Blocked intrusions')}</h3>
      {!q.data.available ? <p className="text-stone-500">La prévention d'intrusion (CrowdSec sur l'hôte, via l'agent serveur) n'est pas encore active sur ce serveur.</p>
        : q.data.decisions.length === 0 ? <p className="text-stone-500">{t('No address blocked right now.')}</p> : (<>
          <p className="mb-2 text-stone-600">{q.data.decisions.length} adresse(s) bloquée(s) : {Object.entries(q.data.byScenario).map(([k, n]) => `${SCENARIOS[k] ?? k} (${n})`).join(', ')}.</p>
          <ul className="divide-y divide-stone-100">{q.data.decisions.map((d: any) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
              <span><span className="font-mono">{d.ip}</span> <span className="text-stone-500">— {SCENARIOS[d.scenario] ?? d.scenario}{d.origin === 'CAPI' ? ' (liste communautaire)' : t(' · {events} event(s)', { events: d.events })} · jusqu'au {fmtDate(d.until)}</span></span>
              <button className="btn-ghost" onClick={() => { const reason = prompt(t('Unblock {ip}? Reason (logged):', { ip: d.ip })); if (reason) unblock.mutate({ id: d.id, reason }); }}>{t('Unblock')}</button>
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
        <h3 className="font-semibold">{t('SSH access to the server')}</h3>
        <div role="group" aria-label={t('Period')} className="flex gap-1">{[7, 30, 90].map((n) => (
          <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)} className={`rounded-full border px-3 py-1 text-xs ${days === n ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{n} jours</button>
        ))}</div>
      </div>
      {!d.available ? <p className="text-stone-500">Le suivi des connexions SSH au serveur démarre avec l'agent serveur installé sur l'hôte.</p> : (<>
        <div className="mb-3 grid grid-cols-3 gap-3">
          <div className="rounded-md bg-stone-50 p-3"><div className="text-xs text-stone-500">{t('Rejected passwords')}</div><div className="text-xl font-semibold tabular-nums">{sum('failures')}</div></div>
          <div className="rounded-md bg-stone-50 p-3"><div className="text-xs text-stone-500">{t('Non-existent accounts tried')}</div><div className="text-xl font-semibold tabular-nums">{sum('invalid_users')}</div></div>
          <div className="rounded-md bg-stone-50 p-3"><div className="text-xs text-stone-500">{t('Successful logins')}</div><div className="text-xl font-semibold tabular-nums">{sum('successes')}</div></div>
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-stone-500">{t('Most active addresses')}</h4>
            {d.top.length === 0 ? <p className="text-stone-500">{t('No rejected attempts.')}</p> : (
              <table className="w-full"><tbody>{d.top.map((row: any) => (
                <tr key={row.ip} className="border-t border-stone-100">
                  <td className="py-1 font-mono">{row.ip}{row.blocked && <span className="ml-2 rounded bg-emerald-50 px-1.5 py-0.5 font-sans text-xs text-emerald-800">{t('blocked')}</span>}</td>
                  <td className="py-1 text-right tabular-nums">{row.attempts}</td>
                  <td className="py-1 pl-3 text-xs text-stone-500">{(row.users ?? []).join(', ')} · {fmtDate(row.last_at)}</td>
                </tr>
              ))}</tbody></table>
            )}
          </div>
          <div>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-stone-500">{t('Successful logins')}</h4>
            {d.logins.length === 0 ? <p className="text-stone-500">{t('None over the period.')}</p> : (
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
      toast(r.live ? t('Applied right away, without a restart') : r.deploymentId ? t('Applied to the redeploy in progress') : t('Saved: applied at the next deploy'));
    },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return null;
  const d = q.data;
  const choices = [
    { mode: 'inherit', label: t('Server setting ({value})', { value: d.server_default ? 'bloqués' : 'accessibles' }) },
    { mode: 'block', label: t('Always blocked') },
    { mode: 'allow', label: 'Accessibles' },
  ];
  return (
    <section className="card p-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h3 className="font-semibold">Fichiers sensibles</h3>
          <p className="mt-1 text-stone-600">
            {d.blocked
              ? t('Blocked: the server answers 403 to any request for these files, even if they are in the site.')
              : t('Accessible: anyone can download these files if they are in the site.')}
          </p>
          <p className="mt-2 flex flex-wrap gap-1">{SENSITIVE_EXAMPLES.map((x) => <code key={x} className="rounded bg-stone-100 px-1.5 py-0.5 text-xs">{x}</code>)}<span className="text-xs text-stone-500">{t('and other configuration, backup or key files.')}</span></p>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${d.blocked ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200' : 'bg-red-50 text-red-800 ring-1 ring-red-200'}`}>{d.blocked ? t('Protected') : t('Not protected')}</span>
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
          <p className="font-medium text-red-900">{t('We recommend keeping these files blocked.')}</p>
          <p className="mt-1 text-red-900/80">Ils contiennent souvent des mots de passe de base de données, des clés d'API ou des données personnelles. C'est votre site et votre choix : vous pouvez les rendre accessibles, mais vous en prenez la responsabilité.</p>
          <label className="mt-3 flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} required />
            <span>{d.waiver_text}</span>
          </label>
          <div className="mt-3 flex gap-2">
            <button className="btn-ghost" type="button" onClick={() => { setAsking(false); setAccepted(false); }}>{t('Keep blocked')}</button>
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
        <h3 className="font-semibold">{t('Sensitive files blocked by default')}</h3>
        <p className="mt-1 text-stone-600">{t('.env, .git, .htaccess, logs, SQL backups, keys… The server answers 403 on every site, except those whose customer chose to make them accessible by accepting a waiver.')}
          {d.sites_allowing > 0 && <> <strong>{d.sites_allowing} site(s)</strong>{' '}{t('make them accessible.')}</>}</p>
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={d.block} disabled={!superadmin || save.isPending}
          onChange={(e) => { if (e.target.checked || confirm(t('Make sensitive files accessible on every site that follows the server setting? This is not recommended.'))) save.mutate(e.target.checked); }} />
        <span>{d.block ? t('On') : t('Off')}</span>
      </label>
    </section>
  );
}
