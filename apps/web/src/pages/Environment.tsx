import { RegistryAccess } from '../components/RegistryAccess';
import { AuditChanges, otherDetails } from '../components/AuditChanges';
import { RestoreDialog } from '../components/RestoreDialog';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DbManagerButton } from './DbTools';
const TerminalTab = lazy(() => import('./Terminal').then((m) => ({ default: m.TerminalTab })));
import { CanCtx, useCan } from '../can';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient, useLive } from '../api';
import { EnvironmentSecurity } from './Security';
import { FileManager } from './Files';
import { DomainsTab, VariablesTab } from './Domains';
import { CronTab } from './Cron';
import { Gauge, MailTab } from './Mail';
import { LineChart } from '../components/LineChart';
import { HttpCheckCard, SiteLogs, UptimeCard } from './Observability';
import { MonitoringTab } from './Monitoring';
import { WordPressTab } from './WordPress';
import { ImportTab } from './Import';
import { ServicesSection } from '../components/Services';
import { EnvironmentServicesTab } from './Services';
import { BackupBrowser } from '../components/BackupBrowser';
import { duration, Empty, ErrorBox, fmtBytes, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, useToast, ConfirmByName, DangerZone } from '../components/ui';
import { SectionTabs, type SectionTab, type SubTab } from '../components/SectionTabs';
import { SiteTrail } from '../components/Crumbs';
import { Activity as ActivityIcon, Blocks, Boxes, DatabaseBackup, FolderOpen, Globe, LayoutGrid, Rocket, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { hasFeature, isStaff, useMe } from '../me';
import { t } from '../i18n';
import { PlaceButtons, useView } from '../view';
import { HourGrid, localHour } from '../components/HourGrid';

/** Statuses during which the page polls the server (see the environment query). */
const BUSY = ['deploying', 'provisioning'];

const invalidateEnv = (id: number) => queryClient.invalidateQueries({ queryKey: ['env', id] });

export function EnvironmentPage() {
  const id = Number(useParams().id);
  // Live events refresh this page, but they can be lost (proxy buffering, sleeping tab): while an operation is
  // under way, also poll, so that the status badge never stays on “Deploying…” after the deploy has ended.
  const q = useQuery({ queryKey: ['env', id, 'detail'], queryFn: () => get(`/environments/${id}`),
    refetchInterval: (query: any) => (BUSY.includes(query.state.data?.status) ? 3000 : false) });
  const toast = useToast();
  const action = useMutation({
    mutationFn: (a: string) => post(`/environments/${id}/actions/${a}`),
    onSuccess: (_r, a) => toast({ start: t('Start requested'), stop: t('Stop requested'), restart: t('Restart requested') }[a]!),
    onError: (e: any) => toast(e.message, 'error'),
  });
  const deploy = useMutation({
    mutationFn: () => post(`/environments/${id}/deployments`, {}),
    onSuccess: (d: any) => { toast(t('Deploy #{number} started', { number: d.number })); invalidateEnv(id); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const nav = useNavigate();
  const loc = useLocation();
  const base = `/environments/${id}`;
  const me = useMe();
  const view = useView();
  const simple = view.mode === 'simple';
  const sub = loc.pathname.slice(base.length).replace(/^\//, '').split('/');
  if (!q.data) return <Loading error={q.error} />;
  const e = q.data;
  const can = (perm: string) => !e.can || e.can.includes(perm);
  const canImport = can('files') && can('database') && ['php', 'static'].includes(e.runtime_pack);
  // Sections, each with its pages: 10 entries instead of 13, the rarely used ones grouped (URLs unchanged).
  const sub_ = (key: string, label: string, show = true): SubTab | null => (show ? { key, label, to: `${base}/${key}` } : null);
  const kids = (...l: (SubTab | null)[]) => l.filter((x): x is SubTab => !!x);
  const SECTIONS: (SectionTab & { perm: string })[] = [
    { key: '', label: t('Overview'), to: base, icon: LayoutGrid, perm: 'view' },
    { key: 'deployments', label: t('Deploys'), to: `${base}/deployments`, icon: Rocket, perm: 'view' },
    { key: 'domains', label: t('Domains'), to: `${base}/domains`, icon: Globe, perm: 'view' },
    { key: 'services', label: t('Services'), to: `${base}/services`, icon: Boxes, perm: 'view' },
    ...(e.wordpress && hasFeature(me, 'wordpress') ? [{ key: 'wordpress', label: 'WordPress', to: `${base}/wordpress`, icon: Blocks, perm: 'view' }] : []),
    { key: 'settings', label: t('Configuration'), to: `${base}/settings`, icon: SlidersHorizontal, perm: 'view',
      children: kids(sub_('settings', t('Runtime')), sub_('variables', t('Variables and sleep'), can('settings') && !simple), sub_('cron', t('Scheduled tasks'), hasFeature(me, 'cron') && !simple), sub_('mail', t('E-mails'), hasFeature(me, 'site_mail'))) },
    { key: 'files', label: t('Files'), to: `${base}/files`, icon: FolderOpen, perm: 'files',
      children: kids(sub_('files', t('File manager')), sub_('access', t('SFTP / SSH accounts'), !simple), sub_('terminal', 'Terminal', can('ssh') && hasFeature(me, 'ssh') && !simple), sub_('import', t('Import a site'), canImport)) },
    { key: 'backups', label: t('Backups'), to: `${base}/backups`, icon: DatabaseBackup, perm: 'backups.read' },
    { key: 'monitoring', label: t('Monitoring'), to: `${base}/monitoring`, icon: ActivityIcon, perm: 'view',
      children: kids(sub_('monitoring', t('Availability and alerts')), sub_('journal', t('Activity log'))) },
    { key: 'security', label: t('Security'), to: `${base}/security`, icon: ShieldCheck, perm: 'view' },
  ];
  const TABS = SECTIONS.filter((x) => can(x.perm));
  // Pages grouped under a section (their own URLs still work).
  const GROUP: Record<string, string> = { variables: 'settings', cron: 'settings', mail: 'settings', access: 'files', terminal: 'files', import: 'files', journal: 'monitoring' };
  const active = GROUP[sub[0]] ?? sub[0];
  const depId = sub[0] === 'deployments' && sub[1] ? Number(sub[1]) : null;
  const busy = e.status === 'deploying' || e.status === 'provisioning';
  return (
    <>
      <SiteTrail siteId={e.site_id} envId={e.id} resource="app" status={e.status} />
      <PageHeader
        title={<span className="flex items-center gap-3">{e.name} <Status value={e.status} /></span>}
        subtitle={<span className="flex flex-wrap items-center gap-x-2">{e.pack_name} {e.runtime_branch} · {e.runtime_variant} {e.domains.map((d: string) => <a key={d} href={`https://${d}`} target="_blank" rel="noreferrer" className="break-all text-brand-700 hover:underline">{d}</a>)}</span>}
        actions={<>
          {can('control') && (e.status === 'stopped' || e.status === 'sleeping'
            ? <button className="btn-ghost" disabled={action.isPending} onClick={() => action.mutate('start')}>{t('Start')}</button>
            : <button className="btn-ghost" disabled={action.isPending || busy || !e.orchestrator_ref} onClick={() => action.mutate('stop')}>{t('Stop')}</button>)}
          {can('control') && <button className="btn-ghost" disabled={action.isPending || busy || !e.orchestrator_ref} onClick={() => action.mutate('restart')}>{t('Restart')}</button>}
          <PlaceButtons place="environment" values={{ site: e.site_slug ?? e.site_name, site_id: e.site_id, environment: e.slug, environment_id: e.id, domain: e.domains[0], client: e.client_slug, client_id: e.client_id }} />
          {can('deploy') && <button className="btn-primary" disabled={deploy.isPending} onClick={() => deploy.mutate(undefined, { onSuccess: (d: any) => nav(`${base}/deployments/${d.id}`) })}>{t('Deploy')}</button>}
        </>}
      />
      <SectionTabs tabs={TABS} active={active} activeSub={sub[0]} />
      {simple && <p className="-mt-2 mb-4 text-xs text-stone-500">{t('Simple view: variables, scheduled tasks, SFTP accounts and the terminal are folded away.')}{' '}
        <button type="button" className="text-brand-700 underline" onClick={() => view.setMode('full')}>{t('Show everything')}</button></p>}
      <CanCtx.Provider value={can}>
      {!TABS.some((x) => x.key === active) && <div className="card p-6 text-sm text-stone-600">Vous n'avez pas accès à cette partie. Demandez au propriétaire du compte d'élargir vos droits.</div>}
      {sub[0] === '' && <Overview env={e} />}
      {sub[0] === 'deployments' && (depId ? <DeploymentView envId={id} depId={depId} /> : <Deployments envId={id} />)}
      {sub[0] === 'settings' && <Settings envId={id} ownContainer={['dockerfile', 'image', 'inline'].includes(e.build_mode)} />}
      {sub[0] === 'domains' && <DomainsTab envId={id} />}
      {sub[0] === 'services' && <EnvironmentServicesTab envId={id} canEdit={can('settings')} />}
      {sub[0] === 'variables' && <><VariablesTab envId={id} env={e} /><ServicesSection envId={id} canEdit={can('settings')} /></>}
      {sub[0] === 'wordpress' && <WordPressTab envId={id} view={sub[1]} />}
      {sub[0] === 'cron' && <CronTab envId={id} />}
      {sub[0] === 'mail' && <MailTab envId={id} />}
      {sub[0] === 'import' && canImport && <ImportTab envId={id} envName={e.name} />}
      {sub[0] === 'files' && can('files') && <FileManager envId={id} />}
      {sub[0] === 'access' && can('files') && <Access envId={id} />}
      {sub[0] === 'terminal' && can('ssh') && hasFeature(me, 'ssh') && <Suspense fallback={<Loading />}><TerminalTab envId={id} /></Suspense>}
      {sub[0] === 'backups' && can('backups.read') && <Backups envId={id} />}
      {sub[0] === 'monitoring' && <MonitoringTab envId={id} />}
      {sub[0] === 'security' && <EnvironmentSecurity envId={id} />}
      {sub[0] === 'journal' && <Journal envId={id} />}
      </CanCtx.Provider>
    </>
  );
}

/** How a Git environment is built: from its pack, or from the repository's own Dockerfile (path and port). */
function BuildModeCard({ env }: { env: any }) {
  const can = useCan();
  const toast = useToast();
  const [f, setF] = useState({ build_mode: env.build_mode ?? 'pack', dockerfile_path: env.dockerfile_path ?? 'Dockerfile', app_port: env.app_port ? String(env.app_port) : '' });
  const [registry, setRegistry] = useState<number | null>(env.registry_credential_id ?? null);
  const save = useMutation({
    mutationFn: async () => {
      const r = await api('PUT', `/environments/${env.id}/build`, {
        build_mode: f.build_mode, dockerfile_path: f.build_mode === 'dockerfile' ? f.dockerfile_path : null, app_port: f.app_port ? Number(f.app_port) : null,
      });
      // A registry access only serves a Dockerfile build; switching back to the pack leaves none attached.
      const wanted = f.build_mode === 'dockerfile' ? registry : null;
      if (wanted !== (env.registry_credential_id ?? null)) await api('PATCH', `/environments/${env.id}`, { registry_credential_id: wanted });
      return r;
    },
    onSuccess: () => { toast(t('Saved: applies at the next deploy')); invalidateEnv(env.id); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const editable = can('settings');
  return (
    <div className="card p-4">
      <h3 className="mb-3 text-sm font-semibold">{t('Build')}</h3>
      <div className="grid gap-3 text-sm">
        <label className="flex items-center gap-2"><input type="radio" disabled={!editable} checked={f.build_mode === 'pack'} onChange={() => setF({ ...f, build_mode: 'pack' })} />
          {t('With the {name} pack (image generated by Navirack)', { name: env.pack_name })}</label>
        <label className="flex items-center gap-2"><input type="radio" disabled={!editable} checked={f.build_mode === 'dockerfile'} onChange={() => setF({ ...f, build_mode: 'dockerfile' })} />
          {t('With the project\'s own Dockerfile')}</label>
        {f.build_mode === 'dockerfile' && (
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">{t('Dockerfile path')}</label><input className="input" disabled={!editable} value={f.dockerfile_path} onChange={(e) => setF({ ...f, dockerfile_path: e.target.value })} /></div>
            <div><label className="label">{t('Application port')}</label><input className="input" inputMode="numeric" disabled={!editable} value={f.app_port} placeholder="8080" onChange={(e) => setF({ ...f, app_port: e.target.value.replace(/\D/g, '') })} /></div>
            {editable && <RegistryAccess className="col-span-2" clientId={env.client_id ?? null} value={registry} onChange={setRegistry} />}
          </div>
        )}
        {editable && <div><button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button></div>}
      </div>
    </div>
  );
}

/** A ready-made image (its reference) or a Dockerfile written in the panel (its text): changed here, applied at the next deploy. */
function OwnContainerCard({ env }: { env: any }) {
  const can = useCan();
  const toast = useToast();
  const image = env.build_mode === 'image';
  const [value, setValue] = useState<string>((image ? env.source_image : env.inline_dockerfile) ?? '');
  const [registry, setRegistry] = useState<number | null>(env.registry_credential_id ?? null);
  const save = useMutation({
    mutationFn: () => api('PATCH', `/environments/${env.id}`, { ...(image ? { source_image: value.trim() } : { inline_dockerfile: value }), registry_credential_id: registry }),
    onSuccess: () => { toast(t('Saved: applies at the next deploy')); invalidateEnv(env.id); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const editable = can('settings');
  return (
    <div className="card p-4">
      <h3 className="mb-3 text-sm font-semibold">{t('Build')}</h3>
      <div className="grid gap-3 text-sm">
        {image ? (
          <div><label className="label" htmlFor="own-image">{t('Image')}</label><input id="own-image" className="input font-mono text-sm" spellCheck={false} disabled={!editable} value={value} onChange={(e) => setValue(e.target.value)} /></div>
        ) : (
          <div><label className="label" htmlFor="own-dockerfile">Dockerfile</label><textarea id="own-dockerfile" className="input min-h-[10rem] font-mono text-sm" spellCheck={false} disabled={!editable} value={value} onChange={(e) => setValue(e.target.value)} /></div>
        )}
        {editable && <RegistryAccess image={image ? value : undefined} clientId={env.client_id ?? null} value={registry} onChange={setRegistry} />}
        {env.app_port && <p className="text-xs text-stone-500">{t('Application port')} : {env.app_port}</p>}
        {editable && <div><button className="btn-primary" disabled={save.isPending || !value.trim()} onClick={() => save.mutate()}>{t('Save')}</button></div>}
      </div>
    </div>
  );
}

/** Commands around a deployment: one before traffic moves (migrations; a failure keeps the live version), one after. */
function DeployCommandsCard({ env }: { env: any }) {
  const can = useCan();
  const toast = useToast();
  const [f, setF] = useState({ release_command: env.release_command ?? '', post_deploy_command: env.post_deploy_command ?? '' });
  const save = useMutation({
    mutationFn: () => api('PATCH', `/environments/${env.id}`, { release_command: f.release_command, post_deploy_command: f.post_deploy_command }),
    onSuccess: () => { toast(t('Saved: applies at the next deploy')); invalidateEnv(env.id); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const editable = can('settings');
  return (
    <div className="card p-4">
      <h3 className="mb-1 text-sm font-semibold">{t('Deploy commands')}</h3>
      <p className="mb-3 text-xs text-stone-500">{t('Optional. They run with the site\'s variables and storage.')}</p>
      <div className="grid gap-3 text-sm">
        <div><label className="label" htmlFor="release-cmd">{t('Before traffic moves')}</label>
          <input id="release-cmd" className="input font-mono text-xs" spellCheck={false} disabled={!editable} placeholder="php artisan migrate --force" value={f.release_command} onChange={(e) => setF({ ...f, release_command: e.target.value })} />
          <p className="mt-1 text-xs text-stone-500">{t('If it fails, the deployment stops and the current version stays online.')}</p></div>
        <div><label className="label" htmlFor="post-cmd">{t('After the new version is online')}</label>
          <input id="post-cmd" className="input font-mono text-xs" spellCheck={false} disabled={!editable} placeholder="php artisan cache:clear" value={f.post_deploy_command} onChange={(e) => setF({ ...f, post_deploy_command: e.target.value })} /></div>
        {editable && <div><button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button></div>}
      </div>
    </div>
  );
}

function Overview({ env }: { env: any }) {
  const can = useCan();
  const toast = useToast();
  const me = useMe();
  const nav = useNavigate();
  const site = useQuery({ queryKey: ['site', env.site_id], queryFn: () => get(`/sites/${env.site_id}`) });
  const [deleting, setDeleting] = useState(false);
  const del = useMutation({
    mutationFn: () => api('DELETE', `/environments/${env.id}`, { confirm: env.name }),
    onSuccess: () => { toast(t('Environment deleted. A final backup was kept.')); queryClient.invalidateQueries({ queryKey: ['site', env.site_id] }); nav(`/sites/${env.site_id}`); },
  });
  const canDelete = (isStaff(me) || me.clientRole === 'owner') && (site.data?.environments.length ?? 1) > 1;
  const [secret, setSecret] = useState<any>(null);
  const reset = useMutation({ mutationFn: () => post(`/environments/${env.id}/database/reset-password`), onSuccess: setSecret, onError: (e: any) => toast(e.message, 'error') });
  const ops = useQuery({ queryKey: ['env', env.id, 'operations'], queryFn: () => get(`/environments/${env.id}/operations`) });
  const rt = env.runtime;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="card p-4">
        <h3 className="mb-3 text-sm font-semibold">Runtime</h3>
        <dl className="grid grid-cols-2 gap-y-2 text-sm">
          <dt className="text-stone-500">Technologie</dt><dd>{env.pack_name} {env.runtime_branch}</dd>
          <dt className="text-stone-500">{t('Version status')}</dt><dd>{rt && <Status value={rt.status} />}{rt?.isNew && <span className="ml-2 text-xs text-sky-700">nouvelle</span>}</dd>
          <dt className="text-stone-500">Correctifs</dt><dd>{env.version_policy === 'track' ? `Suivi automatique (${rt?.latest_patch ?? 'dernier'})` : t('Pinned to {pinned_patch}', { pinned_patch: env.pinned_patch })}</dd>
          <dt className="text-stone-500">{t('End of support')}</dt><dd>{rt?.eol_at ?? '—'}</dd>
          <dt className="text-stone-500">Mode</dt><dd>{env.mode === 'git' ? `Git — ${env.git_repo ?? ''} (${env.git_branch ?? 'main'})` : 'Fichiers'}</dd>
        </dl>
        {rt?.status === 'legacy' && <p className="mt-3 rounded bg-amber-50 p-2 text-xs text-amber-800">Cette version n'est plus proposée aux nouveaux sites. Prévoyez une migration depuis l'onglet Configuration.</p>}
      </div>
      {env.build_mode === 'image' || env.build_mode === 'inline' ? <OwnContainerCard env={env} /> : env.mode === 'git' && <BuildModeCard env={env} />}
      <div className="card p-4">
        <h3 className="mb-3 text-sm font-semibold">{t('Last deploy')}</h3>
        {env.lastDeployment ? (
          <Link to={`/environments/${env.id}/deployments/${env.lastDeployment.id}`} className="flex items-center justify-between text-sm hover:underline">
            <span>#{env.lastDeployment.number} · {fmtDate(env.lastDeployment.created_at)}</span><Status task value={env.lastDeployment.status} />
          </Link>
        ) : <p className="text-sm text-stone-500">{t('None.')}</p>}
        <h3 className="mb-2 mt-5 text-sm font-semibold">{t('Recent operations')}</h3>
        <ul className="space-y-1 text-sm">
          {(ops.data ?? []).slice(0, 5).map((o: any) => (
            <li key={o.id}>
              <div className="flex items-center justify-between"><span>{({ deploy: t('Deploy'), start: t('Start'), stop: t('Stop'), restart: t('Restart'), backup: 'Sauvegarde', restore: 'Restauration', scan: t('Security scan'), 'security-fix': t('Security fix'), sync: 'Copie d\'environnement', 'wp-update': t('WordPress update'), 'app-install': t('WordPress install') } as any)[o.kind] ?? o.kind}</span><Status task value={o.status} /></div>
              {/* Why it failed, without opening anything: the agent's message (antivirus missing, memory, destination…). */}
              {o.status === 'failed' && o.error && <p className="mt-0.5 line-clamp-2 break-words text-xs text-red-700" title={o.error}>{o.error}</p>}
            </li>
          ))}
        </ul>
      </div>
      {env.database && (
        <div className="card p-4">
          <h3 className="mb-3 text-sm font-semibold">{t('Database')}</h3>
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-stone-500">Moteur</dt><dd>{env.database.engine}</dd>
            <dt className="text-stone-500">Base</dt><dd className="font-mono text-xs">{env.database.name}</dd>
            <dt className="text-stone-500">Utilisateur</dt><dd className="font-mono text-xs">{env.database.username}</dd>
          </dl>
          {can('database') && (
            <div className="mt-3 flex flex-wrap gap-2">
              <DbManagerButton envId={env.id} />
              <a className="btn-ghost" href={`/api/environments/${env.id}/database/export`} download>Exporter (.sql.gz)</a>
              <DbImport env={env} />
              <button className="btn-ghost" onClick={() => reset.mutate()} disabled={reset.isPending}>{t('Regenerate the password')}</button>
            </div>
          )}
          {secret && <div className="mt-3"><SecretOnce label={t('Database password')} value={secret.password} /><p className="mt-1 text-xs text-stone-500">{t('Redeploy so the site uses the new password.')}</p></div>}
        </div>
      )}
      {env.mode === 'git' && <WebhookCard envId={env.id} />}
      {env.runtime_pack !== 'wordpress' && <DeployCommandsCard env={env} />}
      <div className="card p-4">
        <h3 className="mb-3 text-sm font-semibold">{t('Connection')}</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 [&_dd]:break-words [&_dd]:min-w-0 gap-y-2 text-sm">
          <dt className="text-stone-500">SFTP</dt><dd className="font-mono text-xs">{env.connection.sftp.host}:{env.connection.sftp.port}</dd>
          <dt className="text-stone-500">SSH</dt><dd className="font-mono text-xs">{env.connection.ssh.host}:{env.connection.ssh.port}</dd>
        </dl>
        <Link to={`/environments/${env.id}/access`} className="mt-3 inline-block text-sm text-brand-700 hover:underline">{t('Manage the accounts →')}</Link>
      </div>
      <div className="md:col-span-2"><UptimeCard env={env} /></div>
      <div className="md:col-span-2"><HttpCheckCard env={env} /></div>
      <div className="md:col-span-2"><UsageCard env={env} /></div>
      {can('settings') && (site.data?.environments.length ?? 1) > 1 && <div className="md:col-span-2"><SyncCard env={env} others={site.data.environments.filter((x: any) => x.id !== env.id)} /></div>}
      {canDelete && <div className="md:col-span-2"><DangerZone title="Supprimer cet environnement" text={t('The application, its files and its database are deleted after a final backup.')} action="Supprimer l'environnement" onClick={() => setDeleting(true)} /></div>}
      <ConfirmByName open={deleting} onClose={() => setDeleting(false)} title="Supprimer l'environnement" name={env.name} action={t('Delete for good')}
        description={<>L'environnement <b>{env.name}</b> de {env.site_name} sera arrêté puis supprimé. Une sauvegarde finale est faite juste avant.</>}
        pending={del.isPending} error={del.error} onConfirm={() => del.mutate()} />
    </div>
  );
}

function Deployments({ envId }: { envId: number }) {
  const can = useCan();
  const q = useQuery({ queryKey: ['env', envId, 'deployments'], queryFn: () => get(`/environments/${envId}/deployments`),
    refetchInterval: (query: any) => ((query.state.data ?? []).some((d: any) => d.status === 'queued' || d.status === 'running') ? 3000 : false) });
  const toast = useToast();
  const nav = useNavigate();
  const rollback = useMutation({
    mutationFn: (depId: number) => post(`/deployments/${depId}/rollback`),
    onSuccess: (d: any) => { toast(d.warning); nav(`/environments/${envId}/deployments/${d.id}`); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return <Loading error={q.error} />;
  if (!q.data.length) return <Empty>{t('No deploys.')}</Empty>;
  const lastOk = q.data.find((d: any) => d.status === 'succeeded')?.id;
  return (
    <div className="card overflow-x-auto">
      <table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">#</th><th className="th">{t('Status')}</th><th className="th">{t('Trigger')}</th><th className="th">Source</th><th className="th">Auteur</th><th className="th">{t('Duration')}</th><th className="th">{t('Date')}</th><th className="th" /></tr></thead>
        <tbody>
          {q.data.map((d: any) => (
            <tr key={d.id} className="hover:bg-stone-50">
              <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/environments/${envId}/deployments/${d.id}`}>#{d.number}</Link></td>
              <td className="td"><Status task value={d.status} /></td>
              <td className="td text-stone-600">{TRIGGERS[d.trigger] ?? d.trigger}</td>
              <td className="td font-mono text-xs">{d.commit_sha ? d.commit_sha.slice(0, 7) : d.git_ref ?? '—'}</td>
              <td className="td">{d.author ?? t('system')}</td>
              <td className="td tabular-nums">{duration(d.started_at, d.finished_at)}</td>
              <td className="td text-stone-500">{fmtDate(d.created_at)}</td>
              <td className="td text-right">
                {can('deploy') && d.status === 'succeeded' && d.id !== lastOk && <button className="btn-ghost" disabled={rollback.isPending} onClick={() => { if (confirm(t('Go back to the version of deploy #{number}? The database will not be changed.', { number: d.number }))) rollback.mutate(d.id); }}>{t('Go back to this version')}</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
const TRIGGERS: Record<string, string> = { push: 'Push Git', manual: 'Manuel', api: 'API', schedule: t('Scheduled'), rollback: t('Rollback'), config: 'Configuration', runtime: t('Version change'), security: t('Security fix') };

function DeploymentView({ envId, depId }: { envId: number; depId: number }) {
  const can = useCan();
  const toast = useToast();
  const dep = useQuery({ queryKey: ['deployment', depId], queryFn: () => get(`/deployments/${depId}`) });
  const [lines, setLines] = useState<any[]>([]);
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    setLines([]);
    get(`/deployments/${depId}/logs`).then((l: any[]) => { if (!cancelled) setLines((cur) => mergeLines(l, cur)); });
    return () => { cancelled = true; };
  }, [depId]);
  useLive((e) => {
    if (e.type === 'deployment.log' && e.deploymentId === depId) setLines((cur) => mergeLines(cur, [e.data]));
    if (e.type === 'deployment.updated' && e.deploymentId === depId) queryClient.invalidateQueries({ queryKey: ['deployment', depId] });
  }, [depId]);
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines, follow]);
  const cancel = useMutation({ mutationFn: () => post(`/deployments/${depId}/cancel`), onSuccess: () => toast(t('Deploy cancelled')), onError: (e: any) => toast(e.message, 'error') });
  const explain = useMutation<any>({ mutationFn: () => post(`/deployments/${depId}/explain`) });
  const applySuggestion = useMutation({
    mutationFn: () => api('PATCH', `/environments/${envId}/settings`, { changes: { [explain.data.suggestion.key]: coerce(explain.data.suggestion.value) }, note: t('AI assistant suggestion (confirmed)') }),
    onSuccess: () => { toast(t('Setting applied, redeploy started')); invalidateEnv(envId); }, onError: (e: any) => toast(e.message, 'error'),
  });
  const d = dep.data;
  if (!d) return <Loading />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link to={`/environments/${envId}/deployments`} className="text-sm text-stone-500 hover:underline">{t('← Deploys')}</Link>
          <h2 className="font-semibold">Déploiement #{d.number}</h2><Status task value={d.status} />
          <span className="text-sm text-stone-500">{TRIGGERS[d.trigger]} · {d.author ?? t('system')} · {duration(d.started_at, d.finished_at)}</span>
        </div>
        {can('deploy') && ['queued', 'running'].includes(d.status) && <button className="btn-danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>{t('Cancel')}</button>}
        {can('logs') && d.status === 'failed' && <button className="btn-ghost" onClick={() => explain.mutate()} disabled={explain.isPending}>{explain.isPending ? 'Analyse…' : t('Explain this error')}</button>}
      </div>
      {explain.data && (
        <div className="card border-sky-200 bg-sky-50/50 p-4 text-sm">
          <div className="mb-1 text-xs font-medium text-sky-800">{t('AI assistant: explanation (to check)')}</div>
          <p className="whitespace-pre-line">{explain.data.explanation}</p>
          {explain.data.suggestion && (
            <div className="mt-3 flex items-center gap-3">
              <span>Suggestion : <code>{explain.data.suggestion.key} = {explain.data.suggestion.value}</code></span>
              <button className="btn-primary" disabled={applySuggestion.isPending} onClick={() => { if (confirm(t('Apply {key} = {value} and redeploy?', { key: explain.data.suggestion.key, value: explain.data.suggestion.value }))) applySuggestion.mutate(); }}>{t('Apply (with confirmation)')}</button>
            </div>
          )}
        </div>
      )}
      {explain.error && <ErrorBox error={explain.error} />}
      <ol className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {d.steps.map((s: any) => (
          <li key={s.id} className={`card p-3 ${s.status === 'running' ? 'border-amber-300' : ''}`}>
            <div className="text-xs text-stone-500">Étape {s.position}</div>
            <div className="text-sm font-medium">{s.name}</div>
            <div className="mt-1 flex items-center justify-between"><Status task value={s.status} /><span className="text-xs tabular-nums text-stone-500">{s.started_at ? duration(s.started_at, s.finished_at) : ''}</span></div>
          </li>
        ))}
      </ol>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">{t('Deploy log')}</h3>
        <label className="flex items-center gap-2 text-xs text-stone-600"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Suivre</label>
      </div>
      <div ref={box} className="h-96 overflow-auto rounded-lg bg-code p-4 font-mono text-xs leading-relaxed text-code-ink">
        {lines.length === 0 && <div className="text-stone-500">{t('Waiting for the first lines…')}</div>}
        {lines.map((l) => (
          <div key={l.id} className={l.level === 'error' ? 'text-red-400' : l.level === 'warn' ? 'text-amber-300' : ''}>
            <span className="select-none text-stone-500">{new Date(l.at).toLocaleTimeString('fr-FR')} [{l.step}] </span>{l.line}
          </div>
        ))}
      </div>
      {d.image_tag && <p className="text-xs text-stone-500">Image : <code>{d.image_tag}</code>{d.commit_sha && <> · commit <code>{d.commit_sha.slice(0, 7)}</code> {d.commit_message}</>}</p>}
    </div>
  );
}
function mergeLines(a: any[], b: any[]) {
  const map = new Map<number, any>();
  [...a, ...b].forEach((l) => map.set(l.id, l));
  return [...map.values()].sort((x, y) => x.id - y.id);
}

function Settings({ envId, ownContainer = false }: { envId: number; ownContainer?: boolean }) {
  const can = useCan();
  const q = useQuery({ queryKey: ['env', envId, 'settings'], queryFn: () => get(`/environments/${envId}/settings`) });
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: () => get('/catalog') });
  const revs = useQuery({ queryKey: ['env', envId, 'revisions'], queryFn: () => get(`/environments/${envId}/revisions`) });
  const toast = useToast();
  const [draft, setDraft] = useState<Record<string, any>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const save = useMutation({
    mutationFn: (body: any) => api('PATCH', `/environments/${envId}/settings`, body),
    onSuccess: (r: any) => { toast(t('Revision {revision} saved{value}', { revision: r.revision, value: r.deployment ? ' — application en cours' : '' })); setDraft({}); invalidateEnv(envId); },
  });
  const restore = useMutation({ mutationFn: (n: number) => post(`/environments/${envId}/revisions/${n}/restore`), onSuccess: () => { toast(t('Configuration restored')); invalidateEnv(envId); } });
  const s = q.data;
  const groups = useMemo(() => {
    if (!s) return [];
    return s.groups.map((g: string) => ({ name: g, items: s.settings.filter((x: any) => x.group === g) })).filter((g: any) => g.items.length);
  }, [s]);
  if (!s) return <Loading />;
  const changed = Object.keys(draft).length > 0;
  const value = (st: any) => (st.key in draft ? draft[st.key] : st.value);
  const set = (k: string, v: any) => setDraft((d) => ({ ...d, [k]: v }));
  const pack = catalog.data?.find((p: any) => p.id === s.runtime.pack);
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
      <div className="space-y-4">
        <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="text-sm"><span className="text-stone-500">Version :</span> <b>{s.runtime.branch}</b> · {s.runtime.variant} · {s.runtime.policy === 'track' ? 'correctifs suivis' : t('pinned {pinned_patch}', { pinned_patch: s.runtime.pinned_patch })}</div>
          {can('settings') && <button className="btn-ghost" onClick={() => setRuntimeOpen(true)}>{t('Change version')}</button>}
        </div>
        {ownContainer && <p className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">{t('This site runs your own container (see Build in the overview): the pack settings below are not used by its build.')}</p>}
        {!can('settings') && <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm text-stone-600">Lecture seule : vous n'avez pas le droit de modifier la configuration.</p>}
        {can('settings') && s.presets.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-stone-500">{t('Presets:')}</span>
            {s.presets.map((p: any) => <button key={p.key} className="btn-ghost" onClick={() => save.mutate({ preset: p.key })}>{p.label}</button>)}
          </div>
        )}
        {groups.map((g: any) => {
          const visible = g.items.filter((x: any) => showAdvanced || x.level === 'client');
          if (!visible.length) return null;
          return (
            <section key={g.name} className="card p-4">
              <h3 className="mb-3 text-sm font-semibold">{g.name}</h3>
              <div className="grid gap-4 md:grid-cols-2">
                {visible.map((st: any) => <Field key={st.key} st={st} value={value(st)} readOnly={!can('settings')} onChange={(v) => set(st.key, v)} error={(save.error as any)?.details?.[st.key]} />)}
              </div>
            </section>
          );
        })}
        <label className="flex items-center gap-2 text-sm text-stone-600"><input type="checkbox" checked={showAdvanced} onChange={(e) => setShowAdvanced(e.target.checked)} />{' '}{t('Show advanced settings')}</label>
        {can('settings') && <div className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-stone-200 bg-stone-50/95 py-3 backdrop-blur">
          <div className="text-sm text-stone-600">{changed ? t('{value} unsaved change(s)', { value: Object.keys(draft).length }) : 'Aucune modification'}</div>
          <div className="flex gap-2">
            <button className="btn-ghost" disabled={!changed} onClick={() => setDraft({})}>{t('Cancel')}</button>
            <button className="btn-primary" disabled={!changed || save.isPending} onClick={() => save.mutate({ changes: draft })}>{save.isPending ? 'Enregistrement…' : t('Save and apply')}</button>
          </div>
        </div>}
        {save.error && !(save.error as any).details && <ErrorBox error={save.error} />}
      </div>
      <aside>
        <h3 className="mb-2 text-sm font-semibold">{t('Configuration history')}</h3>
        <ul className="space-y-2">
          {revs.data?.map((r: any, i: number) => (
            <li key={r.id} className="card p-3 text-sm">
              <div className="flex items-center justify-between"><b>Révision {r.number}</b>{can('settings') && i > 0 && <button className="text-xs text-brand-700 hover:underline" onClick={() => { if (confirm(t('Restore revision {number}?', { number: r.number }))) restore.mutate(r.number); }}>Restaurer</button>}</div>
              <div className="text-xs text-stone-500">{fmtDate(r.created_at)} · {r.author ?? t('system')}</div>
              {r.note && <div className="mt-1 text-xs">{r.note}</div>}
            </li>
          ))}
        </ul>
      </aside>
      <RuntimeModal open={runtimeOpen} onClose={() => setRuntimeOpen(false)} envId={envId} current={s.runtime} pack={pack} />
    </div>
  );
}

function Field({ st, value, onChange, error, readOnly }: { st: any; value: any; onChange: (v: any) => void; error?: string; readOnly?: boolean }) {
  const dis = !st.editable || !!readOnly;
  let input;
  if (st.type === 'boolean') input = <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={dis} checked={!!value} onChange={(e) => onChange(e.target.checked)} /> {value ? t('On') : t('Off')}</label>;
  else if (st.type === 'enum') input = <select className="input" disabled={dis} value={value} onChange={(e) => onChange(e.target.value)}>{st.values.map((v: string) => <option key={v}>{v}</option>)}</select>;
  else if (st.type === 'multi' && st.options) input = (
    // A list with labels (tools): one checkbox per entry, its explanation under it.
    <div className="grid gap-1.5 sm:grid-cols-2">
      {st.options.map((o: any) => {
        const on = (value ?? []).includes(o.value);
        return (
          <label key={o.value} className="flex items-start gap-2 rounded-md border border-stone-200 px-2.5 py-2 text-sm">
            <input type="checkbox" className="mt-0.5" disabled={dis} checked={on} onChange={() => onChange(on ? value.filter((x: string) => x !== o.value) : [...(value ?? []), o.value].sort())} />
            <span><span className="font-medium">{o.label}</span>{o.help && <span className="block text-xs text-stone-500">{o.help}</span>}</span>
          </label>
        );
      })}
    </div>
  );
  else if (st.type === 'multi') input = (
    <div className="flex flex-wrap gap-1.5">
      {st.values.map((v: string) => {
        const on = (value ?? []).includes(v);
        return <button type="button" key={v} disabled={dis} onClick={() => onChange(on ? value.filter((x: string) => x !== v) : [...(value ?? []), v].sort())}
          className={`rounded-full border px-2 py-0.5 text-xs ${on ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-stone-200 text-stone-500'}`}>{v}</button>;
      })}
    </div>
  );
  else input = <input className="input" disabled={dis} type={st.type === 'number' ? 'number' : 'text'} value={value ?? ''} onChange={(e) => onChange(st.type === 'number' ? Number(e.target.value) : e.target.value)} />;
  return (
    <div className={st.type === 'multi' ? 'md:col-span-2' : ''}>
      <label className="label flex items-center gap-2">{st.label}
        {st.overridden && <span className="rounded bg-brand-50 px-1 text-[10px] font-normal text-brand-700">{t('modified')}</span>}
        {!st.editable && !readOnly && <span className="rounded bg-stone-100 px-1 text-[10px] font-normal text-stone-500">{st.level === 'admin' ? 'administrateur' : 'technicien'}</span>}
      </label>
      {input}
      {st.help && <p className="mt-1 text-xs text-stone-500">{st.help}</p>}
      {(st.min != null || st.max != null) && st.type !== 'multi' && <p className="mt-0.5 text-[11px] text-stone-400">{st.min != null && `min ${st.min}`} {st.max != null && `· max ${st.max}`}</p>}
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}

function RuntimeModal({ open, onClose, envId, current, pack }: { open: boolean; onClose: () => void; envId: number; current: any; pack: any }) {
  const toast = useToast();
  const [f, setF] = useState({ branch: current.branch, variant: current.variant, policy: current.policy, pinned_patch: current.pinned_patch ?? '' });
  const m = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/runtime`, { ...f, pinned_patch: f.policy === 'pin' ? f.pinned_patch || null : null }),
    onSuccess: (r: any) => { toast(`Sauvegarde puis redéploiement lancés${r.warning ? ` — ${r.warning}` : ''}`); invalidateEnv(envId); onClose(); },
  });
  return (
    <Modal open={open} onClose={onClose} title={t('Change version')}>
      <div className="space-y-3">
        <p className="text-sm text-stone-600">Une sauvegarde complète est faite avant le changement, puis l'environnement est redéployé. En cas d'échec, l'ancienne version reste en ligne.</p>
        <div className="grid grid-cols-2 gap-3">
          <div><label className="label">Version</label>
            <select className="input" value={f.branch} onChange={(e) => setF({ ...f, branch: e.target.value })}>
              {pack?.branches.map((b: any) => <option key={b.branch} value={b.branch}>{b.branch} — {({ managed: t('managed'), legacy: t('legacy'), eol: t('end of life'), candidate: 'candidate' } as any)[b.status]}</option>)}
            </select>
          </div>
          <div><label className="label">Variante</label>
            <select className="input" value={f.variant} onChange={(e) => setF({ ...f, variant: e.target.value })}>
              {pack?.variants.map((v: any) => <option key={v.key} value={v.key}>{v.label}</option>)}
            </select>
          </div>
          <div><label className="label">Correctifs</label>
            <select className="input" value={f.policy} onChange={(e) => setF({ ...f, policy: e.target.value })}>
              <option value="track">Suivre automatiquement</option><option value="pin">{t('Pin a patch')}</option>
            </select>
          </div>
          {f.policy === 'pin' && <div><label className="label">Correctif</label><input className="input" placeholder="ex. 8.5.12" value={f.pinned_patch} onChange={(e) => setF({ ...f, pinned_patch: e.target.value })} /></div>}
        </div>
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-primary" disabled={m.isPending} onClick={() => m.mutate()}>Appliquer</button></div>
      </div>
    </Modal>
  );
}

function Access({ envId }: { envId: number }) {
  const can = useCan();
  const me = useMe();
  const q = useQuery({ queryKey: ['env', envId, 'access'], queryFn: () => get(`/environments/${envId}/access`) });
  useLive((e) => { if (e.type === 'access.session' && e.environmentId === envId) queryClient.invalidateQueries({ queryKey: ['env', envId, 'access'] }); }, [envId]);
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<any>(null);
  const [f, setF] = useState<any>({ kind: 'sftp', label: '', root_path: '/', permission: 'rw', auth: 'generated', key: '', expires: '' });
  const create = useMutation({
    mutationFn: () => post(`/environments/${envId}/access`, {
      kind: f.kind, label: f.label || undefined, root_path: f.root_path, permission: f.permission, auth: f.auth === 'generated' ? 'key' : f.auth,
      generate_key: f.auth === 'generated', public_keys: f.auth !== 'generated' && f.auth !== 'password' && f.key ? [f.key.trim()] : [],
      expires_at: f.expires ? new Date(f.expires).toISOString() : null,
    }),
    onSuccess: (r) => { setCreated(r); setOpen(false); invalidateEnv(envId); },
  });
  const patch = useMutation({ mutationFn: ({ id, body }: any) => api('PATCH', `/access/${id}`, body), onSuccess: () => invalidateEnv(envId), onError: (e: any) => toast(e.message, 'error') });
  const reset = useMutation({ mutationFn: (id: number) => post(`/access/${id}/reset-password`), onSuccess: (r: any) => setCreated({ account: { username: r.username }, password: r.password }) });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/access/${id}`), onSuccess: () => { toast(t('Account deleted')); invalidateEnv(envId); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <p className="text-sm text-stone-600">Chaque compte donne accès à cet environnement uniquement. FTP non chiffré interdit. Le SSH ouvre un conteneur d'outils avec la même version que le site.</p>
        {(can('access.manage') || can('ssh')) && <button className="btn-primary shrink-0" onClick={() => setOpen(true)}>Nouveau compte</button>}
      </div>
      <SftpConnection sftp={q.data.sftp} accounts={q.data.accounts.filter((a: any) => a.status === 'active')} />
      {created && (
        <div className="card space-y-2 p-4">
          <div className="text-sm">Compte <b className="font-mono">{created.account.username}</b> {created.connection && <>— <code className="text-xs">{created.connection.command}</code></>}</div>
          {created.password && <SecretOnce label={t('Password')} value={created.password} />}
          {created.private_key && <PrivateKeyOnce created={created} />}
          <button className="text-xs text-stone-500 underline" onClick={() => setCreated(null)}>Masquer</button>
        </div>
      )}
      <div className="card overflow-x-auto">
        <table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Identifiant</th><th className="th">Type</th><th className="th">Dossier</th><th className="th">Droits</th><th className="th">Expiration</th><th className="th">{t('State')}</th><th className="th" /></tr></thead>
          <tbody>
            {q.data.accounts.map((a: any) => (
              <tr key={a.id}>
                <td className="td"><div className="font-mono text-xs">{a.username}</div><div className="text-xs text-stone-500">{a.label}</div></td>
                <td className="td uppercase">{a.kind}</td>
                <td className="td font-mono text-xs">{a.root_path}</td>
                <td className="td">{({ ro: 'Lecture seule', rw: t('Read and write'), 'rw-nodelete': t('No deletion') } as any)[a.permission]}</td>
                <td className="td text-stone-500">{a.expires_at ? fmtDate(a.expires_at) : 'Jamais'}</td>
                <td className="td">{a.locked_until && new Date(a.locked_until) > new Date() ? <Status value="error" /> : <Status value={a.status === 'active' ? 'active' : 'suspended'} />}</td>
                <td className="td whitespace-nowrap text-right">
                  {a.has_password || !a.public_keys?.length ? <button className="mr-2 text-xs text-brand-700 hover:underline" onClick={() => reset.mutate(a.id)}>{t('New password')}</button>
                    : <span className="mr-2 text-xs text-stone-500" title={t('{length} key(s)', { length: a.public_keys.length })}>{t('SSH key')}</span>}
                  <button className="mr-2 text-xs text-stone-600 hover:underline" onClick={() => patch.mutate({ id: a.id, body: { status: a.status === 'active' ? 'suspended' : 'active' } })}>{a.status === 'active' ? t('Suspend') : t('Reactivate')}</button>
                  {!a.is_primary && <button className="text-xs text-red-700 hover:underline" onClick={() => { if (confirm(`Supprimer ${a.username} ?`)) del.mutate(a.id); }}>{t('Delete')}</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h3 className="mb-2 text-sm font-semibold">{t('Recent connections')}{' '}<span className="font-normal text-stone-500">(en direct)</span></h3>
        {q.data.sessions.length === 0 ? <Empty>Aucune connexion.</Empty> : (
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">Compte</th><th className="th">Protocole</th><th className="th">Adresse</th><th className="th">{t('Result')}</th></tr></thead>
            <tbody>{q.data.sessions.map((s: any) => (
              <tr key={s.id}><td className="td text-stone-500">{fmtDate(s.at)}</td><td className="td font-mono text-xs">{s.username ?? '—'}</td><td className="td uppercase">{s.protocol}</td><td className="td font-mono text-xs">{s.ip ?? '—'}{s.port ? `:${s.port}` : ''}</td><td className="td">{s.success ? <Status value="succeeded" /> : <span className="text-xs text-red-700">{s.reason}</span>}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title={t('New access account')}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">Type</label><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="sftp">SFTP (fichiers)</option>{hasFeature(me, 'ssh') && <option value="ssh">SSH (terminal + fichiers)</option>}</select></div>
            <div><label className="label">{t('Label')}</label><input className="input" placeholder="ex. Agence web" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></div>
            <div><label className="label">Dossier racine</label><input className="input font-mono" value={f.root_path} onChange={(e) => setF({ ...f, root_path: e.target.value })} /></div>
            <div><label className="label">Droits</label><select className="input" value={f.permission} onChange={(e) => setF({ ...f, permission: e.target.value })}><option value="rw">{t('Read and write')}</option><option value="rw-nodelete">{t('No deletion')}</option><option value="ro">Lecture seule</option></select></div>
            <div><label className="label">Authentification</label><select className="input" value={f.auth} onChange={(e) => setF({ ...f, auth: e.target.value })}><option value="generated">{t('Key generated by the panel (recommended)')}</option><option value="key">{t('My own public key')}</option><option value="password">{t('Password')}</option><option value="both">{t('My key and a password')}</option></select></div>
            <div><label className="label">{t('Expires on (optional)')}</label><input className="input" type="datetime-local" value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} /></div>
          </div>
          {f.auth === 'generated' && <p className="text-xs text-stone-500">Le panneau crée une paire de clés ed25519 : vous téléchargez la clé privée une seule fois, elle n'est jamais conservée. Aucun mot de passe.</p>}
          {(f.auth === 'key' || f.auth === 'both') && <div><label className="label">{t('Public key')}</label><textarea className="input font-mono text-xs" rows={3} placeholder="ssh-ed25519 AAAA… utilisateur@poste" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} /></div>}
          <ErrorBox error={create.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button><button className="btn-primary" disabled={create.isPending}>{t('Create')}</button></div>
        </form>
      </Modal>
    </div>
  );
}

/** How to connect: host, port, protocol and login, ready to copy into FileZilla, WinSCP, Cyberduck or a terminal. */
function SftpConnection({ sftp, accounts }: { sftp: { host: string; port: number }; accounts: any[] }) {
  const toast = useToast();
  const [user, setUser] = useState<string>(accounts.find((a) => a.is_primary)?.username ?? accounts[0]?.username ?? '');
  if (!sftp) return null;
  const copy = (v: string) => { void navigator.clipboard?.writeText(v).then(() => toast(t('Copied'))); };
  const Row = ({ k, v, mono = true }: { k: string; v: string; mono?: boolean }) => (
    <div className="flex items-center justify-between gap-3 py-1.5"><dt className="text-stone-500">{k}</dt>
      <dd className="flex min-w-0 items-center gap-2"><span className={`truncate ${mono ? 'font-mono text-xs' : ''}`}>{v}</span><button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => copy(v)}>{t('Copy')}</button></dd></div>
  );
  const cmd = `sftp${sftp.port !== 22 ? ` -P ${sftp.port}` : ''} ${user || '<identifiant>'}@${sftp.host}`;
  return (
    <section className="card p-4">
      <h3 className="mb-1 text-sm font-semibold">{t('SFTP connection details')}</h3>
      <p className="mb-3 text-xs text-stone-500">{t('In FileZilla, WinSCP or Cyberduck choose the SFTP protocol (not FTP), then enter these details.')}</p>
      <div className="grid gap-x-8 md:grid-cols-2">
        <dl className="min-w-0 divide-y divide-stone-100 text-sm">
          <Row k={t('Protocol')} v="SFTP" mono={false} />
          <Row k={t('Host')} v={sftp.host} />
          <Row k="Port" v={String(sftp.port)} />
          {accounts.length > 1 ? (
            <div className="flex items-center justify-between gap-3 py-1.5"><dt className="text-stone-500">{t('Login')}</dt>
              <dd className="flex min-w-0 items-center gap-2"><select aria-label={t('Login')} className="input !w-auto min-w-0 max-w-full !py-1 font-mono text-xs" value={user} onChange={(e) => setUser(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.username}>{a.username}</option>)}</select>
                <button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => copy(user)}>{t('Copy')}</button></dd></div>
          ) : user ? <Row k={t('Login')} v={user} /> : null}
        </dl>
        <div className="min-w-0 space-y-2 text-xs text-stone-600">
          <p><b>{t('Password')} :</b> {t('never kept in the clear. Use “New password” on the account below: it is shown once.')}</p>
          <p><b>{t('SSH key')} :</b> {t('accounts created with a key connect with the private key downloaded at creation.')}</p>
          <div><div className="mb-1 text-stone-500">{t('From a terminal')}</div><div className="flex items-center gap-2"><code className="min-w-0 flex-1 truncate rounded bg-stone-100 px-2 py-1">{cmd}</code><button type="button" className="text-brand-700 hover:underline" onClick={() => copy(cmd)}>{t('Copy')}</button></div></div>
        </div>
      </div>
    </section>
  );
}

function Backups({ envId }: { envId: number }) {
  const can = useCan();
  const me = useMe();
  const q = useQuery({ queryKey: ['env', envId, 'backups'], queryFn: () => get(`/environments/${envId}/backups`) });
  const open = useQuery({ queryKey: ['env', envId, 'restore-open'], queryFn: () => get(`/environments/${envId}/restores/open`) });
  const toast = useToast();
  const refresh = () => { invalidateEnv(envId); queryClient.invalidateQueries({ queryKey: ['env', envId, 'restore-open'] }); };
  const create = useMutation({ mutationFn: () => post(`/environments/${envId}/backups`, {}), onSuccess: () => { toast(t('Backup started')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const [browse, setBrowse] = useState<number | null>(null);
  const [restoring, setRestoring] = useState<any>(null);
  const verify = useMutation({ mutationFn: (id: number) => post(`/backups/${id}/verify`), onSuccess: () => { toast(t('Restore test started: the backup is restored aside, the site is not touched')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const detail = useQuery<any>({ queryKey: ['env', envId, 'detail'], queryFn: () => get(`/environments/${envId}`) });
  const hasDatabase = !!detail.data?.database;
  const decide = useMutation({ mutationFn: ({ id, action }: { id: number; action: 'keep' | 'revert' }) => post(`/restores/${id}/${action}`),
    onSuccess: (_r, v) => { toast(v.action === 'keep' ? t('Restore kept') : t('Going back to the previous state')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  useLive((e) => { if (e.type === 'backup.updated' && e.environmentId === envId) refresh(); }, [envId]);
  if (!q.data) return <Loading error={q.error} />;
  const KIND: Record<string, string> = { manual: 'Manuelle', scheduled: t('Scheduled'), 'pre-change': t('Before change'), evidence: 'Preuve (incident)', platform: 'Globale' };
  const r = open.data;
  return (
    <div className="space-y-4">
      {r && (
        <div role="status" className={`card flex flex-wrap items-center justify-between gap-3 border p-4 text-sm ${r.status === 'revert_failed' ? 'border-red-200 bg-red-50' : 'border-amber-200 bg-amber-50'}`}>
          <div>
            {r.status === 'to_decide' && <><b>{t('Restore to confirm.')}</b> Le site est revenu à la sauvegarde du {fmtDate(r.backup_date)}. Vérifiez-le, puis gardez cet état ou revenez à celui d'avant. Sans décision, il est gardé le {fmtDate(r.decide_before)}.</>}
            {r.status === 'reverting' && <><b>Retour à l'état d'avant en cours…</b></>}
            {r.status === 'revert_failed' && <><b>{t('The rollback failed.')}</b>{' '}{t('The safety backup is still available in the list below.')}</>}
          </div>
          {r.status === 'to_decide' && can('backups.restore') && (
            <div className="flex gap-2">
              <button className="btn-ghost" disabled={decide.isPending} onClick={() => { if (confirm(t('Go back to the state before the restore? The restored state is backed up on the way.'))) decide.mutate({ id: r.id, action: 'revert' }); }}>Revenir à l'état d'avant</button>
              <button className="btn-primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, action: 'keep' })}>Garder</button>
            </div>
          )}
        </div>
      )}
      <BackupSchedule envId={envId} canEdit={can('backups.restore')} staff={isStaff(me)}
        action={can('backups.read') && <button className="btn-primary" disabled={create.isPending} onClick={() => create.mutate()}>Sauvegarder maintenant</button>} />
      {q.data.length === 0 ? <Empty>Aucune sauvegarde.</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">Type</th><th className="th">{t('Status')}</th><th className="th">Taille</th><th className="th" title={t('What this backup really stored: only the changes since the previous ones')}>{t('Added')}</th><th className="th">{t('Restore test')}</th><th className="th">Conservée jusqu'au</th><th className="th">Note</th><th className="th" /></tr></thead>
          <tbody>{q.data.map((b: any) => (
            <tr key={b.id}>
              <td className="td">{fmtDate(b.created_at)}</td><td className="td">{KIND[b.kind] ?? b.kind}</td><td className="td"><Status task value={b.status} /></td>
              <td className="td tabular-nums">{fmtBytes(b.size_bytes)}</td>
              <td className="td tabular-nums text-stone-500">{b.added_bytes != null ? `+${fmtBytes(Number(b.added_bytes))}` : '—'}</td>
              <td className="td text-xs">{b.verify_status === 'ok' ? <span className="text-emerald-700" title={b.verify_detail?.detail}>✓ {fmtDate(b.verified_at)}</span>
                : b.verify_status === 'failed' ? <span className="text-red-700" title={b.verify_detail?.error}>{t('Failed')} · {fmtDate(b.verified_at)}</span>
                : can('backups.restore') && b.status === 'succeeded' ? <button className="text-brand-700 hover:underline" disabled={verify.isPending} onClick={() => verify.mutate(b.id)}>{t('Test')}</button> : '—'}</td><td className="td text-stone-500">{b.retain_until ? new Date(b.retain_until).toLocaleDateString('fr-FR') : '—'}</td>
              <td className="td text-xs text-stone-600">{b.note}</td>
              <td className="td whitespace-nowrap text-right">{b.status === 'succeeded' && <button className="btn-ghost" onClick={() => setBrowse(b.id)}>Parcourir</button>}{can('backups.restore') && b.status === 'succeeded' && <button className="btn-ghost" onClick={() => setRestoring(b)}>Restaurer</button>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <BackupBrowser backupId={browse} canRestore={can('backups.restore')} onClose={() => setBrowse(null)} />
      <RestoreDialog backup={restoring} hasDatabase={hasDatabase} onClose={() => setRestoring(null)} onStarted={() => { toast(t('Restore started: the current state is backed up first')); refresh(); }} />
    </div>
  );
}

const PER_DAY = [1, 2, 4, 6, 12, 24];
const spread = (n: number, first = 2) => [...new Set(Array.from({ length: n }, (_, i) => (first + Math.round((i * 24) / n)) % 24))].sort((a, b) => a - b);

const rotationText = (r: { daily: number; weekly: number; monthly: number }) => [t('{n} d', { n: r.daily }), r.weekly && t('{n} wk', { n: r.weekly }), r.monthly && t('{n} mo', { n: r.monthly })].filter(Boolean).join(' · ');

type BackupMode = 'default' | 'custom' | 'off';

/** When the site is saved, in one line; the settings open in a dialog so that the list of backups stays in sight. */
function BackupSchedule({ envId, canEdit, staff, action }: { envId: number; canEdit: boolean; staff: boolean; action: ReactNode }) {
  const q = useQuery({ queryKey: ['env', envId, 'backup-settings'], queryFn: () => get(`/environments/${envId}/backup-settings`) });
  const [editing, setEditing] = useState(false);
  if (!q.data) return null;
  const v = q.data;
  const on = v.platform_enabled && v.mode !== 'off';
  const kept = v.keep_last ? t('the last {keep_last} kept', { keep_last: v.keep_last }) : v.rotation ? rotationText(v.rotation) : t('kept {retention_days} days', { retention_days: v.retention_days });
  return (
    <section className={`card flex flex-wrap items-center justify-between gap-3 p-4 text-sm ${on ? '' : 'border-amber-300 bg-amber-50'}`} aria-labelledby="env-backup-title">
      <div className="min-w-0">
        <h3 id="env-backup-title" className="font-semibold">{on ? t('Automatic backups are on') : t('Automatic backups are off')}</h3>
        <p className="mt-0.5 text-stone-600">
          {!v.platform_enabled && staff ? <>
            {v.platform_resume_at ? t('The general switch has stopped them for every site until {date}.', { date: fmtDate(v.platform_resume_at) }) : t('The general switch has stopped them for every site.')}{' '}
            <Link to="/backups" className="font-medium underline">{t('See the switch')}</Link></>
            : !v.platform_enabled ? (v.platform_resume_at ? t('Your host has paused them for every site until {date}. Backups by hand still work.', { date: fmtDate(v.platform_resume_at) }) : t('Your host has paused them for every site. Backups by hand still work.'))
            : v.mode === 'off' ? t('This site is only saved by hand. Its latest backup is kept.')
              : `${t('{n} backup(s) a day', { n: v.hours.length })} (${v.hours.map(localHour).join(', ')}) · ${kept}`}
        </p>
        {on && v.storage === 'local' && <p className="mt-0.5 text-xs text-stone-500">{t('Stored on the server disk: no external storage is set up.')}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {canEdit && <button className="btn-ghost" onClick={() => setEditing(true)}>{t('Schedule')}</button>}
        {action}
      </div>
      {editing && <BackupScheduleDialog envId={envId} current={v} staff={staff} onClose={() => setEditing(false)} />}
    </section>
  );
}

function BackupScheduleDialog({ envId, current, staff, onClose }: { envId: number; current: any; staff: boolean; onClose: () => void }) {
  const toast = useToast();
  const targets = useQuery({ queryKey: ['backup-targets'], queryFn: () => get('/backup-targets'), enabled: staff });
  const [v, setV] = useState<any>(current);
  const edit = (patch: any) => setV({ ...v, ...patch });
  const save = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/backup-settings`, { mode: v.mode, ...(v.mode === 'custom' ? { hours: v.hours } : {}), keep_last: v.keep_last, ...(staff ? { target_id: v.target_id ?? null } : {}) }),
    onSuccess: (r: any) => { toast(t('Backup schedule saved')); queryClient.setQueryData(['env', envId, 'backup-settings'], r); queryClient.invalidateQueries({ queryKey: ['env', envId, 'backups'] }); onClose(); },
  });
  const modes: [BackupMode, string, string][] = [
    ['default', t('Platform schedule'), v.platform_hours.map(localHour).join(', ')],
    ['custom', t('My own hours'), t('Up to {n} a day', { n: v.max_per_day })],
    ...(v.may_disable || current.mode === 'off' ? [['off', t('No automatic backup'), t('Backups by hand only')] as [BackupMode, string, string]] : []),
  ];
  return (
    <Modal open onClose={onClose} title={t('Backup schedule')} size="lg">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div role="radiogroup" aria-label={t('Backup schedule')} className="grid gap-2 sm:grid-cols-3">
          {modes.map(([mode, label, hint]) => (
            <label key={mode} className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 ${v.mode === mode ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
              <input type="radio" name={`backup-mode-${envId}`} className="mt-1" checked={v.mode === mode} onChange={() => edit({ mode })} />
              <span><span className="block font-medium">{label}</span><span className="block text-xs text-stone-500">{hint}</span></span>
            </label>
          ))}
        </div>
        {v.mode === 'off' && <p className="text-amber-800">{t('If this site breaks or is hacked, only its older backups will be left. The safety backups before a restore or an update are still made.')}</p>}
        {v.mode === 'custom' && <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-stone-600">{t('Per day:')}</span>
            {PER_DAY.filter((n) => n <= v.max_per_day).map((n) => (
              <button key={n} type="button" aria-pressed={v.hours.length === n} onClick={() => edit({ hours: spread(n, v.hours[0] ?? 2) })}
                className={`rounded-full border px-3 py-1 text-xs ${v.hours.length === n ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{n}</button>
            ))}
          </div>
          <HourGrid hours={v.hours} max={v.max_per_day} onChange={(hours) => edit({ hours })} />
        </>}
        {v.mode !== 'off' && <div className="grid gap-3 sm:grid-cols-2">
          <div><label className="label" htmlFor="keep-mode">Conservation</label>
            <select id="keep-mode" className="input" value={v.keep_last != null ? 'count' : 'days'} onChange={(e) => edit({ keep_last: e.target.value === 'count' ? Math.max(v.hours.length * 7, 7) : null })}>
              <option value="days">{v.rotation ? t('Server disk rotation ({value})', { value: rotationText(v.rotation) }) : `Selon le forfait (${v.retention_days} jours)`}</option><option value="count">{t('A number of backups')}</option>
            </select></div>
          {v.keep_last != null && <div><label className="label" htmlFor="keep-last">{t('Keep the last')}</label><input id="keep-last" type="number" min={1} max={500} className="input" value={v.keep_last} onChange={(e) => edit({ keep_last: Number(e.target.value) || 1 })} /></div>}
          {staff && targets.data && (
            <div><label className="label" htmlFor="bk-target">{t('Destination')}</label>
              <select id="bk-target" className="input" value={v.target_id ?? ''} onChange={(e) => edit({ target_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t('Default destination')}</option>
                {targets.data.targets.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select></div>
          )}
        </div>}
        <ErrorBox error={save.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-primary" disabled={save.isPending}>{t('Save the schedule')}</button></div>
      </form>
    </Modal>
  );
}

function PrivateKeyOnce({ created }: { created: any }) {
  const name = created.key_file_name;
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([created.private_key], { type: 'application/octet-stream' }));
    a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
      <div className="font-medium">{t('Private key: download it now, it will never be shown again')}</div>
      <div className="text-xs text-stone-600">Empreinte : <span className="font-mono">{created.fingerprint}</span></div>
      <button className="btn-primary" onClick={download}>Télécharger la clé privée ({name})</button>
      <pre className="overflow-x-auto rounded bg-surface p-2 text-xs">{`mv ~/Téléchargements/${name} ~/.ssh/${name} && chmod 600 ~/.ssh/${name}\n${created.connection.command}`}</pre>
    </div>
  );
}

const ACTIONS: Record<string, string> = {
  'environment.created': t('Environment created'), 'environment.updated': t('Environment changed'), 'environment.start': t('Started'), 'environment.stop': t('Stopped'), 'environment.restart': t('Restarted'),
  'config.revision': t('Configuration changed'), 'deployment.requested': t('Deploy requested'), 'deployment.succeeded': t('Deploy succeeded'), 'deployment.failed': t('Deploy failed'),
  'deployment.rollback': t('Rollback done'), 'deployment.rollback_requested': t('Rollback requested'), 'deployment.cancelled': t('Deploy cancelled'),
  'backup.requested': t('Backup requested'), 'backup.schedule_updated': t('Backup schedule changed'), 'backup.restored': t('Backup restored'), 'backup.restore_requested': t('Restore requested'),
  'access.created': t('Access account created'), 'access.updated': t('Access account changed'), 'access.deleted': t('Access account deleted'), 'access.password_reset': t('Access password regenerated'),
  'terminal.opened': 'Terminal ouvert', 'terminal.closed': t('Terminal closed'), 'access.login.ssh': 'Connexion SSH', 'access.login.sftp': 'Connexion SFTP', 'database.password_reset': t('Database password regenerated'),
};
function Journal({ envId }: { envId: number }) {
  const [view, setView] = useState<'activity' | 'logs'>('logs');
  return (
    <div className="space-y-4">
      <div className="flex gap-4 border-b border-stone-100 text-sm">
        {([['logs', t('Site logs')], ['activity', t('Panel activity')]] as const).map(([k, l]) => (
          <button key={k} className={`-mb-px border-b-2 pb-2 ${view === k ? 'border-stone-900 font-medium' : 'border-transparent text-stone-500'}`} onClick={() => setView(k)}>{l}</button>
        ))}
      </div>
      {view === 'logs' ? <SiteLogs envId={envId} /> : <Activity envId={envId} />}
    </div>
  );
}

function Activity({ envId }: { envId: number }) {
  const q = useQuery({ queryKey: ['env', envId, 'journal'], queryFn: () => get(`/environments/${envId}/journal`) });
  if (!q.data) return <Loading error={q.error} />;
  if (!q.data.length) return <Empty>{t('No events.')}</Empty>;
  return (
    <ol className="relative space-y-3 border-l border-stone-200 pl-5">
      {q.data.map((e: any) => (
        <li key={e.id} className="text-sm">
          <span className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border-2 border-surface bg-brand-500" />
          <div className="font-medium">{ACTIONS[e.action] ?? e.action}</div>
          <div className="text-xs text-stone-500">{fmtDate(e.at)} · {e.actor ?? t('system')}{e.impersonator && ` (via ${e.impersonator})`}{e.ip && ` · ${e.ip}`}</div>
          {otherDetails(e.details).length > 0 && <div className="mt-0.5 font-mono text-[11px] text-stone-500">{otherDetails(e.details).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ')}</div>}
          <AuditChanges details={e.details} />
        </li>
      ))}
    </ol>
  );
}

function WebhookCard({ envId }: { envId: number }) {
  const q = useQuery({ queryKey: ['env', envId, 'webhook'], queryFn: () => get(`/environments/${envId}/webhook`) });
  const [show, setShow] = useState(false);
  const toast = useToast();
  const rotate = useMutation({ mutationFn: () => post(`/environments/${envId}/webhook/rotate`), onSuccess: () => { toast(t('New secret generated: update the repository')); queryClient.invalidateQueries({ queryKey: ['env', envId, 'webhook'] }); } });
  if (!q.data) return null;
  return (
    <div className="card p-4 md:col-span-2">
      <h3 className="mb-1 text-sm font-semibold">{t('Automatic deploy on every push')}</h3>
      <p className="mb-3 text-xs text-stone-500">{t('Add this webhook to your repository (GitHub, GitLab, Gitea/Forgejo): JSON content type, “push” event. Only the branch')}{' '}<b>{q.data.branch}</b>{' '}{t('triggers a deploy.')}</p>
      <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
        <dt className="text-stone-500">URL</dt><dd><code className="break-all text-xs">{q.data.url}</code></dd>
        <dt className="text-stone-500">Secret</dt><dd className="flex items-center gap-2"><code className="text-xs">{show ? q.data.secret : '••••••••••••'}</code><button className="text-xs text-brand-700 hover:underline" onClick={() => setShow(!show)}>{show ? 'Masquer' : 'Afficher'}</button><button className="text-xs text-stone-600 hover:underline" onClick={() => { if (confirm(t('Generate a new secret? The old one will stop working.'))) rotate.mutate(); }}>Renouveler</button></dd>
      </dl>
    </div>
  );
}

function coerce(v: string): unknown {
  if (v === 'true' || v === 'false') return v === 'true';
  if (/^\d+$/.test(v)) return Number(v);
  return v.replace(/^["']|["']$/g, '');
}

function SyncCard({ env, others }: { env: any; others: any[] }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ from: others[0]?.id as number, files: true, database: true, confirm: '' });
  const isProd = env.name === 'production';
  const src = others.find((o) => o.id === f.from);
  const m = useMutation({
    mutationFn: () => post(`/environments/${env.id}/sync`, { from: f.from, files: f.files, database: f.database, confirm: isProd ? f.confirm : undefined }),
    onSuccess: () => { toast(t('Copy started: safety backup then copy')); setOpen(false); setF({ ...f, confirm: '' }); invalidateEnv(env.id); },
  });
  return (
    <section className="card flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="min-w-0"><h3 className="text-sm font-semibold">{t('Copy another environment here')}</h3>
        <p className="text-sm text-stone-600">{t('For example publish staging, or refresh staging with production data.')}</p></div>
      <button className="btn-ghost" onClick={() => setOpen(true)}>Copier depuis…</button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('Copy to “{name}”', { name: env.name })}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
          <div><label className="label" htmlFor="sync-from">Source</label>
            <select id="sync-from" className="input" value={f.from} onChange={(e) => setF({ ...f, from: Number(e.target.value) })}>
              {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select></div>
          <fieldset className="space-y-1.5"><legend className="label">{t('To copy')}</legend>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.files} onChange={(e) => setF({ ...f, files: e.target.checked })} />Fichiers</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.database} onChange={(e) => setF({ ...f, database: e.target.checked })} />{t('Database')}{' '}<span className="text-xs text-stone-500">{t('(WordPress addresses are adapted automatically)')}</span></label>
          </fieldset>
          <p className={`rounded-lg p-3 text-sm ${isProd ? 'bg-amber-50 text-amber-900' : 'bg-stone-100 text-stone-700'}`}>
            {f.files || f.database ? <>{t('The current content of')}{' '}<b>{env.name}</b> ({[f.files && 'fichiers', f.database && 'base'].filter(Boolean).join(' et ')}) sera remplacé par celui de <b>{src?.name}</b>. </> : null}
            Une sauvegarde est faite juste avant ; si le site ne répond plus ensuite, elle est restaurée automatiquement.
          </p>
          {isProd && <div><label className="label" htmlFor="sync-confirm">{t('To confirm, type')}{' '}<b className="font-mono text-stone-800">production</b></label><input id="sync-confirm" className="input" autoComplete="off" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></div>}
          <ErrorBox error={m.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button>
            <button className="btn-primary" disabled={m.isPending || (!f.files && !f.database) || (isProd && f.confirm !== 'production')}>{t('Start the copy')}</button></div>
        </form>
      </Modal>
    </section>
  );
}

const USAGE_RANGES: [string, string][] = [['24h', t('24 hours')], ['7d', t('7 days')], ['30d', t('30 days')]];

function UsageCard({ env }: { env: any }) {
  const [range, setRange] = useState('24h');
  const q = useQuery({ queryKey: ['env', env.id, 'usage', range], queryFn: () => get(`/environments/${env.id}/usage?range=${range}`), refetchInterval: range === '24h' ? 60_000 : false });
  if (!q.data) return null;
  const { current: c, limits: l, history, containers, traffic } = q.data;
  const fmt1 = (v: number) => v.toLocaleString('fr-FR', { maximumFractionDigits: 1 });
  const fmtMb = (v: number) => (v >= 1024 ? `${fmt1(v / 1024)} Go` : `${fmt1(v)} Mo`);
  const pts = history.map((h: any) => ({ ...h, t: h.at }));
  return (
    <section className="card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Ressources</h3>
        <div className="flex flex-wrap items-center gap-2">
          {env.status !== 'running' && <span className="text-xs text-stone-500">{t('Site stopped: no CPU or memory use.')}</span>}
          <div role="group" aria-label={t('Period')} className="flex gap-1">{USAGE_RANGES.map(([k, label]) => (
            <button key={k} type="button" aria-pressed={range === k} onClick={() => setRange(k)}
              className={`rounded-full border px-3 py-1 text-xs ${range === k ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{label}</button>
          ))}</div>
        </div>
      </div>
      {!c ? <p className="text-sm text-stone-500">{t('First measurements in a few minutes.')}</p> : (
        <>
          <div className="grid gap-4 md:grid-cols-4">
            <Gauge label="Processeur" used={Math.round(c.cpu_pct)} max={l.cpu_pct} />
            <Gauge label={t('Memory (MB)')} used={c.mem_mb} max={l.mem_mb} />
            <Gauge label="Disque (Mo)" used={c.disk_mb} max={l.disk_mb} />
            <div className="text-sm"><div className="mb-1 text-xs text-stone-600">{t('Traffic over the period')}</div>
              <div>{t('in {value}', { value: fmtMb(traffic.rx_mb) })}</div><div>{t('out {value}', { value: fmtMb(traffic.tx_mb) })}</div></div>
          </div>
          {pts.length < 2 ? <p className="mt-3 text-sm text-stone-500">{range === '24h' ? t('First measurements in a few minutes.') : t('Hourly averages appear after the first full hour.')}</p> : (
            <div className="mt-4 grid gap-5 lg:grid-cols-3">
              <LineChart title={t('CPU (% of one core)')} unit="%" format={fmt1} reference={l.cpu_pct} referenceLabel={t('plan limit')} points={pts.map((p: any) => ({ t: p.t, v: p.cpu_pct }))}
                extra={(i) => (pts[i].cpu_max != null ? t('peak {value} %', { value: fmt1(pts[i].cpu_max) }) : null)} />
              <LineChart title={t('Memory used')} unit="Mo" format={(v) => Math.round(v).toLocaleString('fr-FR')} reference={l.mem_mb} referenceLabel={t('plan limit')} points={pts.map((p: any) => ({ t: p.t, v: p.mem_mb }))} />
              <LineChart title={t('Outgoing traffic')} unit="Mo" format={fmt1} points={pts.map((p: any) => ({ t: p.t, v: p.net_tx_mb }))} extra={(i) => t('in {value}', { value: fmtMb(pts[i].net_rx_mb ?? 0) })} />
            </div>
          )}
          {containers.length > 1 && (
            <table className="mt-4 w-full text-sm">
              <caption className="mb-1 text-left text-xs text-stone-600">{t('Per container (last measurement)')}</caption>
              <thead><tr className="text-left text-xs text-stone-500"><th className="font-normal">{t('Container')}</th><th className="font-normal">{t('Role')}</th><th className="text-right font-normal">CPU</th><th className="text-right font-normal">{t('Memory')}</th></tr></thead>
              <tbody>{containers.map((x: any) => (
                <tr key={x.name} className="border-t border-stone-100"><td className="max-w-48 truncate py-1 font-mono text-xs">{x.name}</td><td>{x.role}</td><td className="text-right">{fmt1(x.cpu_pct)} %</td><td className="text-right">{x.mem_mb} Mo</td></tr>
              ))}</tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

function DbImport({ env }: { env: any }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  async function run(file: File) {
    if (file.size > 50 * 1024 * 1024) { toast(t('File over 50 MB: import it over SSH'), 'error'); return; }
    let confirmName: string | undefined;
    if (env.name === 'production') {
      confirmName = prompt(t('Import {name} into the PRODUCTION database? Its current content will be replaced (a backup is made first).\nType “production” to confirm:', { name: file.name })) ?? '';
      if (confirmName !== 'production') return;
    } else if (!confirm(t('Import {name}? The current content of the database will be replaced (a backup is made first).', { name: file.name }))) return;
    setBusy(true);
    try {
      const dataBase64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
      await post(`/environments/${env.id}/database/import`, { dataBase64, filename: file.name, confirm: confirmName });
      toast(t('Database imported. A backup of the previous state is available.'));
      invalidateEnv(env.id);
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  }
  return (
    <>
      <button className="btn-ghost" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Import en cours…' : 'Importer…'}</button>
      <input ref={input} type="file" accept=".sql,.gz,application/sql,application/gzip" hidden aria-label={t('SQL file to import')} onChange={(e) => { const f = e.target.files?.[0]; if (f) run(f); e.target.value = ''; }} />
    </>
  );
}
