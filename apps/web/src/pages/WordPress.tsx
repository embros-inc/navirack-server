import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight, ArrowUpCircle, Construction, DatabaseZap, KeyRound, LayoutTemplate, Plus, ShieldCheck } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, Loading, Modal, PageHeader, SecretOnce, useToast } from '../components/ui';
import { NewSiteModal, suggestLogin, WordPressCreated, WordPressFields, type WpForm } from './Sites';
import { hasFeature, isStaff, useMe } from '../me';
import { t } from '../i18n';
import { WpConfigPanel } from './WpConfig';

const TYPE: Record<string, string> = { core: 'WordPress', plugin: 'Extension', theme: t('Theme') };

/** Hours of the automatic updates, stored in UTC, shown in the viewer's local time. */
const localHour = (utc: number) => { const d = new Date(); d.setUTCHours(utc, 0, 0, 0); return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };

/** WordPress tab: updates and plugins, and the wp-config.php settings (for those who may change the configuration). */
export function WordPressTab({ envId, view }: { envId: number; view?: string }) {
  const can = useCan();
  const installed = useQuery({ queryKey: ['env', envId, 'wordpress'], queryFn: () => get(`/environments/${envId}/wordpress`) }).data?.installed;
  const showConfig = can('settings') && installed;
  const base = `/environments/${envId}/wordpress`;
  const cls = (on: boolean) => `-mb-px border-b-2 pb-2 ${on ? 'border-stone-900 font-medium' : 'border-transparent text-stone-500 hover:text-stone-800'}`;
  return (
    <>
      {showConfig && (
        <div className="mb-4 flex gap-4 border-b border-stone-100 text-sm">
          <Link to={base} className={cls(view !== 'config')}>{t('Updates and plugins')}</Link>
          <Link to={`${base}/config`} className={cls(view === 'config')}>{t('Configuration')} <span className="font-mono text-xs text-stone-400">wp-config.php</span></Link>
        </div>
      )}
      {view === 'config' && showConfig ? <WpConfigPanel envId={envId} /> : <WordPressOverview envId={envId} />}
    </>
  );
}

