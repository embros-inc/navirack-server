import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowUpCircle, Construction, KeyRound } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, Loading, PageHeader, SecretOnce, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { t } from '../i18n';

const TYPE: Record<string, string> = { core: 'WordPress', plugin: 'Extension', theme: t('Theme') };

export function WordPressTab({ envId }: { envId: number }) {
  const can = useCan();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'wordpress'], queryFn: () => get(`/environments/${envId}/wordpress`), refetchInterval: (d: any) => (d?.state?.data?.updating ? 3000 : 30_000) });
  const [secret, setSecret] = useState<any>(null);
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId] });
  const update = useMutation({ mutationFn: (items?: any[]) => post(`/environments/${envId}/wordpress/update`, { items }), onSuccess: () => { toast(t('Update started: backup, update, check')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const maint = useMutation({ mutationFn: (on: boolean) => post(`/environments/${envId}/wordpress/maintenance`, { on }), onSuccess: (r: any) => { toast(r.maintenance ? t('Maintenance mode on') : t('Site open again')); inv(); } });
  const toggle = useMutation({ mutationFn: ({ slug, active }: any) => post(`/environments/${envId}/wordpress/plugins/${slug}`, { active }), onSuccess: () => inv(), onError: (e: any) => toast(e.message, 'error') });
  const pw = useMutation({ mutationFn: (login: string) => post(`/environments/${envId}/wordpress/admin-password`, { login }), onSuccess: (r: any) => setSecret(r) });
  const auto = useMutation({ mutationFn: (policy: string) => api('PUT', `/environments/${envId}/wordpress/auto-update`, { policy }), onSuccess: () => { toast(t('Update policy saved')); inv(); } });
  if (!q.data) return <Loading error={q.error} />;
  const w = q.data;
  if (!w.installed) return <Empty>WordPress n'a pas été détecté sur cet environnement (l'inventaire est mis à jour à chaque analyse de sécurité).</Empty>;
  const upd = (c: any) => w.updates.find((u: any) => u.type === c.type && u.slug === c.slug);
  return (
    <div className="space-y-6">
      {w.maintenance && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"><span className="flex items-center gap-2"><Construction className="h-4 w-4" />{t('Maintenance mode on: visitors see a “maintenance” page (code 503).')}</span>{can('deploy') && <button className="btn-ghost" onClick={() => maint.mutate(false)}>{t('Reopen the site')}</button>}</div>}
      <div className="grid gap-4 md:grid-cols-3">
        <section className="card p-4">
          <div className="text-xs text-stone-500">{t('Updates available')}</div>
          <div className="mt-1 text-2xl font-semibold">{w.updates.length}</div>
          {can('deploy') && w.updates.length > 0 && <button className="btn-primary mt-3" disabled={update.isPending || w.updating} onClick={() => { if (confirm(t('Update {length} item(s)? A backup is made first; if anything goes wrong, everything is restored.', { length: w.updates.length }))) update.mutate(undefined); }}>{w.updating ? t('Updating…') : t('Update everything')}</button>}
        </section>
        <section className="card p-4">
          <label className="text-xs text-stone-500" htmlFor="wp-auto">{t('Automatic updates (at night)')}</label>
          <select id="wp-auto" className="input mt-2" disabled={!can('settings') || auto.isPending} value={w.autoUpdate} onChange={(e) => auto.mutate(e.target.value)}>
            <option value="none">{t('Off')}</option><option value="minor">Correctifs uniquement (6.8.1 → 6.8.3)</option><option value="all">{t('All, including major ones')}</option>
          </select>
          <p className="mt-2 text-xs text-stone-500">{t('Always with a backup and automatic rollback.')}</p>
        </section>
        <section className="card p-4">
          <div className="text-xs text-stone-500">Maintenance</div>
          {can('deploy') && !w.maintenance && <button className="btn-ghost mt-2" onClick={() => { if (confirm(t('Close the site to visitors during your work?'))) maint.mutate(true); }}><Construction className="h-4 w-4" />{t('Turn on maintenance mode')}</button>}
          {w.maintenance && <p className="mt-2 text-sm text-amber-700">{t('On')}</p>}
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
      {can('settings') && w.admins.length > 0 && (
        <section className="card p-4">
          <h3 className="mb-2 text-sm font-semibold">Administrateurs WordPress</h3>
          <ul className="divide-y divide-stone-100 text-sm">{w.admins.map((u: any) => (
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
  if (!q.data) return <Loading error={q.error} />;
  const pending = q.data.filter((e: any) => e.updates > 0).length;
  return (
    <>
      <PageHeader title="WordPress" subtitle={t('{length} WordPress site(s) · {pending} with pending updates', { length: q.data.length, pending })}
        actions={isStaff(me) && pending > 0 && <button className="btn-primary" disabled={all.isPending} onClick={() => { if (confirm(t('Update {pending} site(s)? Each one is backed up first and restored if anything goes wrong.', { pending }))) all.mutate(); }}>{t('Update everything')}</button>} />
      {q.data.length === 0 ? <Empty>{t('No WordPress site detected.')}</Empty> : (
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
    </>
  );
}
