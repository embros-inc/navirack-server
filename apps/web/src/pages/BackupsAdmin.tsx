import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Navigate, useParams } from 'react-router';
import { Archive, CheckCircle2, CircleAlert, FlaskConical, HardDriveDownload, Layers, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { api, get, post, queryClient, useLive, erases } from '../api';
import { DeleteBackupsDialog } from '../components/DeleteBackupsDialog';
import { SectionTabs } from '../components/SectionTabs';
import { ErrorBox, fmtBytes, fmtDate, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';
import { t } from '../i18n';
import { useMe } from '../me';
import { StoredBackups } from './StoredBackups';
import { BackupOverview, BackupsOffNotice, SitesBackupSchedule } from './BackupPolicy';

const download = (text: string, name: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

const TABS = [
  { key: 'overview', label: t('Overview'), to: '/backups', icon: ShieldCheck },
  { key: 'settings', label: t('Settings'), to: '/backups/settings', icon: SlidersHorizontal },
  { key: 'destinations', label: t('Destinations'), to: '/backups/destinations', icon: HardDriveDownload },
  { key: 'tests', label: t('Restore tests'), to: '/backups/tests', icon: FlaskConical },
  { key: 'platform', label: t('Platform backups'), to: '/backups/platform', icon: Layers },
];
/** Platform owner only: they alone may delete backups. */
const STORED_TAB = { key: 'stored', label: t('Stored backups'), to: '/backups/stored', icon: Archive };
const refresh = () => ['backup-targets', 'stored-backups', 'platform-backups', 'platform-restores', 'backup-policy'].forEach((k) => queryClient.invalidateQueries({ queryKey: [k] }));
const useTargets = () => useQuery<any>({ queryKey: ['backup-targets'], queryFn: () => get('/backup-targets') });

/** One subject per tab: state and general switch, hours and retention, storages, restore tests, whole-platform backups. */
export function BackupsAdminPage() {
  const { tab } = useParams();
  const owner = useMe().role === 'superadmin';
  const tabs = owner ? [...TABS, STORED_TAB] : TABS;
  useLive((e) => { if (e.type === 'backup.updated') refresh(); }, []);
  const active = tab ?? 'overview';
  if (!tabs.some((x) => x.key === active) || tab === 'overview') return <Navigate to="/backups" replace />;
  return (
    <>
      <PageHeader title={t('Backups')} subtitle={t('Everything that is saved on the platform. The backups of one site are in its own Backups tab.')} />
      <SectionTabs tabs={tabs} active={active} />
      <PendingRestores />
      {active !== 'overview' && <BackupsOffNotice />}
      {active === 'overview' && <BackupOverview />}
      {active === 'settings' && <><SitesBackupSchedule /><LocalRotation /><PanelBackupSchedule /></>}
      {active === 'destinations' && <Destinations />}
      {active === 'tests' && <RestoreDrills />}
      {active === 'platform' && <PlatformBackups />}
      {active === 'stored' && <Stored />}
    </>
  );
}

function Stored() {
  const targets = useTargets();
  return targets.data ? <StoredBackups targets={targets.data.targets} /> : <Loading error={targets.error} />;
}

/** Whole-platform restores waiting for a decision, on every tab: they are kept by themselves after the deadline. */
function PendingRestores() {
  const toast = useToast();
  const pr = useQuery({ queryKey: ['platform-restores'], queryFn: () => get('/platform-restores'), refetchInterval: 10_000 });
  const decideAll = useMutation<any, Error, { id: number; action: string }>({ mutationFn: ({ id, action }) => post(`/platform-restores/${id}/${action}`),
    onSuccess: (r, v) => { toast(v.action === 'keep' ? t('{sites} site(s) kept', { sites: r.sites }) : t('Rollback started on {sites} site(s)', { sites: r.sites })); refresh(); } });
  const pending = (pr.data ?? []).filter((x: any) => x.to_decide > 0);
  return (
    <>
      {pending.map((x: any) => (
        <div key={x.id} role="status" className="card mb-4 flex flex-wrap items-center justify-between gap-3 border border-amber-200 bg-amber-50 p-4 text-sm">
          <div><b>{t('Platform restore to confirm')}</b> : {x.to_decide} site(s) restauré(s) depuis la sauvegarde globale #{x.platform_backup_id}. Sans décision, l'état restauré est gardé le {fmtDate(x.decide_before)}.</div>
          <div className="flex gap-2">
            <button className="btn-ghost" disabled={decideAll.isPending} onClick={() => { if (confirm(t('Go back to the previous state on every restored site?'))) decideAll.mutate({ id: x.id, action: 'revert' }); }}>{t('Put everything back as before')}</button>
            <button className="btn-primary" disabled={decideAll.isPending} onClick={() => decideAll.mutate({ id: x.id, action: 'keep' })}>{t('Keep everything')}</button>
          </div>
        </div>
      ))}
      <ErrorBox error={decideAll.error} />
    </>
  );
}

function Destinations() {
  const toast = useToast();
  const targets = useTargets();
  const [adding, setAdding] = useState(false);
  const check = useMutation<any, Error, number>({ mutationFn: (id) => post(`/backup-targets/${id}/check`), onSuccess: (r) => { toast(r.ok ? 'Destination accessible' : t('Failed: {detail}', { detail: r.detail }), r.ok ? undefined : 'error'); refresh(); } });
  const setDefault = useMutation({ mutationFn: (id: number) => post(`/backup-targets/${id}/default`), onSuccess: () => { toast(t('Default destination changed')); refresh(); } });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/backup-targets/${id}`), onSuccess: () => { toast(t('Destination deleted')); refresh(); } });
  const kit = useMutation({ mutationFn: async (target: any) => { const r = await fetch(`/api/backup-targets/${target.id}/recovery-kit`, { credentials: 'same-origin' }); if (!r.ok) throw new Error(t('Download failed')); download(await r.text(), `navirack-kit-de-reprise-${target.id}.txt`); } });
  if (!targets.data) return <Loading error={targets.error} />;
  return (
    <>
      <section>
        <div className="mb-2 flex items-center justify-between"><h2 className="font-semibold">{t('Where the backups go')}</h2><button className="btn-primary" onClick={() => setAdding(true)}>{t('Add a destination')}</button></div>
        {targets.data.targets.length === 0 ? <p className="card p-4 text-sm text-stone-600">{t('No destination: backups stay on the server disk. Add an external storage (S3, Cloudflare R2, Backblaze…) to survive the loss of the server.')}</p> : (
          <div className="card divide-y divide-stone-100">{targets.data.targets.map((target: any) => (
            <div key={target.id} className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
              <div className="flex min-w-0 items-start gap-2">
                {target.last_check_ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />}
                <div className="min-w-0">
                  <div className="font-medium">{target.name} <span className="font-normal text-stone-500">· {targets.data.providers[target.provider]?.label}</span>{target.is_default && <span className="ml-2 rounded bg-brand-50 px-1.5 py-0.5 text-xs text-brand-800">{t('default')}</span>}</div>
                  <div className="truncate font-mono text-xs text-stone-500">{target.repository}</div>
                  <div className="text-xs text-stone-500">{target.backups} sauvegarde(s){target.mail_backups > 0 && ` · ${t('{n} of mailboxes', { n: target.mail_backups })}`} · {target.last_check_detail ?? t('never tested')}{target.last_check_at && ` · ${fmtDate(target.last_check_at)}`}</div>
                  {target.integrity_at && <div className={`text-xs ${target.integrity_ok ? 'text-emerald-700' : 'text-red-700'}`}>{target.integrity_ok ? t('Integrity checked') : t('Integrity check failed')} · {fmtDate(target.integrity_at)}{!target.integrity_ok && target.integrity_detail ? ` · ${target.integrity_detail.slice(-200)}` : ''}</div>}
                </div>
              </div>
              <div className="flex flex-wrap gap-1">
                <button className="btn-ghost" disabled={check.isPending} onClick={() => check.mutate(target.id)}>Tester</button>
                <button className="btn-ghost" onClick={() => kit.mutate(target)}>{t('Recovery kit')}</button>
                {!target.is_default && <button className="btn-ghost" onClick={() => setDefault.mutate(target.id)}>{t('Default')}</button>}
                <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Delete the destination {name}?', { name: target.name }))) del.mutate(target.id); }}>{t('Delete')}</button>
              </div>
            </div>
          ))}</div>
        )}
        <ErrorBox error={check.error ?? setDefault.error ?? del.error ?? kit.error} />
      </section>
      <AddTarget open={adding} onClose={() => setAdding(false)} providers={targets.data.providers} onDone={refresh} />
    </>
  );
}

function PlatformBackups() {
  const toast = useToast();
  const pb = useQuery({ queryKey: ['platform-backups'], queryFn: () => get('/platform-backups'), refetchInterval: (q) => (q.state.data as any[])?.some((p) => ['queued', 'running'].includes(p.status)) ? 3000 : false });
  const [restoring, setRestoring] = useState<any>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const owner = useMe().role === 'superadmin';
  const [typed, setTyped] = useState('');
  const startAll = useMutation({ mutationFn: () => post('/platform-backups', {}), onSuccess: () => { toast(t('Platform backup started')); refresh(); } });
  const restoreAll = useMutation<any>({ mutationFn: () => post(`/platform-backups/${restoring.id}/restore`, { confirm: typed }),
    onSuccess: (r) => { toast(t('Restore of {sites} site(s) started', { sites: r.sites })); setRestoring(null); setTyped(''); refresh(); } });
  if (!pb.data) return <Loading error={pb.error} />;
  const busy = pb.data.some((p: any) => ['queued', 'running'].includes(p.status));
  return (
    <>
      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Sauvegardes globales</h2>
          <button className="btn-primary" disabled={busy || startAll.isPending} onClick={() => startAll.mutate()}>{busy ? 'Sauvegarde globale en cours…' : t('Back up the whole platform')}</button>
        </div>
        <p className="mb-2 text-xs text-stone-500">{t('Panel database + every site, in one go. To rebuild a lost server: install Navirack on the new server, then')}{' '}<span className="font-mono">navirack restore-platform --kit &lt;kit de reprise&gt;</span>.</p>
        <ErrorBox error={startAll.error} />
        {pb.data.length === 0 ? <p className="text-sm text-stone-500">Aucune sauvegarde globale.</p> : (
          <div className="card overflow-x-auto"><table className="w-full text-sm">
            <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">{t('Status')}</th><th className="th">Sites</th><th className="th">Taille</th><th className="th">Destination</th><th className="th" /></tr></thead>
            <tbody>{pb.data.map((p: any) => (
              <tr key={p.id}>
                <td className="td">{fmtDate(p.created_at)}{p.note && <div className="text-xs text-stone-500">{p.note}</div>}</td>
                <td className="td"><Status task value={p.status === 'partial' ? 'failed' : p.status} />{p.status === 'partial' && <div className="text-xs text-amber-700">{p.error}</div>}</td>
                <td className="td tabular-nums">{p.scope === 'panel' ? t('Panel only') : `${p.sites_ok} / ${p.sites_total}`}</td>
                <td className="td tabular-nums">{fmtBytes(Number(p.sites_bytes) + Number(p.panel_bytes ?? 0))}</td>
                <td className="td text-stone-500">{p.target_name ?? t('server disk')}</td>
                <td className="td text-right">{p.scope !== 'panel' && ['succeeded', 'partial'].includes(p.status) && <button className="btn-ghost" onClick={() => { setRestoring(p); setTyped(''); }}>{t('Restore every site')}</button>}{owner && !['queued', 'running'].includes(p.status) && (p.panel_ref || p.sites_ok > 0) && <button className="btn-ghost text-red-700" onClick={() => setDeleting(p.id)}>{t('Delete')}</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>

      {deleting !== null && <DeleteBackupsDialog choice={{ platform: [deleting] }} onClose={() => setDeleting(null)} />}
      <Modal open={!!restoring} onClose={() => setRestoring(null)} title={t('Restore every site')}>
        {restoring && <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); restoreAll.mutate(); }}>
          <p>Les {restoring.sites_ok} site(s) de la sauvegarde globale du {fmtDate(restoring.created_at)} vont être restaurés. Chaque site est d'abord sauvegardé dans son état actuel, et vous pourrez <b>{t('put everything back as before')}</b> pendant 7 jours.</p>
          <p className="text-stone-500">La base du panneau (clients, réglages) n'est pas remplacée depuis l'interface : sur un nouveau serveur, utilisez <span className="font-mono">navirack restore-platform</span>.</p>
          <div><label className="label" htmlFor="confirm-restore">{t('Type RESTAURER to confirm')}</label><input id="confirm-restore" className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></div>
          <ErrorBox error={restoreAll.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setRestoring(null)}>{t('Cancel')}</button><button className="btn-danger" disabled={typed !== 'RESTAURER' || restoreAll.isPending}>Restaurer</button></div>
        </form>}
      </Modal>
    </>
  );
}

function AddTarget({ open, onClose, providers, onDone }: { open: boolean; onClose: () => void; providers: Record<string, { label: string; endpoint: string | null }>; onDone: () => void }) {
  const empty = { provider: 'r2', name: '', endpoint: '', bucket: '', region: '', prefix: 'navirack', access_key: '', secret_key: '' };
  const [f, setF] = useState<any>(empty);
  const [created, setCreated] = useState<any>(null);
  // Destinations already declared in Coolify: endpoint, bucket and region prefilled; keys are typed here (Coolify does not return them).
  const engine = useQuery({ queryKey: ['engine-storages'], queryFn: () => get('/backup-targets/engine-storages'), enabled: open, retry: false });
  const fromEngine = (x: any) => setF({ ...f, provider: /r2\.cloudflarestorage\.com/.test(x.endpoint) ? 'r2' : /backblazeb2/.test(x.endpoint) ? 'b2' : /wasabisys/.test(x.endpoint) ? 'wasabi' : /amazonaws/.test(x.endpoint) ? 'aws' : 'other',
    name: x.name, endpoint: x.endpoint.replace(/^https?:\/\//, ''), bucket: x.bucket, region: x.region === 'auto' ? '' : x.region });
  const set = (k: string, v: string) => setF((x: any) => ({ ...x, [k]: v }));
  const save = useMutation<any>({
    mutationFn: () => post('/backup-targets', f.provider === 'local' ? { provider: 'local', name: f.name, prefix: f.prefix } : { ...f, region: f.region || undefined }),
    onSuccess: (r) => { setCreated(r); onDone(); },
  });
  const close = () => { setF(empty); setCreated(null); save.reset(); onClose(); };
  const s3 = f.provider !== 'local';
  return (
    <Modal open={open} onClose={close} title={created ? t('Destination added') : 'Nouvelle destination'}>
      {created ? (
        <div className="space-y-3 text-sm">
          <p className={created.check.ok ? 'text-emerald-700' : 'text-red-700'}>{created.check.ok ? t('Connection succeeded.') : `Connexion impossible : ${created.check.detail}`}</p>
          <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
            <b>{t('Download the recovery kit now')}</b>{' '}{t('and keep it off the server (password manager). It holds the password that encrypts the backups: without it, they cannot be read if the server is lost.')}
          </div>
          <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={close}>{t('Close')}</button><button className="btn-primary" onClick={() => download(created.recovery_kit, `navirack-kit-de-reprise-${created.id}.txt`)}>{t('Download the recovery kit')}</button></div>
        </div>
      ) : (
        <form className="grid gap-3 text-sm sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          {(engine.data?.length ?? 0) > 0 && (
            <div className="rounded-md border border-stone-200 bg-stone-50 p-2 sm:col-span-2">
              <div className="mb-1 text-xs text-stone-600">{t('Already declared in Coolify (address and bucket reused; enter the keys):')}</div>
              <div className="flex flex-wrap gap-1">{engine.data.map((x: any) => <button type="button" key={x.ref} className="btn-ghost" onClick={() => fromEngine(x)}>{x.name} · {x.bucket}</button>)}</div>
            </div>
          )}
          <div><label className="label" htmlFor="t-provider">Service</label>
            <select id="t-provider" className="input" value={f.provider} onChange={(e) => set('provider', e.target.value)}>
              {Object.entries(providers).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
            </select></div>
          <div><label className="label" htmlFor="t-name">{t('Name')}</label><input id="t-name" className="input" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="R2 principal" required minLength={2} /></div>
          {s3 && <>
            <div className="sm:col-span-2"><label className="label" htmlFor="t-endpoint">{t('Service address')}</label><input id="t-endpoint" className="input font-mono" value={f.endpoint} onChange={(e) => set('endpoint', e.target.value)} placeholder={providers[f.provider]?.endpoint ?? 's3.exemple.com'} required /></div>
            <div><label className="label" htmlFor="t-bucket">Bucket</label><input id="t-bucket" className="input font-mono" value={f.bucket} onChange={(e) => set('bucket', e.target.value)} required /></div>
            <div><label className="label" htmlFor="t-region">{t('Region (optional)')}</label><input id="t-region" className="input" value={f.region} onChange={(e) => set('region', e.target.value)} placeholder="auto" /></div>
            <div><label className="label" htmlFor="t-ak">Clé d'accès</label><input id="t-ak" className="input font-mono" value={f.access_key} onChange={(e) => set('access_key', e.target.value)} required autoComplete="off" /></div>
            <div><label className="label" htmlFor="t-sk">{t('Secret key')}</label><input id="t-sk" type="password" className="input font-mono" value={f.secret_key} onChange={(e) => set('secret_key', e.target.value)} required autoComplete="new-password" /></div>
          </>}
          <div><label className="label" htmlFor="t-prefix">Dossier</label><input id="t-prefix" className="input font-mono" value={f.prefix} onChange={(e) => set('prefix', e.target.value)} /></div>
          <p className="text-xs text-stone-500 sm:col-span-2">{t('Backups are encrypted and deduplicated (restic): only changes are sent after the first one. Keys are stored encrypted and are never shown again.')}</p>
          <div className="sm:col-span-2"><ErrorBox error={save.error} /></div>
          <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={close}>{t('Cancel')}</button><button className="btn-primary" disabled={save.isPending}>{save.isPending ? t('Testing the connection…') : t('Add and test')}</button></div>
        </form>
      )}
    </Modal>
  );
}

/** Rotation of the backups kept on the server's disk: what happens when no external storage is the default. */
function LocalRotation() {
  const me = useMe();
  const toast = useToast();
  const editable = me?.role === 'superadmin';
  const q = useQuery({ queryKey: ['backup-rotation'], queryFn: () => get('/backup-rotation') });
  const [f, setF] = useState<any>(null);
  const done = () => { setF(null); queryClient.invalidateQueries({ queryKey: ['backup-rotation'] }); };
  const save = useMutation({ mutationFn: () => api('PUT', '/backup-rotation', f), onSuccess: () => { toast(t('Rotation saved')); done(); } });
  if (!q.data) return null;
  const v = f ?? q.data.rotation;
  const fields: [keyof typeof v, string, string, number, number][] = [
    ['daily', t('Daily backups'), t('days'), 1, 90],
    ['weekly', t('Weekly backups'), t('weeks'), 0, 52],
    ['monthly', t('Monthly backups'), t('months'), 0, 36],
  ];
  const local = q.data.default_storage === 'local';
  return (
    <section className="card mb-6 space-y-3 p-4 text-sm" aria-labelledby="rotation-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="rotation-title" className="font-semibold">{t('Server disk: rotation')}</h2>
        <span className="text-xs text-stone-500">{t('{n} backup(s) on the disk', { n: q.data.backups })} · {fmtBytes(q.data.bytes)}</span>
      </div>
      <p className="max-w-prose text-stone-600">
        {local ? t('No external storage is the default: every site is backed up on this server\'s disk, then the oldest backups are removed by this rotation.')
          : t('Backups go to {name}. This rotation applies to the sites sent to the server disk.', { name: q.data.default_name })}
        {' '}{t('A site that sets its own number of backups to keep follows it instead.')}
      </p>
      <form className="grid gap-3 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        {fields.map(([key, label, unit, min, max]) => (
          <label key={String(key)} className="block">
            <span className="text-stone-700">{label}</span>
            <span className="mt-1 flex items-center gap-2">
              <input className="input w-24" type="number" inputMode="numeric" min={min} max={max} required disabled={!editable} value={v[key]}
                onChange={(e) => setF({ ...v, [key]: e.target.value === '' ? '' : Number(e.target.value) })} />
              <span className="text-xs text-stone-500">{unit}</span>
            </span>
          </label>
        ))}
        <p className="text-xs text-stone-500 sm:col-span-3">{t('The latest backup of each day, week and month is kept; the newest one is always kept. Default: {daily} days, {weekly} weeks, {monthly} months.', q.data.defaults)}</p>
        <div className="sm:col-span-3"><ErrorBox error={erases(save.error) ? null : save.error} /></div>
        {editable ? (f && <div className="flex gap-2 sm:col-span-3"><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button><button type="button" className="btn-ghost" onClick={() => setF(null)}>{t('Cancel')}</button></div>)
          : <p className="text-xs text-stone-500 sm:col-span-3">{t('Only the platform owner can change these settings.')}</p>}
      </form>
      {f && erases(save.error) > 0 && <DeleteBackupsDialog choice={{ retention: { kind: 'rotation', settings: f } }} onClose={() => save.reset()} onDeleted={done} />}
    </section>
  );
}

/** Restore drills and integrity checks: a backup only counts once it has been restored. */
function RestoreDrills() {
  const me = useMe();
  const toast = useToast();
  const editable = me?.role === 'superadmin';
  const q = useQuery<any>({ queryKey: ['backup-verify'], queryFn: () => get('/backup-verify') });
  const [f, setF] = useState<any>(null);
  const save = useMutation({
    mutationFn: () => api('PUT', '/backup-verify', f),
    onSuccess: () => { toast(t('Restore tests saved')); setF(null); queryClient.invalidateQueries({ queryKey: ['backup-verify'] }); refresh(); },
  });
  const integrity = useMutation({ mutationFn: () => post('/backup-verify/integrity'), onSuccess: () => toast(t('Integrity check started')) });
  if (!q.data) return null;
  const v = f ?? q.data.settings;
  const env = q.data.environments;
  const set = (patch: any) => setF({ ...v, ...patch });
  return (
    <section className="card mb-6 space-y-3 p-4 text-sm" aria-labelledby="drills-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="drills-title" className="font-semibold">{t('Restore tests')}</h2>
        <span className="text-xs text-stone-500">{t('{verified} of {total} site(s) restored successfully in the last 8 days', env)}{env.failed ? ` · ${t('{n} failure(s)', { n: env.failed })}` : ''}</span>
      </div>
      <p className="max-w-prose text-stone-600">{t('Each night, the latest backup of some sites is restored aside and checked: every file against the storage, and the database loaded into a scratch database. The sites are never touched. A failure is mailed to the team.')}</p>
      {q.data.failures.length > 0 && (
        <ul className="rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-800">
          {q.data.failures.map((x: any) => <li key={x.id}><b>{x.site} › {x.environment}</b> · {fmtDate(x.verified_at)} · {x.error}</li>)}
        </ul>
      )}
      <form className="grid gap-3 sm:grid-cols-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <label className="flex items-center gap-2 sm:col-span-4"><input type="checkbox" disabled={!editable} checked={v.enabled} onChange={(e) => set({ enabled: e.target.checked })} />{t('Test the restores every night')}</label>
        <label className="block"><span className="mb-1 block text-stone-700">{t('Hour (UTC)')}</span>
          <input className="input mt-1 w-24" type="number" min={0} max={23} required disabled={!editable || !v.enabled} value={v.hour} onChange={(e) => set({ hour: e.target.value === '' ? '' : Number(e.target.value) })} /></label>
        <label className="block"><span className="mb-1 block text-stone-700">{t('Sites per night')}</span>
          <input className="input mt-1 w-24" type="number" min={1} max={500} required disabled={!editable || !v.enabled} value={v.perNight} onChange={(e) => set({ perNight: e.target.value === '' ? '' : Number(e.target.value) })} /></label>
        <label className="block"><span className="text-stone-700">{t('Weekly integrity check')}</span>
          <span className="mt-1 flex items-center gap-2"><input className="input w-24" type="number" min={0} max={100} required disabled={!editable || !v.enabled} value={v.integritySubset} onChange={(e) => set({ integritySubset: e.target.value === '' ? '' : Number(e.target.value) })} /><span className="text-xs text-stone-500">{t('% of the data read')}</span></span></label>
        <label className="flex items-center gap-2 self-end"><input type="checkbox" disabled={!editable || !v.enabled} checked={v.importDatabase} onChange={(e) => set({ importDatabase: e.target.checked })} />{t('Load the database too')}</label>
        {q.data.builtin_integrity && <p className={`text-xs sm:col-span-4 ${q.data.builtin_integrity.ok ? 'text-stone-500' : 'text-red-700'}`}>{t('Server disk')}: {q.data.builtin_integrity.ok ? t('Integrity checked') : t('Integrity check failed')} · {fmtDate(q.data.builtin_integrity.at)}</p>}
        <div className="sm:col-span-4"><ErrorBox error={save.error ?? integrity.error} /></div>
        {editable ? (
          <div className="flex flex-wrap gap-2 sm:col-span-4">
            {f && <><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button><button type="button" className="btn-ghost" onClick={() => setF(null)}>{t('Cancel')}</button></>}
            <button type="button" className="btn-ghost" disabled={integrity.isPending} onClick={() => integrity.mutate()}>{t('Check the storages now')}</button>
          </div>
        ) : <p className="text-xs text-stone-500 sm:col-span-4">{t('Only the platform owner can change these settings.')}</p>}
      </form>
    </section>
  );
}

/** Nightly backup of the panel alone (database and secrets): hour, destination, how long the rows are kept. */
function PanelBackupSchedule() {
  const targets = useTargets().data?.targets;
  const me = useMe();
  const toast = useToast();
  const owner = me?.role === 'superadmin';
  const q = useQuery({ queryKey: ['panel-backup-schedule'], queryFn: () => get('/platform-backups/schedule') });
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (q.data && !f) setF(q.data.schedule); }, [q.data, f]);
  const save = useMutation({
    mutationFn: () => api('PUT', '/platform-backups/schedule', f),
    onSuccess: () => { toast(t('Saved')); queryClient.invalidateQueries({ queryKey: ['panel-backup-schedule'] }); refresh(); },
    onError: (e: any) => { if (!erases(e)) toast(e.message, 'error'); },
  });
  if (!q.data || !f) return null;
  const last = q.data.last;
  const list = Array.isArray(targets) ? targets : [];
  const chosen = f.targetId ? list.find((x: any) => x.id === f.targetId) : list.find((x: any) => x.is_default);
  const local = !chosen || chosen.provider === 'local';
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="panel-backup">
      <h2 id="panel-backup" className="font-semibold">{t('Nightly backup of the panel')}</h2>
      <p className="mb-3 mt-0.5 text-stone-600">{t('Accounts, customers, settings and keys, every night. With the recovery kit, a lost server is rebuilt on a new one.')}</p>
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex items-center gap-2"><input type="checkbox" disabled={!owner} checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />{t('Every night')}</label>
        <div><label className="label" htmlFor="pb-hour">{t('At (UTC)')}</label>
          <select id="pb-hour" className="input" disabled={!owner} value={f.hour} onChange={(e) => setF({ ...f, hour: Number(e.target.value) })}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select></div>
        <div><label className="label" htmlFor="pb-target">{t('Destination')}</label>
          <select id="pb-target" className="input" disabled={!owner} value={f.targetId ?? ''} onChange={(e) => setF({ ...f, targetId: e.target.value ? Number(e.target.value) : null })}>
            <option value="">{t('Default destination')}</option>
            {list.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select></div>
        <div><label className="label" htmlFor="pb-keep">{t('Keep (days)')}</label>
          <input id="pb-keep" type="number" min={1} max={365} className="input w-24" disabled={!owner} value={f.keepDays} onChange={(e) => setF({ ...f, keepDays: Number(e.target.value) })} /></div>
        {owner && <button type="button" className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button>}
      </div>
      {local && <p className="mt-2 text-xs text-amber-700">{t('This destination is on this server: if the server is lost, the backup is lost with it. Add an S3 destination.')}</p>}
      <p className="mt-2 text-stone-600">
        {!last ? t('No backup of the panel yet.') : last.status === 'failed'
          ? t('Last attempt {at} failed: {error}', { at: fmtDate(last.created_at), error: last.error ?? '' })
          : t('Last backup {at}, {size}, to {target}.', { at: fmtDate(last.created_at), size: fmtBytes(Number(last.panel_bytes ?? 0)), target: last.target_name ?? t('this server') })}
      </p>
      {erases(save.error) > 0 && <DeleteBackupsDialog choice={{ retention: { kind: 'panel', settings: f } }} onClose={() => save.reset()} onDeleted={() => queryClient.invalidateQueries({ queryKey: ['panel-backup-schedule'] })} />}
    </section>
  );
}
