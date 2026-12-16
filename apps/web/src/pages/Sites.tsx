import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ConfirmByName, DangerZone, Empty, ErrorBox, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from '../components/ui';
import { hasFeature, isStaff, useMe } from '../me';
import { t } from '../i18n';
import { SiteTrail } from '../components/Crumbs';

/** Hard-to-guess administrator login suggested by default (the user can change it). */
export const suggestLogin = () => `gestion-${Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

export function SitesPage() {
  const me = useMe();
  // /sites?new=git: opened from the Services page (an application built from its code is a site).
  const fromCode = new URLSearchParams(location.search).get('new') === 'git';
  const [open, setOpen] = useState(fromCode);
  const [filter, setFilter] = useState('');
  const q = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const canCreate = isStaff(me) || me.clientRole === 'owner';
  const rows = useMemo(() => (q.data ?? []).filter((s: any) => `${s.name} ${s.client_name} ${s.environments.map((e: any) => e.domains.join(' ')).join(' ')}`.toLowerCase().includes(filter.toLowerCase())), [q.data, filter]);
  return (
    <>
      <PageHeader title="Sites" subtitle={`${q.data?.length ?? 0} site(s)`} actions={canCreate && <button className="btn-primary" onClick={() => setOpen(true)}>Nouveau site</button>} />
      <input className="input mb-4 max-w-xs" placeholder={t('Search a site, a domain…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
      {!q.data ? <Loading error={q.error} /> : rows.length === 0 ? <Empty>Aucun site.</Empty> : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Site</th>{isStaff(me) && <th className="th">{t('Customer')}</th>}<th className="th">Technologie</th><th className="th">Environnements</th></tr></thead>
            <tbody>
              {rows.map((s: any) => (
                <tr key={s.id} className="hover:bg-stone-50">
                  <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/sites/${s.id}`}>{s.name}</Link><div className="text-xs text-stone-500">{s.mode === 'git' ? 'Mode Git' : 'Mode fichiers'}</div></td>
                  {isStaff(me) && <td className="td">{s.client_name}</td>}
                  <td className="td">{s.runtime_pack}</td>
                  <td className="td">
                    <div className="flex flex-wrap gap-2">
                      {s.environments.map((e: any) => (
                        <Link key={e.id} to={`/environments/${e.id}`} className="inline-flex items-center gap-2 rounded-md border border-stone-200 px-2 py-1 text-xs hover:border-brand-500">
                          <span className="font-medium">{e.name}</span><span className="text-stone-500">{e.runtime_branch}</span><Status value={e.status} />
                        </Link>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <NewSiteModal open={open} onClose={() => setOpen(false)} git={fromCode} />
    </>
  );
}

export type WpForm = { on: boolean; title: string; admin_user: string; admin_email: string; locale: string };
export const LOCALES: [string, string][] = [['fr_FR', 'Français'], ['en_US', 'English'], ['es_ES', 'Español'], ['de_DE', 'Deutsch'], ['pt_PT', 'Português'], ['it_IT', 'Italiano']];

/** WordPress install fields (title, administrator, language), shared by the new site form and the install on an existing site. */
export function WordPressFields({ wp, setWp, titlePlaceholder }: { wp: WpForm; setWp: (f: (w: WpForm) => WpForm) => void; titlePlaceholder?: string }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2"><label className="label" htmlFor="wp-title">{t('Site title')}</label><input id="wp-title" className="input" placeholder={titlePlaceholder || 'Mon site'} value={wp.title} onChange={(e) => setWp((w) => ({ ...w, title: e.target.value }))} maxLength={100} /></div>
      <div><label className="label" htmlFor="wp-user">Identifiant administrateur</label><input id="wp-user" className="input" value={wp.admin_user} onChange={(e) => setWp((w) => ({ ...w, admin_user: e.target.value }))} required pattern="[A-Za-z0-9._\-]{4,40}" title={t('4 to 40 letters, digits, . _ - (not admin, root, test…)')} /></div>
      <div><label className="label" htmlFor="wp-email">E-mail administrateur</label><input id="wp-email" className="input" type="email" value={wp.admin_email} onChange={(e) => setWp((w) => ({ ...w, admin_email: e.target.value }))} required /></div>
      <div><label className="label" htmlFor="wp-locale">Langue</label>
        <select id="wp-locale" className="input" value={wp.locale} onChange={(e) => setWp((w) => ({ ...w, locale: e.target.value }))}>
          {LOCALES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select></div>
      <p className="text-xs text-stone-500 sm:col-span-2 sm:self-end">{t('A strong password is generated and shown only once.')}</p>
    </div>
  );
}

/** Shown once after a WordPress install was queued: administrator login, password (once), table prefix. */
export function WordPressCreated({ app, after, onDone, done }: { app: any; after: string; onDone: () => void; done: string }) {
  return (
    <>
      <p className="mb-3 text-sm text-stone-600">{after} {t('Then sign in at')} <span className="font-mono text-xs">{app.admin_url}</span> {t('with the login')} <strong>{app.admin_user}</strong>.</p>
      <SecretOnce label={t('Password of {admin_user}', { admin_user: app.admin_user })} value={app.admin_password} />
      <p className="mt-2 text-xs text-stone-500">{t('Database tables prefixed')}{' '}<span className="font-mono">{app.table_prefix}</span>{' '}{t('(not the default wp_ prefix). SFTP access: the site\'s Files tab.')}</p>
      <div className="flex justify-end pt-4"><button className="btn-primary" onClick={onDone}>{done}</button></div>
    </>
  );
}

/** New site form. With `wordpress`, the form is narrowed to a WordPress site (PHP, files mode, install ticked). */
export function NewSiteModal({ open, onClose, wordpress = false, git = false }: { open: boolean; onClose: () => void; wordpress?: boolean; git?: boolean }) {
  const me = useMe();
  const nav = useNavigate();
  const toast = useToast();
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: () => get('/catalog'), enabled: open });
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: open && isStaff(me) });
  const [f, setF] = useState<any>({ name: '', runtime_pack: git ? 'node' : 'php', mode: git ? 'git' : 'files', preset: git ? '' : 'wordpress', domain: '', git_repo: '', git_branch: 'main' });
  const pack = catalog.data?.find((p: any) => p.id === f.runtime_pack);
  const branches = (pack?.branches ?? []).filter((b: any) => b.status === 'managed');
  const set = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  const [wp, setWp] = useState<WpForm>(() => ({ on: wordpress, title: '', admin_user: wordpress ? suggestLogin() : '', admin_email: wordpress ? (me.email ?? '') : '', locale: 'fr_FR' }));
  const canWp = f.runtime_pack === 'php' && f.mode === 'files' && hasFeature(me, 'wordpress');
  const [created, setCreated] = useState<any>(null);
  const goToDeployment = (r: any) => { onClose(); setCreated(null); nav(`/environments/${r.environment.id}/deployments/${r.environment.firstDeployment}`); };
  const m = useMutation({
    mutationFn: () => post('/sites', {
      client_id: isStaff(me) ? Number(f.client_id) : me.clientId,
      name: f.name, runtime_pack: f.runtime_pack, mode: f.mode,
      runtime_branch: f.runtime_branch || undefined, runtime_variant: f.runtime_variant || undefined,
      preset: f.preset || undefined, domain: f.domain || undefined,
      git_repo: f.mode === 'git' ? f.git_repo : undefined, git_branch: f.mode === 'git' ? f.git_branch : undefined,
      app: canWp && wp.on ? { kind: 'wordpress', title: wp.title || f.name, admin_user: wp.admin_user, admin_email: wp.admin_email, locale: wp.locale } : undefined,
    }),
    onSuccess: (r: any) => {
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      toast(t('Site created: first deploy started'));
      if (r.app) setCreated(r); else goToDeployment(r);
    },
  });
  const domainField = <div><label className="label" htmlFor="site-domain">Domaine (facultatif)</label><input id="site-domain" className="input" placeholder="exemple.ci" value={f.domain} onChange={(e) => set('domain', e.target.value)} /></div>;
  if (created) return (
    <Modal open={open} onClose={() => goToDeployment(created)} title="WordPress en cours d'installation">
      <WordPressCreated app={created.app} after={t('The install starts right after the first deployment.')} onDone={() => goToDeployment(created)} done={t('I saved the password — follow the deployment')} />
    </Modal>
  );
  return (
    <Modal open={open} onClose={onClose} title={wordpress ? t('New WordPress site') : 'Nouveau site'}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        {isStaff(me) && (
          <div><label className="label">{t('Customer')}</label>
            <select className="input" value={f.client_id ?? ''} onChange={(e) => set('client_id', e.target.value)} required>
              <option value="">Choisir…</option>
              {clients.data?.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}
        <div><label className="label">{t('Site name')}</label><input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} required minLength={2} /></div>
        {wordpress && domainField}
        {wordpress ? (
          <div><label className="label" htmlFor="wp-php">{t('PHP version')}</label>
            <select id="wp-php" className="input" value={f.runtime_branch ?? ''} onChange={(e) => set('runtime_branch', e.target.value)}>
              <option value="">Recommandée{branches.find((b: any) => b.isDefault) ? ` (${branches.find((b: any) => b.isDefault).branch})` : ''}</option>
              {branches.map((b: any) => <option key={b.branch} value={b.branch}>{b.branch}{b.isNew ? ' — nouvelle' : ''}</option>)}
            </select>
          </div>
        ) : <>
        <div className="grid grid-cols-2 gap-3">
          <div><label className="label">Technologie</label>
            <select className="input" value={f.runtime_pack} onChange={(e) => { const p = catalog.data?.find((x: any) => x.id === e.target.value); setF((x: any) => ({ ...x, runtime_pack: e.target.value, runtime_branch: '', runtime_variant: '', preset: '', mode: p?.modes.includes(x.mode) ? x.mode : p?.modes[0] })); }}>
              {catalog.data?.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <div><label className="label">Version</label>
            <select className="input" value={f.runtime_branch ?? ''} onChange={(e) => set('runtime_branch', e.target.value)}>
              <option value="">Recommandée{branches.find((b: any) => b.isDefault) ? ` (${branches.find((b: any) => b.isDefault).branch})` : ''}</option>
              {branches.map((b: any) => <option key={b.branch} value={b.branch}>{b.branch}{b.isNew ? ' — nouvelle' : ''}</option>)}
            </select>
          </div>
          {pack && pack.variants.length > 1 && (
            <div><label className="label">Variante</label>
              <select className="input" value={f.runtime_variant ?? ''} onChange={(e) => set('runtime_variant', e.target.value)}>
                {pack.variants.map((v: any) => <option key={v.key} value={v.default ? '' : v.key}>{v.label}</option>)}
              </select>
            </div>
          )}
          {pack && pack.presets.length > 0 && (
            <div><label className="label">{t('Preset')}</label>
              <select className="input" value={f.preset} onChange={(e) => {
                // A preset may name its variant (FastAPI → Uvicorn): select it, '' standing for the default variant.
                const pr = pack.presets.find((x: any) => x.key === e.target.value);
                const v = pr?.variant ? pack.variants.find((x: any) => x.key === pr.variant) : null;
                setF((x: any) => ({ ...x, preset: e.target.value, runtime_variant: v ? (v.default ? '' : v.key) : x.runtime_variant }));
              }}>
                <option value="">{t('None')}</option>
                {pack.presets.map((p: any) => <option key={p.key} value={p.key}>{p.label}</option>)}
              </select>
            </div>
          )}
        </div>
        <div><label className="label">Mode</label>
          <div className="flex gap-2">
            {pack?.modes.filter((mo: string) => mo !== 'git' || hasFeature(me, 'git')).map((mo: string) => (
              <button type="button" key={mo} onClick={() => set('mode', mo)} className={`flex-1 rounded-md border px-3 py-2 text-left text-sm ${f.mode === mo ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
                <div className="font-medium">{mo === 'git' ? 'Git' : 'Fichiers'}</div>
                <div className="text-xs text-stone-500">{mo === 'git' ? t('Deployed from a repository') : t('Changed through SFTP / file manager')}</div>
              </button>
            ))}
          </div>
        </div>
        {f.mode === 'git' && (
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2"><label className="label">{t('Git repository (URL)')}</label><input className="input" type="url" placeholder="https://github.com/organisation/depot.git" value={f.git_repo} onChange={(e) => set('git_repo', e.target.value)} required /></div>
            <div><label className="label">Branche</label><input className="input" value={f.git_branch} onChange={(e) => set('git_branch', e.target.value)} /></div>
          </div>
        )}
        </>}
        {canWp && wordpress && <WordPressFields wp={wp} setWp={setWp} titlePlaceholder={f.name} />}
        {canWp && !wordpress && (
          <div className="rounded-md border border-stone-200 p-3">
            <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={wp.on} onChange={(e) => { const on = e.target.checked; setWp((w) => ({ ...w, on, admin_user: on && !w.admin_user ? suggestLogin() : w.admin_user })); }} />{' '}{t('Install WordPress (latest version)')}</label>
            {wp.on && <div className="mt-3"><WordPressFields wp={wp} setWp={setWp} titlePlaceholder={f.name} /></div>}
          </div>
        )}
        {!wordpress && domainField}
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn-primary" disabled={m.isPending}>{m.isPending ? t('Creating…') : t('Create and deploy')}</button>
        </div>
      </form>
    </Modal>
  );
}

export function SitePage() {
  const { id } = useParams();
  const toast = useToast();
  const q = useQuery({ queryKey: ['site', Number(id)], queryFn: () => get(`/sites/${id}`) });
  const [name, setName] = useState('staging');
  const addEnv = useMutation({
    mutationFn: () => post(`/sites/${id}/environments`, { name, clone_from: q.data?.environments[0]?.id }),
    onSuccess: () => { toast(t('Environment created')); queryClient.invalidateQueries({ queryKey: ['site', Number(id)] }); },
  });
  const nav = useNavigate();
  const me = useMe();
  const [deleting, setDeleting] = useState(false);
  const del = useMutation({
    mutationFn: () => api('DELETE', `/sites/${id}`, { confirm: q.data.name }),
    onSuccess: () => { toast(t('Site deleted. A final backup was kept.')); queryClient.invalidateQueries({ queryKey: ['sites'] }); nav('/sites'); },
  });
  const [moving, setMoving] = useState(false);
  const [target, setTarget] = useState('');
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: moving && isStaff(me) });
  const move = useMutation<any>({
    mutationFn: () => post(`/sites/${id}/transfer`, { client_id: Number(target), confirm: q.data.name }),
    onSuccess: (r) => {
      toast(`Site transféré${r.collaborator_access_removed ? ` (${r.collaborator_access_removed} accès collaborateur retiré(s))` : ''}`);
      setMoving(false); setTarget(''); queryClient.invalidateQueries({ queryKey: ['site', Number(id)] }); queryClient.invalidateQueries({ queryKey: ['sites'] });
    },
  });
  if (!q.data) return <Loading error={q.error} />;
  const canDelete = isStaff(me) || me.clientRole === 'owner';
  return (
    <>
      <SiteTrail siteId={q.data.id} />
      <PageHeader title={q.data.name} subtitle={`${q.data.client_name} · ${q.data.runtime_pack} · ${q.data.mode === 'git' ? 'mode Git' : 'mode fichiers'}`} />
      <div className="grid gap-3 md:grid-cols-2">
        {q.data.environments.map((e: any) => (
          <Link key={e.id} to={`/environments/${e.id}`} className="card block min-w-0 p-4 transition-colors duration-150 hover:border-line-strong">
            <div className="flex items-center justify-between"><span className="font-medium">{e.name}</span><Status value={e.status} /></div>
            <div className="mt-1 text-sm text-stone-500">{e.runtime_branch} · {e.runtime_variant}</div>
            <div className="mt-2 truncate text-xs text-stone-500">{e.domains.join(', ')}</div>
          </Link>
        ))}
        <form className="card flex min-w-0 flex-wrap items-end gap-2 border-dashed p-4" onSubmit={(ev) => { ev.preventDefault(); addEnv.mutate(); }}>
          <div className="min-w-0 flex-1 basis-48"><label className="label" htmlFor="new-env-name">Nouvel environnement (copie de la configuration de « {q.data.environments[0]?.name} »)</label><input id="new-env-name" className="input" value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z][a-z0-9-]{1,19}" /></div>
          <button className="btn-ghost" disabled={addEnv.isPending}>{t('Add')}</button>
        </form>
      </div>
      <div className="mt-3"><ErrorBox error={addEnv.error} /></div>
      {isStaff(me) && <DangerZone title={t('Transfer to another customer')} text={t('The site moves with its environments, domains, backups and history. The collaborators of the previous customer lose their access.')} action={t('Transfer…')} onClick={() => setMoving(true)} />}
      <ConfirmByName open={moving} onClose={() => { setMoving(false); setTarget(''); }} title={t('Transfer the site')} name={q.data.name} action={t('Transfer')} pendingLabel="Transfert…" ready={!!target}
        description={<>
          <p className="mb-3">{t('Currently with')}{' '}<b>{q.data.client_name}</b>{t('. Both owners will be told by e-mail.')}</p>
          <label className="label" htmlFor="transfer-client">Nouveau client</label>
          <select id="transfer-client" className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choisir…</option>
            {clients.data?.filter((c: any) => c.id !== q.data.client_id).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </>}
        pending={move.isPending} error={move.error} onConfirm={() => move.mutate()} />
      {canDelete && <DangerZone title={t('Delete the site')} text={t('All its environments, files and databases are deleted. A final backup of each one is kept.')} action={t('Delete the site')} onClick={() => setDeleting(true)} />}
      <ConfirmByName open={deleting} onClose={() => setDeleting(false)} title={t('Delete the site')} name={q.data.name} action={t('Delete for good')}
        description={<>Les {q.data.environments.length} environnement(s) de <b>{q.data.name}</b>{' '}{t('will be stopped and deleted after a final backup.')}</>}
        pending={del.isPending} error={del.error} onConfirm={() => del.mutate()} />
    </>
  );
}
