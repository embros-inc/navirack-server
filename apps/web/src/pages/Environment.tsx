import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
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
import { HttpCheckCard, SiteLogs, UptimeCard } from './Observability';
import { WordPressTab } from './WordPress';
import { ImportTab } from './Import';
import { ServicesSection } from '../components/Services';
import { BackupBrowser } from '../components/BackupBrowser';
import { duration, Empty, ErrorBox, fmtBytes, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, Tabs, useToast, ConfirmByName, DangerZone } from '../components/ui';
import { hasFeature, isStaff, useMe } from '../me';

const invalidateEnv = (id: number) => queryClient.invalidateQueries({ queryKey: ['env', id] });

export function EnvironmentPage() {
  const id = Number(useParams().id);
  const q = useQuery({ queryKey: ['env', id, 'detail'], queryFn: () => get(`/environments/${id}`) });
  const toast = useToast();
  const action = useMutation({
    mutationFn: (a: string) => post(`/environments/${id}/actions/${a}`),
    onSuccess: (_r, a) => toast({ start: 'Démarrage demandé', stop: 'Arrêt demandé', restart: 'Redémarrage demandé' }[a]!),
    onError: (e: any) => toast(e.message, 'error'),
  });
  const deploy = useMutation({
    mutationFn: () => post(`/environments/${id}/deployments`, {}),
    onSuccess: (d: any) => { toast(`Déploiement #${d.number} lancé`); invalidateEnv(id); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const nav = useNavigate();
  const loc = useLocation();
  const base = `/environments/${id}`;
  const me = useMe();
  const sub = loc.pathname.slice(base.length).replace(/^\//, '').split('/');
  if (!q.data) return <Loading error={q.error} />;
  const e = q.data;
  const can = (perm: string) => !e.can || e.can.includes(perm);
  const ALL_TABS: [string, string, string][] = [['', "Vue d'ensemble", 'view'], ['deployments', 'Déploiements', 'view'], ['settings', 'Configuration', 'view'], ['domains', 'Domaines', 'view'], ...(e.wordpress && hasFeature(me, 'wordpress') ? [['wordpress', 'WordPress', 'view'] as [string, string, string]] : []), ...(hasFeature(me, 'cron') ? [['cron', 'Tâches', 'view'] as [string, string, string]] : []), ...(hasFeature(me, 'site_mail') ? [['mail', 'E-mails', 'view'] as [string, string, string]] : []), ['files', 'Fichiers', 'files'], ['backups', 'Sauvegardes', 'backups.read'], ['security', 'Sécurité', 'view'], ['journal', 'Journal', 'view']];
  const TABS = ALL_TABS.filter(([, , perm]) => can(perm));
  // Grouped tabs: Variables lives under Configuration, SFTP/SSH accounts under Fichiers (their URLs still work).
  const GROUP: Record<string, string> = { variables: 'settings', access: 'files', terminal: 'files', import: 'files' };
  const canImport = can('files') && can('database') && ['php', 'static'].includes(e.runtime_pack);
  const active = GROUP[sub[0]] ?? sub[0];
  const subNav = (items: [string, string, boolean][]) => (
    <div className="mb-4 flex gap-4 border-b border-stone-100 text-sm">
      {items.filter(([, , show]) => show).map(([k, l]) => <Link key={k} to={`${base}/${k}`} className={`-mb-px border-b-2 pb-2 ${sub[0] === k ? 'border-stone-900 font-medium' : 'border-transparent text-stone-500 hover:text-stone-800'}`}>{l}</Link>)}
    </div>
  );
  const tabCls = (k: string) => `shrink-0 whitespace-nowrap border-b-2 px-1 pb-2.5 text-sm ${active === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-stone-500 hover:text-stone-800'}`;
  const depId = sub[0] === 'deployments' && sub[1] ? Number(sub[1]) : null;
  const busy = e.status === 'deploying' || e.status === 'provisioning';
  return (
    <>
      <div className="mb-1 text-xs text-stone-500"><Link to={`/sites/${e.site_id}`} className="hover:underline">{e.site_name}</Link> /</div>
      <PageHeader
        title={<span className="flex items-center gap-3">{e.name} <Status value={e.status} /></span>}
        subtitle={<span className="flex flex-wrap items-center gap-x-2">{e.pack_name} {e.runtime_branch} · {e.runtime_variant} {e.domains.map((d: string) => <a key={d} href={`https://${d}`} target="_blank" rel="noreferrer" className="break-all text-brand-700 hover:underline">{d}</a>)}</span>}
        actions={<>
          {can('control') && (e.status === 'stopped' || e.status === 'sleeping'
            ? <button className="btn-ghost" disabled={action.isPending} onClick={() => action.mutate('start')}>Démarrer</button>
            : <button className="btn-ghost" disabled={action.isPending || busy || !e.orchestrator_ref} onClick={() => action.mutate('stop')}>Arrêter</button>)}
          {can('control') && <button className="btn-ghost" disabled={action.isPending || busy || !e.orchestrator_ref} onClick={() => action.mutate('restart')}>Redémarrer</button>}
          {can('deploy') && <button className="btn-primary" disabled={deploy.isPending} onClick={() => deploy.mutate(undefined, { onSuccess: (d: any) => nav(`${base}/deployments/${d.id}`) })}>Déployer</button>}
        </>}
      />
      <Tabs>
        {TABS.map(([k, label]) => <Link key={k} to={k ? `${base}/${k}` : base} className={tabCls(k)}>{label}</Link>)}
      </Tabs>
      <CanCtx.Provider value={can}>
      {!TABS.some(([k]) => k === active) && <div className="card p-6 text-sm text-stone-600">Vous n'avez pas accès à cette partie. Demandez au propriétaire du compte d'élargir vos droits.</div>}
      {sub[0] === '' && <Overview env={e} />}
      {sub[0] === 'deployments' && (depId ? <DeploymentView envId={id} depId={depId} /> : <Deployments envId={id} />)}
      {(sub[0] === 'settings' || sub[0] === 'variables') && subNav([['settings', 'Réglages du runtime', true], ['variables', 'Variables, bases et mise en veille', can('settings')]])}
      {sub[0] === 'settings' && <Settings envId={id} />}
      {sub[0] === 'domains' && <DomainsTab envId={id} />}
      {sub[0] === 'variables' && <><VariablesTab envId={id} env={e} /><ServicesSection envId={id} canEdit={can('settings')} /></>}
      {sub[0] === 'wordpress' && <WordPressTab envId={id} />}
      {sub[0] === 'cron' && <CronTab envId={id} />}
      {sub[0] === 'mail' && <MailTab envId={id} />}
      {(sub[0] === 'files' || sub[0] === 'access' || sub[0] === 'terminal' || sub[0] === 'import') && can('files') && subNav([['files', 'Gestionnaire de fichiers', true], ['access', 'Comptes SFTP / SSH', true], ['terminal', 'Terminal', can('ssh') && hasFeature(me, 'ssh')], ['import', 'Importer un site', canImport]])}
      {sub[0] === 'import' && canImport && <ImportTab envId={id} envName={e.name} />}
      {sub[0] === 'files' && can('files') && <FileManager envId={id} />}
      {sub[0] === 'access' && can('files') && <Access envId={id} />}
      {sub[0] === 'terminal' && can('ssh') && hasFeature(me, 'ssh') && <Suspense fallback={<Loading />}><TerminalTab envId={id} /></Suspense>}
      {sub[0] === 'backups' && can('backups.read') && <Backups envId={id} />}
      {sub[0] === 'security' && <EnvironmentSecurity envId={id} />}
      {sub[0] === 'journal' && <Journal envId={id} />}
      </CanCtx.Provider>
    </>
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
    onSuccess: () => { toast('Environnement supprimé. Une sauvegarde finale a été conservée.'); queryClient.invalidateQueries({ queryKey: ['site', env.site_id] }); nav(`/sites/${env.site_id}`); },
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
          <dt className="text-stone-500">Statut de la version</dt><dd>{rt && <Status value={rt.status} />}{rt?.isNew && <span className="ml-2 text-xs text-sky-700">nouvelle</span>}</dd>
          <dt className="text-stone-500">Correctifs</dt><dd>{env.version_policy === 'track' ? `Suivi automatique (${rt?.latest_patch ?? 'dernier'})` : `Épinglé sur ${env.pinned_patch}`}</dd>
          <dt className="text-stone-500">Fin de support</dt><dd>{rt?.eol_at ?? '—'}</dd>
          <dt className="text-stone-500">Mode</dt><dd>{env.mode === 'git' ? `Git — ${env.git_repo ?? ''} (${env.git_branch ?? 'main'})` : 'Fichiers'}</dd>
        </dl>
        {rt?.status === 'legacy' && <p className="mt-3 rounded bg-amber-50 p-2 text-xs text-amber-800">Cette version n'est plus proposée aux nouveaux sites. Prévoyez une migration depuis l'onglet Configuration.</p>}
      </div>
      <div className="card p-4">
        <h3 className="mb-3 text-sm font-semibold">Dernier déploiement</h3>
        {env.lastDeployment ? (
          <Link to={`/environments/${env.id}/deployments/${env.lastDeployment.id}`} className="flex items-center justify-between text-sm hover:underline">
            <span>#{env.lastDeployment.number} · {fmtDate(env.lastDeployment.created_at)}</span><Status task value={env.lastDeployment.status} />
          </Link>
        ) : <p className="text-sm text-stone-500">Aucun.</p>}
        <h3 className="mb-2 mt-5 text-sm font-semibold">Opérations récentes</h3>
        <ul className="space-y-1 text-sm">
          {(ops.data ?? []).slice(0, 5).map((o: any) => (
            <li key={o.id} className="flex items-center justify-between"><span>{({ deploy: 'Déploiement', start: 'Démarrage', stop: 'Arrêt', restart: 'Redémarrage', backup: 'Sauvegarde', restore: 'Restauration', scan: 'Analyse de sécurité', 'security-fix': 'Correctif de sécurité', sync: 'Copie d\'environnement', 'wp-update': 'Mise à jour WordPress', 'app-install': 'Installation de WordPress' } as any)[o.kind] ?? o.kind}</span><Status task value={o.status} /></li>
          ))}
        </ul>
      </div>
      {env.database && (
        <div className="card p-4">
          <h3 className="mb-3 text-sm font-semibold">Base de données</h3>
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-stone-500">Moteur</dt><dd>{env.database.engine}</dd>
            <dt className="text-stone-500">Base</dt><dd className="font-mono text-xs">{env.database.name}</dd>
            <dt className="text-stone-500">Utilisateur</dt><dd className="font-mono text-xs">{env.database.username}</dd>
          </dl>
          {can('database') && (
            <div className="mt-3 flex flex-wrap gap-2">
              <a className="btn-ghost" href={`/api/environments/${env.id}/database/export`} download>Exporter (.sql.gz)</a>
              <DbImport env={env} />
              <button className="btn-ghost" onClick={() => reset.mutate()} disabled={reset.isPending}>Régénérer le mot de passe</button>
            </div>
          )}
          {secret && <div className="mt-3"><SecretOnce label="Mot de passe de la base" value={secret.password} /><p className="mt-1 text-xs text-stone-500">Redéployez pour que le site utilise le nouveau mot de passe.</p></div>}
        </div>
      )}
      {env.mode === 'git' && <WebhookCard envId={env.id} />}
      <div className="card p-4">
        <h3 className="mb-3 text-sm font-semibold">Connexion</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 [&_dd]:break-words [&_dd]:min-w-0 gap-y-2 text-sm">
          <dt className="text-stone-500">SFTP</dt><dd className="font-mono text-xs">{env.connection.sftp.host}:{env.connection.sftp.port}</dd>
          <dt className="text-stone-500">SSH</dt><dd className="font-mono text-xs">{env.connection.ssh.host}:{env.connection.ssh.port}</dd>
        </dl>
        <Link to={`/environments/${env.id}/access`} className="mt-3 inline-block text-sm text-brand-700 hover:underline">Gérer les comptes →</Link>
      </div>
      <div className="md:col-span-2"><UptimeCard env={env} /></div>
      <div className="md:col-span-2"><HttpCheckCard env={env} /></div>
      <div className="md:col-span-2"><UsageCard env={env} /></div>
      {can('settings') && (site.data?.environments.length ?? 1) > 1 && <div className="md:col-span-2"><SyncCard env={env} others={site.data.environments.filter((x: any) => x.id !== env.id)} /></div>}
      {canDelete && <div className="md:col-span-2"><DangerZone title="Supprimer cet environnement" text="L'application, ses fichiers et sa base sont supprimés après une sauvegarde finale." action="Supprimer l'environnement" onClick={() => setDeleting(true)} /></div>}
      <ConfirmByName open={deleting} onClose={() => setDeleting(false)} title="Supprimer l'environnement" name={env.name} action="Supprimer définitivement"
        description={<>L'environnement <b>{env.name}</b> de {env.site_name} sera arrêté puis supprimé. Une sauvegarde finale est faite juste avant.</>}
        pending={del.isPending} error={del.error} onConfirm={() => del.mutate()} />
    </div>
  );
}

function Deployments({ envId }: { envId: number }) {
  const can = useCan();
  const q = useQuery({ queryKey: ['env', envId, 'deployments'], queryFn: () => get(`/environments/${envId}/deployments`) });
  const toast = useToast();
  const nav = useNavigate();
  const rollback = useMutation({
    mutationFn: (depId: number) => post(`/deployments/${depId}/rollback`),
    onSuccess: (d: any) => { toast(d.warning); nav(`/environments/${envId}/deployments/${d.id}`); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return <Loading error={q.error} />;
  if (!q.data.length) return <Empty>Aucun déploiement.</Empty>;
  const lastOk = q.data.find((d: any) => d.status === 'succeeded')?.id;
  return (
    <div className="card overflow-x-auto">
      <table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">#</th><th className="th">Statut</th><th className="th">Déclencheur</th><th className="th">Source</th><th className="th">Auteur</th><th className="th">Durée</th><th className="th">Date</th><th className="th" /></tr></thead>
        <tbody>
          {q.data.map((d: any) => (
            <tr key={d.id} className="hover:bg-stone-50">
              <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/environments/${envId}/deployments/${d.id}`}>#{d.number}</Link></td>
              <td className="td"><Status task value={d.status} /></td>
              <td className="td text-stone-600">{TRIGGERS[d.trigger] ?? d.trigger}</td>
              <td className="td font-mono text-xs">{d.commit_sha ? d.commit_sha.slice(0, 7) : d.git_ref ?? '—'}</td>
              <td className="td">{d.author ?? 'système'}</td>
              <td className="td tabular-nums">{duration(d.started_at, d.finished_at)}</td>
              <td className="td text-stone-500">{fmtDate(d.created_at)}</td>
              <td className="td text-right">
                {can('deploy') && d.status === 'succeeded' && d.id !== lastOk && <button className="btn-ghost" disabled={rollback.isPending} onClick={() => { if (confirm(`Revenir à la version du déploiement #${d.number} ? La base de données ne sera pas modifiée.`)) rollback.mutate(d.id); }}>Revenir à cette version</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
const TRIGGERS: Record<string, string> = { push: 'Push Git', manual: 'Manuel', api: 'API', schedule: 'Planifié', rollback: 'Retour arrière', config: 'Configuration', runtime: 'Changement de version', security: 'Correctif de sécurité' };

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
  const cancel = useMutation({ mutationFn: () => post(`/deployments/${depId}/cancel`), onSuccess: () => toast('Déploiement annulé'), onError: (e: any) => toast(e.message, 'error') });
  const explain = useMutation<any>({ mutationFn: () => post(`/deployments/${depId}/explain`) });
  const applySuggestion = useMutation({
    mutationFn: () => api('PATCH', `/environments/${envId}/settings`, { changes: { [explain.data.suggestion.key]: coerce(explain.data.suggestion.value) }, note: 'Suggestion de l\'assistant IA (confirmée)' }),
    onSuccess: () => { toast('Réglage appliqué, redéploiement lancé'); invalidateEnv(envId); }, onError: (e: any) => toast(e.message, 'error'),
  });
  const d = dep.data;
  if (!d) return <Loading />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link to={`/environments/${envId}/deployments`} className="text-sm text-stone-500 hover:underline">← Déploiements</Link>
          <h2 className="font-semibold">Déploiement #{d.number}</h2><Status task value={d.status} />
          <span className="text-sm text-stone-500">{TRIGGERS[d.trigger]} · {d.author ?? 'système'} · {duration(d.started_at, d.finished_at)}</span>
        </div>
        {can('deploy') && ['queued', 'running'].includes(d.status) && <button className="btn-danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>Annuler</button>}
        {can('logs') && d.status === 'failed' && <button className="btn-ghost" onClick={() => explain.mutate()} disabled={explain.isPending}>{explain.isPending ? 'Analyse…' : 'Expliquer cette erreur'}</button>}
      </div>
      {explain.data && (
        <div className="card border-sky-200 bg-sky-50/50 p-4 text-sm">
          <div className="mb-1 text-xs font-medium text-sky-800">Assistant IA — explication (à vérifier)</div>
          <p className="whitespace-pre-line">{explain.data.explanation}</p>
          {explain.data.suggestion && (
            <div className="mt-3 flex items-center gap-3">
              <span>Suggestion : <code>{explain.data.suggestion.key} = {explain.data.suggestion.value}</code></span>
              <button className="btn-primary" disabled={applySuggestion.isPending} onClick={() => { if (confirm(`Appliquer ${explain.data.suggestion.key} = ${explain.data.suggestion.value} et redéployer ?`)) applySuggestion.mutate(); }}>Appliquer (avec confirmation)</button>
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
        <h3 className="text-sm font-semibold">Journal de déploiement</h3>
        <label className="flex items-center gap-2 text-xs text-stone-600"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Suivre</label>
      </div>
      <div ref={box} className="h-96 overflow-auto rounded-lg bg-stone-950 p-4 font-mono text-xs leading-relaxed text-stone-200">
        {lines.length === 0 && <div className="text-stone-500">En attente des premières lignes…</div>}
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

function Settings({ envId }: { envId: number }) {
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
    onSuccess: (r: any) => { toast(`Révision ${r.revision} enregistrée${r.deployment ? ' — application en cours' : ''}`); setDraft({}); invalidateEnv(envId); },
  });
  const restore = useMutation({ mutationFn: (n: number) => post(`/environments/${envId}/revisions/${n}/restore`), onSuccess: () => { toast('Configuration restaurée'); invalidateEnv(envId); } });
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
          <div className="text-sm"><span className="text-stone-500">Version :</span> <b>{s.runtime.branch}</b> · {s.runtime.variant} · {s.runtime.policy === 'track' ? 'correctifs suivis' : `épinglée ${s.runtime.pinned_patch}`}</div>
          {can('settings') && <button className="btn-ghost" onClick={() => setRuntimeOpen(true)}>Changer de version</button>}
        </div>
        {!can('settings') && <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm text-stone-600">Lecture seule : vous n'avez pas le droit de modifier la configuration.</p>}
        {can('settings') && s.presets.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-stone-500">Préréglages :</span>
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
        <label className="flex items-center gap-2 text-sm text-stone-600"><input type="checkbox" checked={showAdvanced} onChange={(e) => setShowAdvanced(e.target.checked)} /> Afficher les paramètres avancés</label>
        {can('settings') && <div className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-stone-200 bg-stone-50/95 py-3 backdrop-blur">
          <div className="text-sm text-stone-600">{changed ? `${Object.keys(draft).length} modification(s) non enregistrée(s)` : 'Aucune modification'}</div>
          <div className="flex gap-2">
            <button className="btn-ghost" disabled={!changed} onClick={() => setDraft({})}>Annuler</button>
            <button className="btn-primary" disabled={!changed || save.isPending} onClick={() => save.mutate({ changes: draft })}>{save.isPending ? 'Enregistrement…' : 'Enregistrer et appliquer'}</button>
          </div>
        </div>}
        {save.error && !(save.error as any).details && <ErrorBox error={save.error} />}
      </div>
      <aside>
        <h3 className="mb-2 text-sm font-semibold">Historique de configuration</h3>
        <ul className="space-y-2">
          {revs.data?.map((r: any, i: number) => (
            <li key={r.id} className="card p-3 text-sm">
              <div className="flex items-center justify-between"><b>Révision {r.number}</b>{can('settings') && i > 0 && <button className="text-xs text-brand-700 hover:underline" onClick={() => { if (confirm(`Restaurer la révision ${r.number} ?`)) restore.mutate(r.number); }}>Restaurer</button>}</div>
              <div className="text-xs text-stone-500">{fmtDate(r.created_at)} · {r.author ?? 'système'}</div>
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
  if (st.type === 'boolean') input = <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={dis} checked={!!value} onChange={(e) => onChange(e.target.checked)} /> {value ? 'Activé' : 'Désactivé'}</label>;
  else if (st.type === 'enum') input = <select className="input" disabled={dis} value={value} onChange={(e) => onChange(e.target.value)}>{st.values.map((v: string) => <option key={v}>{v}</option>)}</select>;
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
        {st.overridden && <span className="rounded bg-brand-50 px-1 text-[10px] font-normal text-brand-700">modifié</span>}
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
    <Modal open={open} onClose={onClose} title="Changer de version">
      <div className="space-y-3">
        <p className="text-sm text-stone-600">Une sauvegarde complète est faite avant le changement, puis l'environnement est redéployé. En cas d'échec, l'ancienne version reste en ligne.</p>
        <div className="grid grid-cols-2 gap-3">
          <div><label className="label">Version</label>
            <select className="input" value={f.branch} onChange={(e) => setF({ ...f, branch: e.target.value })}>
              {pack?.branches.map((b: any) => <option key={b.branch} value={b.branch}>{b.branch} — {({ managed: 'gérée', legacy: 'héritage', eol: 'fin de vie', candidate: 'candidate' } as any)[b.status]}</option>)}
            </select>
          </div>
          <div><label className="label">Variante</label>
            <select className="input" value={f.variant} onChange={(e) => setF({ ...f, variant: e.target.value })}>
              {pack?.variants.map((v: any) => <option key={v.key} value={v.key}>{v.label}</option>)}
            </select>
          </div>
          <div><label className="label">Correctifs</label>
            <select className="input" value={f.policy} onChange={(e) => setF({ ...f, policy: e.target.value })}>
              <option value="track">Suivre automatiquement</option><option value="pin">Épingler un correctif</option>
            </select>
          </div>
          {f.policy === 'pin' && <div><label className="label">Correctif</label><input className="input" placeholder="ex. 8.5.12" value={f.pinned_patch} onChange={(e) => setF({ ...f, pinned_patch: e.target.value })} /></div>}
        </div>
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={onClose}>Annuler</button><button className="btn-primary" disabled={m.isPending} onClick={() => m.mutate()}>Appliquer</button></div>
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
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/access/${id}`), onSuccess: () => { toast('Compte supprimé'); invalidateEnv(envId); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <p className="text-sm text-stone-600">Chaque compte donne accès à cet environnement uniquement. FTP non chiffré interdit. Le SSH ouvre un conteneur d'outils avec la même version que le site.</p>
        {(can('access.manage') || can('ssh')) && <button className="btn-primary shrink-0" onClick={() => setOpen(true)}>Nouveau compte</button>}
      </div>
      {created && (
        <div className="card space-y-2 p-4">
          <div className="text-sm">Compte <b className="font-mono">{created.account.username}</b> {created.connection && <>— <code className="text-xs">{created.connection.command}</code></>}</div>
          {created.password && <SecretOnce label="Mot de passe" value={created.password} />}
          {created.private_key && <PrivateKeyOnce created={created} />}
          <button className="text-xs text-stone-500 underline" onClick={() => setCreated(null)}>Masquer</button>
        </div>
      )}
      <div className="card overflow-x-auto">
        <table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Identifiant</th><th className="th">Type</th><th className="th">Dossier</th><th className="th">Droits</th><th className="th">Expiration</th><th className="th">État</th><th className="th" /></tr></thead>
          <tbody>
            {q.data.accounts.map((a: any) => (
              <tr key={a.id}>
                <td className="td"><div className="font-mono text-xs">{a.username}</div><div className="text-xs text-stone-500">{a.label}</div></td>
                <td className="td uppercase">{a.kind}</td>
                <td className="td font-mono text-xs">{a.root_path}</td>
                <td className="td">{({ ro: 'Lecture seule', rw: 'Lecture et écriture', 'rw-nodelete': 'Sans suppression' } as any)[a.permission]}</td>
                <td className="td text-stone-500">{a.expires_at ? fmtDate(a.expires_at) : 'Jamais'}</td>
                <td className="td">{a.locked_until && new Date(a.locked_until) > new Date() ? <Status value="error" /> : <Status value={a.status === 'active' ? 'active' : 'suspended'} />}</td>
                <td className="td whitespace-nowrap text-right">
                  {a.has_password || !a.public_keys?.length ? <button className="mr-2 text-xs text-brand-700 hover:underline" onClick={() => reset.mutate(a.id)}>Nouveau mot de passe</button>
                    : <span className="mr-2 text-xs text-stone-500" title={`${a.public_keys.length} clé(s)`}>clé SSH</span>}
                  <button className="mr-2 text-xs text-stone-600 hover:underline" onClick={() => patch.mutate({ id: a.id, body: { status: a.status === 'active' ? 'suspended' : 'active' } })}>{a.status === 'active' ? 'Suspendre' : 'Réactiver'}</button>
                  {!a.is_primary && <button className="text-xs text-red-700 hover:underline" onClick={() => { if (confirm(`Supprimer ${a.username} ?`)) del.mutate(a.id); }}>Supprimer</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <h3 className="mb-2 text-sm font-semibold">Connexions récentes <span className="font-normal text-stone-500">(en direct)</span></h3>
        {q.data.sessions.length === 0 ? <Empty>Aucune connexion.</Empty> : (
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Date</th><th className="th">Compte</th><th className="th">Protocole</th><th className="th">Adresse</th><th className="th">Résultat</th></tr></thead>
            <tbody>{q.data.sessions.map((s: any) => (
              <tr key={s.id}><td className="td text-stone-500">{fmtDate(s.at)}</td><td className="td font-mono text-xs">{s.username ?? '—'}</td><td className="td uppercase">{s.protocol}</td><td className="td font-mono text-xs">{s.ip ?? '—'}{s.port ? `:${s.port}` : ''}</td><td className="td">{s.success ? <Status value="succeeded" /> : <span className="text-xs text-red-700">{s.reason}</span>}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="Nouveau compte d'accès">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">Type</label><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="sftp">SFTP (fichiers)</option>{hasFeature(me, 'ssh') && <option value="ssh">SSH (terminal + fichiers)</option>}</select></div>
            <div><label className="label">Libellé</label><input className="input" placeholder="ex. Agence web" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></div>
            <div><label className="label">Dossier racine</label><input className="input font-mono" value={f.root_path} onChange={(e) => setF({ ...f, root_path: e.target.value })} /></div>
            <div><label className="label">Droits</label><select className="input" value={f.permission} onChange={(e) => setF({ ...f, permission: e.target.value })}><option value="rw">Lecture et écriture</option><option value="rw-nodelete">Sans suppression</option><option value="ro">Lecture seule</option></select></div>
            <div><label className="label">Authentification</label><select className="input" value={f.auth} onChange={(e) => setF({ ...f, auth: e.target.value })}><option value="generated">Clé générée par le panneau (recommandé)</option><option value="key">Ma propre clé publique</option><option value="password">Mot de passe</option><option value="both">Ma clé et un mot de passe</option></select></div>
            <div><label className="label">Expire le (facultatif)</label><input className="input" type="datetime-local" value={f.expires} onChange={(e) => setF({ ...f, expires: e.target.value })} /></div>
          </div>
          {f.auth === 'generated' && <p className="text-xs text-stone-500">Le panneau crée une paire de clés ed25519 : vous téléchargez la clé privée une seule fois, elle n'est jamais conservée. Aucun mot de passe.</p>}
          {(f.auth === 'key' || f.auth === 'both') && <div><label className="label">Clé publique</label><textarea className="input font-mono text-xs" rows={3} placeholder="ssh-ed25519 AAAA… utilisateur@poste" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} /></div>}
          <ErrorBox error={create.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Annuler</button><button className="btn-primary" disabled={create.isPending}>Créer</button></div>
        </form>
      </Modal>
    </div>
  );
}

function Backups({ envId }: { envId: number }) {
  const can = useCan();
  const me = useMe();
  const q = useQuery({ queryKey: ['env', envId, 'backups'], queryFn: () => get(`/environments/${envId}/backups`) });
  const open = useQuery({ queryKey: ['env', envId, 'restore-open'], queryFn: () => get(`/environments/${envId}/restores/open`) });
  const toast = useToast();
  const refresh = () => { invalidateEnv(envId); queryClient.invalidateQueries({ queryKey: ['env', envId, 'restore-open'] }); };
  const create = useMutation({ mutationFn: () => post(`/environments/${envId}/backups`, {}), onSuccess: () => { toast('Sauvegarde lancée'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const [browse, setBrowse] = useState<number | null>(null);
  const restore = useMutation({ mutationFn: (id: number) => post(`/backups/${id}/restore`), onSuccess: () => { toast('Restauration lancée : l\'état actuel est sauvegardé avant'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const decide = useMutation({ mutationFn: ({ id, action }: { id: number; action: 'keep' | 'revert' }) => post(`/restores/${id}/${action}`),
    onSuccess: (_r, v) => { toast(v.action === 'keep' ? 'Restauration conservée' : 'Retour à l\'état d\'avant lancé'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  useLive((e) => { if (e.type === 'backup.updated' && e.environmentId === envId) refresh(); }, [envId]);
  if (!q.data) return <Loading error={q.error} />;
  const KIND: Record<string, string> = { manual: 'Manuelle', scheduled: 'Programmée', 'pre-change': 'Avant changement', evidence: 'Preuve (incident)', platform: 'Globale' };
  const r = open.data;
  return (
    <div className="space-y-4">
      {r && (
        <div role="status" className={`card flex flex-wrap items-center justify-between gap-3 border p-4 text-sm ${r.status === 'revert_failed' ? 'border-red-200 bg-red-50' : 'border-amber-200 bg-amber-50'}`}>
          <div>
            {r.status === 'to_decide' && <><b>Restauration à confirmer.</b> Le site est revenu à la sauvegarde du {fmtDate(r.backup_date)}. Vérifiez-le, puis gardez cet état ou revenez à celui d'avant. Sans décision, il est gardé le {fmtDate(r.decide_before)}.</>}
            {r.status === 'reverting' && <><b>Retour à l'état d'avant en cours…</b></>}
            {r.status === 'revert_failed' && <><b>Le retour en arrière a échoué.</b> La sauvegarde de sécurité reste disponible dans la liste ci-dessous.</>}
          </div>
          {r.status === 'to_decide' && can('backups.restore') && (
            <div className="flex gap-2">
              <button className="btn-ghost" disabled={decide.isPending} onClick={() => { if (confirm('Revenir à l\'état d\'avant la restauration ? L\'état restauré est sauvegardé au passage.')) decide.mutate({ id: r.id, action: 'revert' }); }}>Revenir à l'état d'avant</button>
              <button className="btn-primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, action: 'keep' })}>Garder</button>
            </div>
          )}
        </div>
      )}
      <BackupSchedule envId={envId} canEdit={can('backups.restore')} staff={isStaff(me)} />
      <div className="flex justify-end">{can('backups.read') && <button className="btn-primary" disabled={create.isPending} onClick={() => create.mutate()}>Sauvegarder maintenant</button>}</div>
      {q.data.length === 0 ? <Empty>Aucune sauvegarde.</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Date</th><th className="th">Type</th><th className="th">Statut</th><th className="th">Taille</th><th className="th">Conservée jusqu'au</th><th className="th">Note</th><th className="th" /></tr></thead>
          <tbody>{q.data.map((b: any) => (
            <tr key={b.id}>
              <td className="td">{fmtDate(b.created_at)}</td><td className="td">{KIND[b.kind] ?? b.kind}</td><td className="td"><Status task value={b.status} /></td>
              <td className="td tabular-nums">{fmtBytes(b.size_bytes)}</td><td className="td text-stone-500">{b.retain_until ? new Date(b.retain_until).toLocaleDateString('fr-FR') : '—'}</td>
              <td className="td text-xs text-stone-600">{b.note}</td>
              <td className="td whitespace-nowrap text-right">{b.status === 'succeeded' && <button className="btn-ghost" onClick={() => setBrowse(b.id)}>Parcourir</button>}{can('backups.restore') && b.status === 'succeeded' && <button className="btn-ghost" disabled={restore.isPending} onClick={() => { if (confirm('Restaurer cette sauvegarde ? L\'état actuel est sauvegardé avant, et vous pourrez y revenir pendant 7 jours.')) restore.mutate(b.id); }}>Restaurer</button>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <BackupBrowser backupId={browse} canRestore={can('backups.restore')} onClose={() => setBrowse(null)} />
    </div>
  );
}

const PER_DAY = [1, 2, 4, 6, 12, 24];
const spread = (n: number, first = 2) => [...new Set(Array.from({ length: n }, (_, i) => (first + Math.round((i * 24) / n)) % 24))].sort((a, b) => a - b);

function BackupSchedule({ envId, canEdit, staff }: { envId: number; canEdit: boolean; staff: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'backup-settings'], queryFn: () => get(`/environments/${envId}/backup-settings`) });
  const targets = useQuery({ queryKey: ['backup-targets'], queryFn: () => get('/backup-targets'), enabled: staff });
  const [f, setF] = useState<any>(null);
  const save = useMutation({ mutationFn: () => api('PUT', `/environments/${envId}/backup-settings`, { hours: f.hours, keep_last: f.keep_last, ...(staff ? { target_id: f.target_id ?? null } : {}) }),
    onSuccess: (r: any) => { toast('Planning des sauvegardes enregistré'); setF(null); queryClient.setQueryData(['env', envId, 'backup-settings'], r); } });
  if (!q.data) return null;
  const v = f ?? q.data;
  const edit = (patch: any) => setF({ ...v, ...patch });
  const toggle = (h: number) => { const hs = v.hours.includes(h) ? v.hours.filter((x: number) => x !== h) : [...v.hours, h].sort((a: number, b: number) => a - b); if (hs.length && hs.length <= v.max_per_day) edit({ hours: hs }); };
  const local = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return (
    <section className="card space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">Planning</h3>
        <span className="text-xs text-stone-500">{v.hours.length} sauvegarde(s) par jour · {v.keep_last ? `les ${v.keep_last} dernières gardées` : `gardées ${v.retention_days} jours`}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-stone-600">Par jour :</span>
        {PER_DAY.filter((n) => n <= v.max_per_day).map((n) => (
          <button key={n} type="button" disabled={!canEdit} onClick={() => edit({ hours: spread(n, v.hours[0] ?? 2) })}
            className={`rounded-full border px-3 py-1 text-xs ${v.hours.length === n ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{n}</button>
        ))}
        {v.max_per_day < 24 && <span className="text-xs text-stone-400">(forfait : {v.max_per_day} au plus)</span>}
      </div>
      <div>
        <div className="mb-1 text-xs text-stone-500">Heures (votre heure locale) — cliquez pour ajouter ou retirer</div>
        <div className="grid grid-cols-8 gap-1 sm:grid-cols-12">{Array.from({ length: 24 }, (_, h) => (
          <button key={h} type="button" disabled={!canEdit} aria-pressed={v.hours.includes(h)} onClick={() => toggle(h)}
            className={`rounded px-1 py-1 text-xs tabular-nums ${v.hours.includes(h) ? 'bg-brand-600 text-white' : 'bg-stone-100 text-stone-500 hover:bg-stone-200'}`}>{local(h)}</button>
        ))}</div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div><label className="label" htmlFor="keep-mode">Conservation</label>
          <select id="keep-mode" className="input" disabled={!canEdit} value={v.keep_last ? 'count' : 'days'} onChange={(e) => edit({ keep_last: e.target.value === 'count' ? Math.max(v.hours.length * 7, 7) : null })}>
            <option value="days">Selon le forfait ({v.retention_days} jours)</option><option value="count">Un nombre de sauvegardes</option>
          </select></div>
        {v.keep_last != null && <div><label className="label" htmlFor="keep-last">Garder les dernières</label><input id="keep-last" type="number" min={1} max={500} className="input" disabled={!canEdit} value={v.keep_last} onChange={(e) => edit({ keep_last: Number(e.target.value) || 1 })} /></div>}
        {staff && targets.data && (
          <div><label className="label" htmlFor="bk-target">Destination</label>
            <select id="bk-target" className="input" value={v.target_id ?? ''} onChange={(e) => edit({ target_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Destination par défaut</option>
              {targets.data.targets.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select></div>
        )}
      </div>
      <ErrorBox error={save.error} />
      {f && canEdit && <div className="flex gap-2"><button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>Enregistrer le planning</button><button className="btn-ghost" onClick={() => setF(null)}>Annuler</button></div>}
    </section>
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
      <div className="font-medium">Clé privée — téléchargez-la maintenant, elle ne sera plus jamais affichée</div>
      <div className="text-xs text-stone-600">Empreinte : <span className="font-mono">{created.fingerprint}</span></div>
      <button className="btn-primary" onClick={download}>Télécharger la clé privée ({name})</button>
      <pre className="overflow-x-auto rounded bg-white p-2 text-xs">{`mv ~/Téléchargements/${name} ~/.ssh/${name} && chmod 600 ~/.ssh/${name}\n${created.connection.command}`}</pre>
    </div>
  );
}

const ACTIONS: Record<string, string> = {
  'environment.created': 'Environnement créé', 'environment.updated': 'Environnement modifié', 'environment.start': 'Démarré', 'environment.stop': 'Arrêté', 'environment.restart': 'Redémarré',
  'config.revision': 'Configuration modifiée', 'deployment.requested': 'Déploiement demandé', 'deployment.succeeded': 'Déploiement réussi', 'deployment.failed': 'Déploiement échoué',
  'deployment.rollback': 'Retour arrière effectué', 'deployment.rollback_requested': 'Retour arrière demandé', 'deployment.cancelled': 'Déploiement annulé',
  'backup.requested': 'Sauvegarde demandée', 'backup.restored': 'Sauvegarde restaurée', 'backup.restore_requested': 'Restauration demandée',
  'access.created': 'Compte d\'accès créé', 'access.updated': 'Compte d\'accès modifié', 'access.deleted': 'Compte d\'accès supprimé', 'access.password_reset': 'Mot de passe d\'accès régénéré',
  'terminal.opened': 'Terminal ouvert', 'terminal.closed': 'Terminal fermé', 'access.login.ssh': 'Connexion SSH', 'access.login.sftp': 'Connexion SFTP', 'database.password_reset': 'Mot de passe de la base régénéré',
};
function Journal({ envId }: { envId: number }) {
  const [view, setView] = useState<'activity' | 'logs'>('logs');
  return (
    <div className="space-y-4">
      <div className="flex gap-4 border-b border-stone-100 text-sm">
        {([['logs', 'Logs du site'], ['activity', 'Activité du panneau']] as const).map(([k, l]) => (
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
  if (!q.data.length) return <Empty>Aucun événement.</Empty>;
  return (
    <ol className="relative space-y-3 border-l border-stone-200 pl-5">
      {q.data.map((e: any) => (
        <li key={e.id} className="text-sm">
          <span className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border-2 border-white bg-brand-500" />
          <div className="font-medium">{ACTIONS[e.action] ?? e.action}</div>
          <div className="text-xs text-stone-500">{fmtDate(e.at)} · {e.actor ?? 'système'}{e.impersonator && ` (via ${e.impersonator})`}{e.ip && ` · ${e.ip}`}</div>
          {Object.keys(e.details ?? {}).length > 0 && <div className="mt-0.5 font-mono text-[11px] text-stone-500">{Object.entries(e.details).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ')}</div>}
        </li>
      ))}
    </ol>
  );
}

function WebhookCard({ envId }: { envId: number }) {
  const q = useQuery({ queryKey: ['env', envId, 'webhook'], queryFn: () => get(`/environments/${envId}/webhook`) });
  const [show, setShow] = useState(false);
  const toast = useToast();
  const rotate = useMutation({ mutationFn: () => post(`/environments/${envId}/webhook/rotate`), onSuccess: () => { toast('Nouveau secret généré : mettez à jour le dépôt'); queryClient.invalidateQueries({ queryKey: ['env', envId, 'webhook'] }); } });
  if (!q.data) return null;
  return (
    <div className="card p-4 md:col-span-2">
      <h3 className="mb-1 text-sm font-semibold">Déploiement automatique à chaque push</h3>
      <p className="mb-3 text-xs text-stone-500">Ajoutez ce webhook dans votre dépôt (GitHub, GitLab, Gitea/Forgejo) — type de contenu JSON, événement « push ». Seule la branche <b>{q.data.branch}</b> déclenche un déploiement.</p>
      <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
        <dt className="text-stone-500">URL</dt><dd><code className="break-all text-xs">{q.data.url}</code></dd>
        <dt className="text-stone-500">Secret</dt><dd className="flex items-center gap-2"><code className="text-xs">{show ? q.data.secret : '••••••••••••'}</code><button className="text-xs text-brand-700 hover:underline" onClick={() => setShow(!show)}>{show ? 'Masquer' : 'Afficher'}</button><button className="text-xs text-stone-600 hover:underline" onClick={() => { if (confirm('Générer un nouveau secret ? L\'ancien cessera de fonctionner.')) rotate.mutate(); }}>Renouveler</button></dd>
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
    onSuccess: () => { toast('Copie lancée : sauvegarde de sécurité puis copie'); setOpen(false); setF({ ...f, confirm: '' }); invalidateEnv(env.id); },
  });
  return (
    <section className="card flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="min-w-0"><h3 className="text-sm font-semibold">Copier un autre environnement ici</h3>
        <p className="text-sm text-stone-600">Par exemple publier la préproduction, ou rafraîchir une préproduction avec les données de production.</p></div>
      <button className="btn-ghost" onClick={() => setOpen(true)}>Copier depuis…</button>
      <Modal open={open} onClose={() => setOpen(false)} title={`Copier vers « ${env.name} »`}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
          <div><label className="label" htmlFor="sync-from">Source</label>
            <select id="sync-from" className="input" value={f.from} onChange={(e) => setF({ ...f, from: Number(e.target.value) })}>
              {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select></div>
          <fieldset className="space-y-1.5"><legend className="label">À copier</legend>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.files} onChange={(e) => setF({ ...f, files: e.target.checked })} />Fichiers</label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.database} onChange={(e) => setF({ ...f, database: e.target.checked })} />Base de données <span className="text-xs text-stone-500">(les adresses WordPress sont adaptées automatiquement)</span></label>
          </fieldset>
          <p className={`rounded-lg p-3 text-sm ${isProd ? 'bg-amber-50 text-amber-900' : 'bg-stone-100 text-stone-700'}`}>
            {f.files || f.database ? <>Le contenu actuel de <b>{env.name}</b> ({[f.files && 'fichiers', f.database && 'base'].filter(Boolean).join(' et ')}) sera remplacé par celui de <b>{src?.name}</b>. </> : null}
            Une sauvegarde est faite juste avant ; si le site ne répond plus ensuite, elle est restaurée automatiquement.
          </p>
          {isProd && <div><label className="label" htmlFor="sync-confirm">Pour confirmer, saisissez <b className="font-mono text-stone-800">production</b></label><input id="sync-confirm" className="input" autoComplete="off" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></div>}
          <ErrorBox error={m.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Annuler</button>
            <button className="btn-primary" disabled={m.isPending || (!f.files && !f.database) || (isProd && f.confirm !== 'production')}>Lancer la copie</button></div>
        </form>
      </Modal>
    </section>
  );
}

function Sparkline({ values, max }: { values: number[]; max: number }) {
  if (values.length < 2) return <div className="h-12 text-xs text-stone-400">Historique disponible après quelques minutes.</div>;
  const w = 300, h = 48, m = Math.max(max, ...values, 1);
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - (v / m) * (h - 4) - 2}`).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-12 w-full" preserveAspectRatio="none" role="img" aria-label="Processeur sur 24 heures">
      <polyline points={`0,${h} ${pts} ${w},${h}`} className="fill-brand-50" />
      <polyline points={pts} fill="none" className="stroke-brand-500" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function UsageCard({ env }: { env: any }) {
  const q = useQuery({ queryKey: ['env', env.id, 'usage'], queryFn: () => get(`/environments/${env.id}/usage`), refetchInterval: 60_000 });
  if (!q.data) return null;
  const { current: c, limits: l, history } = q.data;
  return (
    <section className="card p-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">Ressources</h3>
        {env.status !== 'running' && <span className="text-xs text-stone-500">Site arrêté : aucune consommation de processeur ni de mémoire.</span>}
      </div>
      {!c ? <p className="text-sm text-stone-500">Premières mesures dans quelques minutes.</p> : (
        <div className="grid gap-4 md:grid-cols-[1fr_1fr_1fr_1.4fr]">
          <Gauge label="Processeur" used={Math.round(c.cpu_pct)} max={l.cpu_pct} />
          <Gauge label="Mémoire (Mo)" used={c.mem_mb} max={l.mem_mb} />
          <Gauge label="Disque (Mo)" used={c.disk_mb} max={l.disk_mb} />
          <div><div className="mb-1 text-xs text-stone-600">Processeur, 24 h</div><Sparkline values={history.map((x: any) => x.cpu_pct)} max={l.cpu_pct} /></div>
        </div>
      )}
    </section>
  );
}

function DbImport({ env }: { env: any }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  async function run(file: File) {
    if (file.size > 50 * 1024 * 1024) { toast('Fichier de plus de 50 Mo : importez-le par SSH', 'error'); return; }
    let confirmName: string | undefined;
    if (env.name === 'production') {
      confirmName = prompt(`Importer ${file.name} dans la base de PRODUCTION ? Son contenu actuel sera remplacé (une sauvegarde est faite avant).\nSaisissez « production » pour confirmer :`) ?? '';
      if (confirmName !== 'production') return;
    } else if (!confirm(`Importer ${file.name} ? Le contenu actuel de la base sera remplacé (une sauvegarde est faite avant).`)) return;
    setBusy(true);
    try {
      const dataBase64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
      await post(`/environments/${env.id}/database/import`, { dataBase64, filename: file.name, confirm: confirmName });
      toast('Base importée. Une sauvegarde de l\'état précédent est disponible.');
      invalidateEnv(env.id);
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  }
  return (
    <>
      <button className="btn-ghost" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Import en cours…' : 'Importer…'}</button>
      <input ref={input} type="file" accept=".sql,.gz,application/sql,application/gzip" hidden aria-label="Fichier SQL à importer" onChange={(e) => { const f = e.target.files?.[0]; if (f) run(f); e.target.value = ''; }} />
    </>
  );
}
