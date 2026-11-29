import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { api, get, post, queryClient, useLive } from '../api';
import { ErrorBox, fmtBytes, fmtDate, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';

const download = (text: string, name: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

export function BackupsAdminPage() {
  const toast = useToast();
  const targets = useQuery({ queryKey: ['backup-targets'], queryFn: () => get('/backup-targets') });
  const pb = useQuery({ queryKey: ['platform-backups'], queryFn: () => get('/platform-backups'), refetchInterval: (q) => (q.state.data as any[])?.some((p) => ['queued', 'running'].includes(p.status)) ? 3000 : false });
  const pr = useQuery({ queryKey: ['platform-restores'], queryFn: () => get('/platform-restores'), refetchInterval: 10_000 });
  const refresh = () => ['backup-targets', 'platform-backups', 'platform-restores'].forEach((k) => queryClient.invalidateQueries({ queryKey: [k] }));
  useLive((e) => { if (e.type === 'backup.updated') refresh(); }, []);
  const [adding, setAdding] = useState(false);
  const [restoring, setRestoring] = useState<any>(null);
  const [typed, setTyped] = useState('');
  const check = useMutation<any, Error, number>({ mutationFn: (id) => post(`/backup-targets/${id}/check`), onSuccess: (r) => { toast(r.ok ? 'Destination accessible' : `Échec : ${r.detail}`, r.ok ? undefined : 'error'); refresh(); } });
  const setDefault = useMutation({ mutationFn: (id: number) => post(`/backup-targets/${id}/default`), onSuccess: () => { toast('Destination par défaut changée'); refresh(); } });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/backup-targets/${id}`), onSuccess: () => { toast('Destination supprimée'); refresh(); } });
  const kit = useMutation({ mutationFn: async (t: any) => { const r = await fetch(`/api/backup-targets/${t.id}/recovery-kit`, { credentials: 'same-origin' }); if (!r.ok) throw new Error('Téléchargement impossible'); download(await r.text(), `gsm-kit-de-reprise-${t.id}.txt`); } });
  const startAll = useMutation({ mutationFn: () => post('/platform-backups', {}), onSuccess: () => { toast('Sauvegarde globale lancée'); refresh(); } });
  const restoreAll = useMutation<any>({ mutationFn: () => post(`/platform-backups/${restoring.id}/restore`, { confirm: typed }),
    onSuccess: (r) => { toast(`Restauration de ${r.sites} site(s) lancée`); setRestoring(null); setTyped(''); refresh(); } });
  const decideAll = useMutation<any, Error, { id: number; action: string }>({ mutationFn: ({ id, action }) => post(`/platform-restores/${id}/${action}`),
    onSuccess: (r, v) => { toast(v.action === 'keep' ? `${r.sites} site(s) conservé(s)` : `Retour en arrière lancé sur ${r.sites} site(s)`); refresh(); } });
  if (!targets.data || !pb.data) return <Loading error={targets.error ?? pb.error} />;
  const busy = pb.data.some((p: any) => ['queued', 'running'].includes(p.status));
  const pending = (pr.data ?? []).filter((x: any) => x.to_decide > 0);
  return (
    <>
      <PageHeader title="Sauvegardes" subtitle="Destinations, sauvegarde et restauration de toute la plateforme. Le planning de chaque site se règle dans son onglet Sauvegardes." />
      {pending.map((x: any) => (
        <div key={x.id} role="status" className="card mb-4 flex flex-wrap items-center justify-between gap-3 border border-amber-200 bg-amber-50 p-4 text-sm">
          <div><b>Restauration globale à confirmer</b> : {x.to_decide} site(s) restauré(s) depuis la sauvegarde globale #{x.platform_backup_id}. Sans décision, l'état restauré est gardé le {fmtDate(x.decide_before)}.</div>
          <div className="flex gap-2">
            <button className="btn-ghost" disabled={decideAll.isPending} onClick={() => { if (confirm('Revenir à l\'état d\'avant sur tous les sites restaurés ?')) decideAll.mutate({ id: x.id, action: 'revert' }); }}>Tout remettre comme avant</button>
            <button className="btn-primary" disabled={decideAll.isPending} onClick={() => decideAll.mutate({ id: x.id, action: 'keep' })}>Tout garder</button>
          </div>
        </div>
      ))}
      <ErrorBox error={decideAll.error} />

      <section className="mb-6">
        <div className="mb-2 flex items-center justify-between"><h2 className="font-semibold">Destinations</h2><button className="btn-primary" onClick={() => setAdding(true)}>Ajouter une destination</button></div>
        {targets.data.targets.length === 0 ? <p className="card p-4 text-sm text-stone-600">Aucune destination : les sauvegardes restent sur le disque du serveur. Ajoutez un stockage externe (S3, Cloudflare R2, Backblaze…) pour survivre à la perte du serveur.</p> : (
          <div className="card divide-y divide-stone-100">{targets.data.targets.map((t: any) => (
            <div key={t.id} className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
              <div className="flex min-w-0 items-start gap-2">
                {t.last_check_ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />}
                <div className="min-w-0">
                  <div className="font-medium">{t.name} <span className="font-normal text-stone-500">· {targets.data.providers[t.provider]?.label}</span>{t.is_default && <span className="ml-2 rounded bg-brand-50 px-1.5 py-0.5 text-xs text-brand-800">par défaut</span>}</div>
                  <div className="truncate font-mono text-xs text-stone-500">{t.repository}</div>
                  <div className="text-xs text-stone-500">{t.backups} sauvegarde(s) · {t.last_check_detail ?? 'jamais testée'}{t.last_check_at && ` · ${fmtDate(t.last_check_at)}`}</div>
                </div>
              </div>
              <div className="flex flex-wrap gap-1">
                <button className="btn-ghost" disabled={check.isPending} onClick={() => check.mutate(t.id)}>Tester</button>
                <button className="btn-ghost" onClick={() => kit.mutate(t)}>Kit de reprise</button>
                {!t.is_default && <button className="btn-ghost" onClick={() => setDefault.mutate(t.id)}>Par défaut</button>}
                <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Supprimer la destination ${t.name} ?`)) del.mutate(t.id); }}>Supprimer</button>
              </div>
            </div>
          ))}</div>
        )}
        <ErrorBox error={check.error ?? setDefault.error ?? del.error ?? kit.error} />
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Sauvegardes globales</h2>
          <button className="btn-primary" disabled={busy || startAll.isPending} onClick={() => startAll.mutate()}>{busy ? 'Sauvegarde globale en cours…' : 'Sauvegarder toute la plateforme'}</button>
        </div>
        <p className="mb-2 text-xs text-stone-500">Base du panneau + tous les sites, en une fois. Pour reconstruire un serveur perdu : installez GSM sur le nouveau serveur, puis <span className="font-mono">gsm restore-platform --kit &lt;kit de reprise&gt;</span>.</p>
        <ErrorBox error={startAll.error} />
        {pb.data.length === 0 ? <p className="text-sm text-stone-500">Aucune sauvegarde globale.</p> : (
          <div className="card overflow-x-auto"><table className="w-full text-sm">
            <thead className="bg-stone-50"><tr><th className="th">Date</th><th className="th">Statut</th><th className="th">Sites</th><th className="th">Taille</th><th className="th">Destination</th><th className="th" /></tr></thead>
            <tbody>{pb.data.map((p: any) => (
              <tr key={p.id}>
                <td className="td">{fmtDate(p.created_at)}{p.note && <div className="text-xs text-stone-500">{p.note}</div>}</td>
                <td className="td"><Status task value={p.status === 'partial' ? 'failed' : p.status} />{p.status === 'partial' && <div className="text-xs text-amber-700">{p.error}</div>}</td>
                <td className="td tabular-nums">{p.sites_ok} / {p.sites_total}</td>
                <td className="td tabular-nums">{fmtBytes(Number(p.sites_bytes) + Number(p.panel_bytes ?? 0))}</td>
                <td className="td text-stone-500">{p.target_name ?? 'disque du serveur'}</td>
                <td className="td text-right">{['succeeded', 'partial'].includes(p.status) && <button className="btn-ghost" onClick={() => { setRestoring(p); setTyped(''); }}>Restaurer tous les sites</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>

      <Modal open={!!restoring} onClose={() => setRestoring(null)} title="Restaurer tous les sites">
        {restoring && <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); restoreAll.mutate(); }}>
          <p>Les {restoring.sites_ok} site(s) de la sauvegarde globale du {fmtDate(restoring.created_at)} vont être restaurés. Chaque site est d'abord sauvegardé dans son état actuel, et vous pourrez <b>tout remettre comme avant</b> pendant 7 jours.</p>
          <p className="text-stone-500">La base du panneau (clients, réglages) n'est pas remplacée depuis l'interface : sur un nouveau serveur, utilisez <span className="font-mono">gsm restore-platform</span>.</p>
          <div><label className="label" htmlFor="confirm-restore">Saisissez RESTAURER pour confirmer</label><input id="confirm-restore" className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></div>
          <ErrorBox error={restoreAll.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setRestoring(null)}>Annuler</button><button className="btn-danger" disabled={typed !== 'RESTAURER' || restoreAll.isPending}>Restaurer</button></div>
        </form>}
      </Modal>
      <AddTarget open={adding} onClose={() => setAdding(false)} providers={targets.data.providers} onDone={refresh} />
    </>
  );
}

function AddTarget({ open, onClose, providers, onDone }: { open: boolean; onClose: () => void; providers: Record<string, { label: string; endpoint: string | null }>; onDone: () => void }) {
  const empty = { provider: 'r2', name: '', endpoint: '', bucket: '', region: '', prefix: 'gsm', access_key: '', secret_key: '' };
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
    <Modal open={open} onClose={close} title={created ? 'Destination ajoutée' : 'Nouvelle destination'}>
      {created ? (
        <div className="space-y-3 text-sm">
          <p className={created.check.ok ? 'text-emerald-700' : 'text-red-700'}>{created.check.ok ? 'Connexion réussie.' : `Connexion impossible : ${created.check.detail}`}</p>
          <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
            <b>Téléchargez le kit de reprise maintenant</b> et gardez-le hors du serveur (gestionnaire de mots de passe). Il contient le mot de passe qui chiffre les sauvegardes : sans lui, elles sont illisibles si le serveur est perdu.
          </div>
          <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={close}>Fermer</button><button className="btn-primary" onClick={() => download(created.recovery_kit, `gsm-kit-de-reprise-${created.id}.txt`)}>Télécharger le kit de reprise</button></div>
        </div>
      ) : (
        <form className="grid gap-3 text-sm sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          {(engine.data?.length ?? 0) > 0 && (
            <div className="rounded-md border border-stone-200 bg-stone-50 p-2 sm:col-span-2">
              <div className="mb-1 text-xs text-stone-600">Déjà déclarées dans Coolify (adresse et bucket repris ; saisissez les clés) :</div>
              <div className="flex flex-wrap gap-1">{engine.data.map((x: any) => <button type="button" key={x.ref} className="btn-ghost" onClick={() => fromEngine(x)}>{x.name} · {x.bucket}</button>)}</div>
            </div>
          )}
          <div><label className="label" htmlFor="t-provider">Service</label>
            <select id="t-provider" className="input" value={f.provider} onChange={(e) => set('provider', e.target.value)}>
              {Object.entries(providers).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
            </select></div>
          <div><label className="label" htmlFor="t-name">Nom</label><input id="t-name" className="input" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="R2 principal" required minLength={2} /></div>
          {s3 && <>
            <div className="sm:col-span-2"><label className="label" htmlFor="t-endpoint">Adresse du service</label><input id="t-endpoint" className="input font-mono" value={f.endpoint} onChange={(e) => set('endpoint', e.target.value)} placeholder={providers[f.provider]?.endpoint ?? 's3.exemple.com'} required /></div>
            <div><label className="label" htmlFor="t-bucket">Bucket</label><input id="t-bucket" className="input font-mono" value={f.bucket} onChange={(e) => set('bucket', e.target.value)} required /></div>
            <div><label className="label" htmlFor="t-region">Région (facultatif)</label><input id="t-region" className="input" value={f.region} onChange={(e) => set('region', e.target.value)} placeholder="auto" /></div>
            <div><label className="label" htmlFor="t-ak">Clé d'accès</label><input id="t-ak" className="input font-mono" value={f.access_key} onChange={(e) => set('access_key', e.target.value)} required autoComplete="off" /></div>
            <div><label className="label" htmlFor="t-sk">Clé secrète</label><input id="t-sk" type="password" className="input font-mono" value={f.secret_key} onChange={(e) => set('secret_key', e.target.value)} required autoComplete="new-password" /></div>
          </>}
          <div><label className="label" htmlFor="t-prefix">Dossier</label><input id="t-prefix" className="input font-mono" value={f.prefix} onChange={(e) => set('prefix', e.target.value)} /></div>
          <p className="text-xs text-stone-500 sm:col-span-2">Les sauvegardes sont chiffrées et dédupliquées (restic) : seules les modifications sont envoyées après la première. Les clés sont stockées chiffrées et ne sont jamais réaffichées.</p>
          <div className="sm:col-span-2"><ErrorBox error={save.error} /></div>
          <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={close}>Annuler</button><button className="btn-primary" disabled={save.isPending}>{save.isPending ? 'Test de connexion…' : 'Ajouter et tester'}</button></div>
        </form>
      )}
    </Modal>
  );
}