function WordPressOverview({ envId }: { envId: number }) {
  const can = useCan();
  const toast = useToast();
  const key = ['env', envId, 'wordpress'];
  const liveKey = ['env', envId, 'wordpress', 'live'];
  // What the panel knows answers at once; what WP-CLI must read in the site (updates, maintenance, admins) loads beside it.
  const q = useQuery({ queryKey: key, queryFn: () => get(`/environments/${envId}/wordpress`), refetchInterval: (d: any) => (d?.state?.data?.updating ? 3000 : 60_000) });
  const live = useQuery({ queryKey: liveKey, queryFn: () => get(`/environments/${envId}/wordpress/live`), enabled: !!q.data?.installed, staleTime: 5 * 60_000,
    initialData: q.data?.live ?? undefined, refetchInterval: q.data?.updating ? 5000 : false });
  const [secret, setSecret] = useState<any>(null);
  const inv = () => { queryClient.invalidateQueries({ queryKey: key, exact: true }); queryClient.invalidateQueries({ queryKey: liveKey }); };
  const update = useMutation({ mutationFn: (items?: any[]) => post(`/environments/${envId}/wordpress/update`, { items }), onSuccess: () => { toast(t('Update started: backup, update, check')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const maint = useMutation({ mutationFn: (on: boolean) => post(`/environments/${envId}/wordpress/maintenance`, { on }), onSuccess: (r: any) => { toast(r.maintenance ? t('Maintenance mode on') : t('Site open again')); queryClient.setQueryData(liveKey, (old: any) => old && { ...old, maintenance: r.maintenance }); }, onError: (e: any) => toast(e.message, 'error') });
  const toggle = useMutation({ mutationFn: ({ slug, active }: any) => post(`/environments/${envId}/wordpress/plugins/${slug}`, { active }), onSuccess: () => inv(), onError: (e: any) => toast(e.message, 'error') });
  const pw = useMutation({ mutationFn: (login: string) => post(`/environments/${envId}/wordpress/admin-password`, { login }), onSuccess: (r: any) => setSecret(r) });
  // Saved in the panel's database only: the choice shows at once and stays (rolled back if the server refuses it).
  const auto = useMutation({
    mutationFn: (b: { policy?: string; hour?: number | null }) => api('PUT', `/environments/${envId}/wordpress/auto-update`, b),
    onMutate: (b) => {
      const prev = queryClient.getQueryData(key);
      queryClient.setQueryData(key, (old: any) => old && { ...old, ...(b.policy !== undefined ? { autoUpdate: b.policy } : {}), ...(b.hour !== undefined ? { autoUpdateHour: b.hour } : {}) });
      return { prev };
    },
    onSuccess: () => toast(t('Update policy saved')),
    onError: (e: any, _b, c: any) => { queryClient.setQueryData(key, c?.prev); toast(e.message, 'error'); },
  });
  if (!q.data) return <Loading error={q.error} />;
  const w = q.data;
  if (!w.installed) return <NotInstalled envId={envId} />;
  const l = live.data;
  const updates: any[] = l?.updates ?? [];
  const upd = (c: any) => updates.find((u: any) => u.type === c.type && u.slug === c.slug);
  const hour = w.autoUpdateHour ?? w.defaultHour;
  return (
    <div className="space-y-6">
      {l?.maintenance && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"><span className="flex items-center gap-2"><Construction className="h-4 w-4" />{t('Maintenance mode on: visitors see a “maintenance” page (code 503).')}</span>{can('deploy') && <button className="btn-ghost" onClick={() => maint.mutate(false)}>{t('Reopen the site')}</button>}</div>}
      <div className="grid gap-4 md:grid-cols-3">
        <section className="card p-4">
          <div className="flex items-center justify-between text-xs text-stone-500"><span>{t('Updates available')}</span>
            <button className="hover:underline disabled:opacity-50" disabled={live.isFetching} onClick={() => queryClient.fetchQuery({ queryKey: liveKey, queryFn: () => get(`/environments/${envId}/wordpress/live?fresh=1`) })}>{live.isFetching ? t('Checking…') : t('Check again')}</button></div>
          <div className="mt-1 text-2xl font-semibold">{l ? updates.length : <span className="text-base font-normal text-stone-500">{live.error ? t('Check impossible') : t('Checking…')}</span>}</div>
          {l?.checkedAt && <div className="text-xs text-stone-500">{t('Checked at {time}', { time: new Date(l.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })}</div>}
          {can('deploy') && updates.length > 0 && <button className="btn-primary mt-3" disabled={update.isPending || w.updating} onClick={() => { if (confirm(t('Update {length} item(s)? A backup is made first; if anything goes wrong, everything is restored.', { length: updates.length }))) update.mutate(undefined); }}>{w.updating ? t('Updating…') : t('Update everything')}</button>}
        </section>
        <section className="card p-4">
          <label className="text-xs text-stone-500" htmlFor="wp-auto">{t('Automatic updates')}</label>
          <select id="wp-auto" className="input mt-2" disabled={!can('settings')} value={w.autoUpdate} onChange={(e) => auto.mutate({ policy: e.target.value })}>
            <option value="none">{t('Off')}</option><option value="minor">{t('Fixes only (6.8.1 → 6.8.3)')}</option><option value="all">{t('All, including major ones')}</option>
          </select>
          {w.autoUpdate !== 'none' && (
            <div className="mt-2 flex items-center gap-2 text-xs text-stone-600">
              <label htmlFor="wp-hour">{t('Every day at')}</label>
              <select id="wp-hour" className="input !w-auto !py-1 text-xs" disabled={!can('settings')} value={w.autoUpdateHour ?? ''} onChange={(e) => auto.mutate({ hour: e.target.value === '' ? null : Number(e.target.value) })}>
                <option value="">{t('{time} (server default)', { time: localHour(w.defaultHour) })}</option>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{localHour(h)}</option>)}
              </select>
            </div>
          )}
          <p className="mt-2 text-xs text-stone-500">{w.autoUpdate === 'none' ? t('Always with a backup and automatic rollback.') : t('Next run around {time}, with a backup and automatic rollback.', { time: localHour(hour) })}{w.lastAutoUpdate && <> {t('Last run: {date}.', { date: new Date(w.lastAutoUpdate).toLocaleString() })}</>}</p>
          <p className="mt-1 text-xs"><Link className="text-brand-700 hover:underline" to={`/environments/${envId}/monitoring`}>{t('Be told of the results (e-mail, webhook, Slack…)')}</Link></p>
        </section>
        <section className="card p-4">
          <div className="text-xs text-stone-500">Maintenance</div>
          {!l ? <p className="mt-2 text-sm text-stone-500">{t('Checking…')}</p> : <>
            {can('deploy') && !l.maintenance && <button className="btn-ghost mt-2" disabled={maint.isPending} onClick={() => { if (confirm(t('Close the site to visitors during your work?'))) maint.mutate(true); }}><Construction className="h-4 w-4" />{t('Turn on maintenance mode')}</button>}
            {l.maintenance && <p className="mt-2 text-sm text-amber-700">{t('On')}</p>}
          </>}
        </section>
      </div>
      <section>
        <h3 className="mb-2 text-sm font-semibold">{t('Core, plugins and themes')}</h3>
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Type</th><th className="th">{t('Name')}</th><th className="th">Version</th><th className="th">{t('State')}</th><th className="th" /></tr></thead>
          <tbody>{w.components.map((c: any) => { const u = upd(c); return (
            <tr key={`${c.type}-${c.slug}`}>
              <td className="td text-xs text-stone-500">{TYPE[c.type]}</td>
              <td className="td">{c.slug}{c.premium && <span className="ml-2 rounded bg-sky-50 px-1 text-[10px] text-sky-800">premium</span>}</td>
              <td className="td font-mono text-xs">{c.version}{u && <span className="ml-2 text-brand-700">→ {u.latest}</span>}</td>
              <td className="td text-xs">{c.type === 'plugin' && can('deploy')
                ? <label className="flex items-center gap-1.5"><input type="checkbox" checked={c.active} onChange={(e) => toggle.mutate({ slug: c.slug, active: e.target.checked })} aria-label={`Activer ${c.slug}`} />{c.active ? 'active' : 'inactive'}</label>
                : c.type === 'core' ? '' : c.active ? 'actif' : 'inactif'}</td>
              <td className="td text-right">{u && can('deploy') && <button className="inline-flex items-center gap-1 text-xs text-brand-700 hover:underline" disabled={update.isPending || w.updating} onClick={() => update.mutate([{ type: c.type, slug: c.slug }])}><ArrowUpCircle className="h-3.5 w-3.5" />{t('Update')}</button>}</td>
            </tr>
          ); })}</tbody>
        </table></div>
      </section>
      {can('settings') && (l?.admins ?? []).length > 0 && (
        <section className="card p-4">
          <h3 className="mb-2 text-sm font-semibold">Administrateurs WordPress</h3>
          <ul className="divide-y divide-stone-100 text-sm">{l.admins.map((u: any) => (
            <li key={u.login} className="flex flex-wrap items-center justify-between gap-2 py-2"><span><b>{u.login}</b> <span className="text-stone-500">{u.email}</span></span>
              <button className="btn-ghost" disabled={pw.isPending} onClick={() => { if (confirm(t('Generate a new password for {login}?', { login: u.login }))) pw.mutate(u.login); }}><KeyRound className="h-4 w-4" />{t('New password')}</button></li>
          ))}</ul>
          {secret && <div className="mt-3"><SecretOnce label={t('Password of {login}', { login: secret.login })} value={secret.password} /></div>}
          <ErrorBox error={pw.error} />
        </section>
      )}
    </div>
  );
}

export function WordPressFleetPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['wp-fleet'], queryFn: () => get('/wordpress') });
  const all = useMutation({ mutationFn: () => post('/wordpress/update-all'), onSuccess: (r: any) => { toast(t('{queued} site(s) queued: backup, update, check', { queued: r.queued })); queryClient.invalidateQueries({ queryKey: ['wp-fleet'] }); } });
  const [installing, setInstalling] = useState(false);
  const canInstall = (isStaff(me) || me.clientRole === 'owner') && hasFeature(me, 'wordpress');
  if (!q.data) return <Loading error={q.error} />;
  const pending = q.data.filter((e: any) => e.updates > 0).length;
  const empty = q.data.length === 0;
  return (
    <>
      <PageHeader title="WordPress" subtitle={t('{length} WordPress site(s) · {pending} with pending updates', { length: q.data.length, pending })}
        actions={<>
          {isStaff(me) && pending > 0 && <button className="btn-primary" disabled={all.isPending} onClick={() => { if (confirm(t('Update {pending} site(s)? Each one is backed up first and restored if anything goes wrong.', { pending }))) all.mutate(); }}>{t('Update everything')}</button>}
          {canInstall && !empty && <button className={pending > 0 && isStaff(me) ? 'btn-ghost' : 'btn-primary'} onClick={() => setInstalling(true)}><Plus className="h-4 w-4" />{t('Install WordPress')}</button>}
        </>} />
      {empty ? (canInstall ? <InstallWordPress /> : <Empty>{t('No WordPress site detected.')}</Empty>) : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Site</th>{isStaff(me) && <th className="th">{t('Customer')}</th>}<th className="th">WordPress</th><th className="th text-right">{t('Updates')}</th><th className="th text-right">Failles</th><th className="th">Automatique</th></tr></thead>
          <tbody>{q.data.map((e: any) => (
            <tr key={e.id} className="hover:bg-stone-50">
              <td className="td"><Link className="text-brand-700 hover:underline" to={`/environments/${e.id}/wordpress`}>{e.site} › {e.environment}</Link></td>
              {isStaff(me) && <td className="td text-stone-600">{e.client}</td>}
              <td className="td font-mono text-xs">{e.core ?? '—'}</td>
              <td className={`td text-right tabular-nums ${e.updates ? 'font-medium text-brand-700' : 'text-stone-400'}`}>{e.updates}</td>
              <td className={`td text-right tabular-nums ${e.findings ? 'font-medium text-red-700' : 'text-stone-400'}`}>{e.findings}</td>
              <td className="td text-xs text-stone-500">{({ none: 'non', minor: 'correctifs', all: 'toutes' } as any)[e.wp_auto_update]}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {installing && <Modal open onClose={() => setInstalling(false)} title={t('Install WordPress')}><InstallWordPress compact onPicked={() => setInstalling(false)} /></Modal>}
    </>
  );
}

/** Environment tab without WordPress: offers the install when the environment can take it. */
function NotInstalled({ envId }: { envId: number }) {
  const me = useMe();
  const can = useCan();
  const [open, setOpen] = useState(false);
  const allowed = (isStaff(me) || me.clientRole === 'owner') && hasFeature(me, 'wordpress') && can('settings');
  const cands = useQuery({ queryKey: ['wp-candidates'], queryFn: () => get('/wordpress/candidates'), enabled: allowed });
  const env = (cands.data ?? []).find((c: any) => c.id === envId);
  return (
    <Empty>
      <p>{t('WordPress was not detected on this environment (the inventory is refreshed at each security scan).')}</p>
      {env && (env.installing
        ? <p className="mt-3 font-medium text-brand-700">{t('Installing…')}</p>
        : <button className="btn-primary mt-4" onClick={() => setOpen(true)}><Plus className="h-4 w-4" />{t('Install WordPress')}</button>)}
      {open && env && <InstallOnExisting env={env} onClose={() => setOpen(false)} />}
    </Empty>
  );
}

/**
 * Install paths offered when no WordPress site exists yet (and from the page header afterwards):
 * a new WordPress site, or WordPress on an existing PHP site that has none.
 */
function InstallWordPress({ compact = false, onPicked }: { compact?: boolean; onPicked?: () => void }) {
  const [newSite, setNewSite] = useState(false);
  const [target, setTarget] = useState<any>(null);
  const cands = useQuery({ queryKey: ['wp-candidates'], queryFn: () => get('/wordpress/candidates') });
  const list: any[] = cands.data ?? [];
  const choices = (
    <div className="space-y-4">
      <button type="button" onClick={() => setNewSite(true)}
        className="group flex w-full items-center gap-4 rounded-xl border border-brand-500/60 bg-brand-50/60 p-4 text-left transition-[border-color,transform] duration-150 ease-out hover:border-brand-500 active:scale-[0.99]">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-brand-600 text-brand-ink"><Plus className="h-5 w-5" /></span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{t('New WordPress site')}</span>
          <span className="block text-sm text-stone-600">{t('A PHP site with its database, WordPress installed right after the first deployment.')}</span>
        </span>
        <ArrowRight className="h-4 w-4 shrink-0 text-stone-500 transition-transform duration-150 ease-out group-hover:translate-x-0.5" />
      </button>
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-500">{t('Or on an existing site')}</h3>
        {!cands.data ? <Loading error={cands.error} /> : list.length === 0 ? (
          <p className="rounded-lg border border-dashed border-stone-300 px-4 py-3 text-sm text-stone-500">{t('No PHP site in files mode is waiting for WordPress.')}</p>
        ) : (
          <ul className="divide-y divide-stone-100 overflow-hidden rounded-xl border border-stone-200 bg-surface">{list.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{c.site} <span className="text-stone-400">›</span> {c.environment}</span>
                <span className="block truncate font-mono text-xs text-stone-500">{c.domain}{c.client ? <span className="font-sans"> · {c.client}</span> : null}</span>
              </span>
              {c.installing
                ? <span className="text-xs font-medium text-brand-700">{t('Installing…')}</span>
                : <button className="btn-ghost" onClick={() => setTarget(c)}>{t('Install here')}</button>}
            </li>
          ))}</ul>
        )}
      </div>
    </div>
  );
  return (
    <>
      {compact ? choices : (
        <section className="card grid grid-cols-[minmax(0,1fr)] gap-8 p-6 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] md:p-8">
          <div>
            <span className="grid h-11 w-11 place-items-center rounded-xl bg-shell text-shell-ink"><LayoutTemplate className="h-5 w-5" /></span>
            <h2 className="mt-4 text-xl font-semibold leading-snug">{t('No WordPress site yet')}</h2>
            <p className="mt-2 text-sm text-stone-600">{t('Install the latest version in one click. Navirack then keeps it up to date, backed up and watched.')}</p>
            <ul className="mt-5 space-y-2.5 text-sm text-stone-600">
              <li className="flex gap-2.5"><DatabaseZap className="mt-0.5 h-4 w-4 shrink-0 text-brand-700" />{t('Dedicated database, random table prefix')}</li>
              <li className="flex gap-2.5"><KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-brand-700" />{t('Hard-to-guess administrator login, password shown only once')}</li>
              <li className="flex gap-2.5"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand-700" />{t('Updates with backup and automatic rollback')}</li>
            </ul>
          </div>
          {choices}
        </section>
      )}
      <NewSiteModal open={newSite} wordpress onClose={() => { setNewSite(false); onPicked?.(); }} />
      {target && <InstallOnExisting env={target} onClose={() => { setTarget(null); }} onDone={onPicked} />}
    </>
  );
}

/** WordPress install on an existing environment: a safety backup is taken first, then the files are added at the web root. */
function InstallOnExisting({ env, onClose, onDone }: { env: any; onClose: () => void; onDone?: () => void }) {
  const me = useMe();
  const nav = useNavigate();
  const [wp, setWp] = useState<WpForm>(() => ({ on: true, title: env.site, admin_user: suggestLogin(), admin_email: me.email ?? '', locale: 'fr_FR' }));
  const [created, setCreated] = useState<any>(null);
  const m = useMutation({
    mutationFn: () => post(`/environments/${env.id}/wordpress/install`, { title: wp.title || env.site, admin_user: wp.admin_user, admin_email: wp.admin_email, locale: wp.locale }),
    onSuccess: (r: any) => { setCreated(r); for (const k of [['wp-candidates'], ['wp-fleet'], ['env', env.id]]) queryClient.invalidateQueries({ queryKey: k }); },
  });
  const finish = () => { onClose(); onDone?.(); nav(`/environments/${env.id}`); };
  if (created) return (
    <Modal open onClose={finish} title="WordPress en cours d'installation">
      <WordPressCreated app={created} after={t('A backup of the site is taken, then WordPress is installed (about a minute).')} onDone={finish} done={t('I saved the password — open the environment')} />
    </Modal>
  );
  return (
    <Modal open onClose={onClose} title={t('Install WordPress on {site}', { site: `${env.site} › ${env.environment}` })}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">{t('The files already on this site are backed up first. WordPress then writes its files at the web root (index.php included); restore the backup to go back.')}</p>
        <WordPressFields wp={wp} setWp={setWp} titlePlaceholder={env.site} />
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn-primary" disabled={m.isPending}>{m.isPending ? t('Starting…') : t('Install WordPress')}</button>
        </div>
      </form>
    </Modal>
  );
}
