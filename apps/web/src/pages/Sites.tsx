import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ConfirmByName, DangerZone, Empty, ErrorBox, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';

export function SitesPage() {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const q = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const canCreate = isStaff(me) || me.clientRole === 'owner';
  const rows = useMemo(() => (q.data ?? []).filter((s: any) => `${s.name} ${s.client_name} ${s.environments.map((e: any) => e.domains.join(' ')).join(' ')}`.toLowerCase().includes(filter.toLowerCase())), [q.data, filter]);
  return (
    <>
      <PageHeader title="Sites" subtitle={`${q.data?.length ?? 0} site(s)`} actions={canCreate && <button className="btn-primary" onClick={() => setOpen(true)}>Nouveau site</button>} />
      <input className="input mb-4 max-w-xs" placeholder="Rechercher un site, un domaine…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {!q.data ? <Loading error={q.error} /> : rows.length === 0 ? <Empty>Aucun site.</Empty> : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Site</th>{isStaff(me) && <th className="th">Client</th>}<th className="th">Technologie</th><th className="th">Environnements</th></tr></thead>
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
      <NewSiteModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function NewSiteModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const me = useMe();
  const nav = useNavigate();
  const toast = useToast();
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: () => get('/catalog'), enabled: open });
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: open && isStaff(me) });
  const [f, setF] = useState<any>({ name: '', runtime_pack: 'php', mode: 'files', preset: 'wordpress', domain: '', git_repo: '', git_branch: 'main' });
  const pack = catalog.data?.find((p: any) => p.id === f.runtime_pack);
  const branches = (pack?.branches ?? []).filter((b: any) => b.status === 'managed');
  const set = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  const m = useMutation({
    mutationFn: () => post('/sites', {
      client_id: isStaff(me) ? Number(f.client_id) : me.clientId,
      name: f.name, runtime_pack: f.runtime_pack, mode: f.mode,
      runtime_branch: f.runtime_branch || undefined, runtime_variant: f.runtime_variant || undefined,
      preset: f.preset || undefined, domain: f.domain || undefined,
      git_repo: f.mode === 'git' ? f.git_repo : undefined, git_branch: f.mode === 'git' ? f.git_branch : undefined,
    }),
    onSuccess: (r: any) => {
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      toast('Site créé : premier déploiement lancé');
      onClose();
      nav(`/environments/${r.environment.id}/deployments/${r.environment.firstDeployment}`);
    },
  });
  return (
    <Modal open={open} onClose={onClose} title="Nouveau site">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        {isStaff(me) && (
          <div><label className="label">Client</label>
            <select className="input" value={f.client_id ?? ''} onChange={(e) => set('client_id', e.target.value)} required>
              <option value="">Choisir…</option>
              {clients.data?.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}
        <div><label className="label">Nom du site</label><input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} required minLength={2} /></div>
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
            <div><label className="label">Préréglage</label>
              <select className="input" value={f.preset} onChange={(e) => set('preset', e.target.value)}>
                <option value="">Aucun</option>
                {pack.presets.map((p: any) => <option key={p.key} value={p.key}>{p.label}</option>)}
              </select>
            </div>
          )}
        </div>
        <div><label className="label">Mode</label>
          <div className="flex gap-2">
            {pack?.modes.map((mo: string) => (
              <button type="button" key={mo} onClick={() => set('mode', mo)} className={`flex-1 rounded-md border px-3 py-2 text-left text-sm ${f.mode === mo ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
                <div className="font-medium">{mo === 'git' ? 'Git' : 'Fichiers'}</div>
                <div className="text-xs text-stone-500">{mo === 'git' ? 'Déployé depuis un dépôt' : 'Modifié par SFTP / gestionnaire de fichiers'}</div>
              </button>
            ))}
          </div>
        </div>
        {f.mode === 'git' && (
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2"><label className="label">Dépôt Git (URL)</label><input className="input" type="url" placeholder="https://github.com/organisation/depot.git" value={f.git_repo} onChange={(e) => set('git_repo', e.target.value)} required /></div>
            <div><label className="label">Branche</label><input className="input" value={f.git_branch} onChange={(e) => set('git_branch', e.target.value)} /></div>
          </div>
        )}
        <div><label className="label">Domaine (facultatif)</label><input className="input" placeholder="exemple.ci" value={f.domain} onChange={(e) => set('domain', e.target.value)} /></div>
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Annuler</button>
          <button className="btn-primary" disabled={m.isPending}>{m.isPending ? 'Création…' : 'Créer et déployer'}</button>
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
    onSuccess: () => { toast('Environnement créé'); queryClient.invalidateQueries({ queryKey: ['site', Number(id)] }); },
  });
  const nav = useNavigate();
  const me = useMe();
  const [deleting, setDeleting] = useState(false);
  const del = useMutation({
    mutationFn: () => api('DELETE', `/sites/${id}`, { confirm: q.data.name }),
    onSuccess: () => { toast('Site supprimé. Une sauvegarde finale a été conservée.'); queryClient.invalidateQueries({ queryKey: ['sites'] }); nav('/sites'); },
  });
  if (!q.data) return <Loading error={q.error} />;
  const canDelete = isStaff(me) || me.clientRole === 'owner';
  return (
    <>
      <PageHeader title={q.data.name} subtitle={`${q.data.client_name} · ${q.data.runtime_pack} · ${q.data.mode === 'git' ? 'mode Git' : 'mode fichiers'}`} />
      <div className="grid gap-3 md:grid-cols-2">
        {q.data.environments.map((e: any) => (
          <Link key={e.id} to={`/environments/${e.id}`} className="card block min-w-0 p-4 transition hover:border-brand-500 hover:shadow-sm">
            <div className="flex items-center justify-between"><span className="font-medium">{e.name}</span><Status value={e.status} /></div>
            <div className="mt-1 text-sm text-stone-500">{e.runtime_branch} · {e.runtime_variant}</div>
            <div className="mt-2 truncate text-xs text-stone-500">{e.domains.join(', ')}</div>
          </Link>
        ))}
        <form className="card flex min-w-0 flex-wrap items-end gap-2 border-dashed p-4" onSubmit={(ev) => { ev.preventDefault(); addEnv.mutate(); }}>
          <div className="min-w-0 flex-1 basis-48"><label className="label" htmlFor="new-env-name">Nouvel environnement (copie de la configuration de « {q.data.environments[0]?.name} »)</label><input id="new-env-name" className="input" value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z][a-z0-9-]{1,19}" /></div>
          <button className="btn-ghost" disabled={addEnv.isPending}>Ajouter</button>
        </form>
      </div>
      <div className="mt-3"><ErrorBox error={addEnv.error} /></div>
      {canDelete && <DangerZone title="Supprimer le site" text="Tous ses environnements, fichiers et bases sont supprimés. Une sauvegarde finale de chacun est conservée." action="Supprimer le site" onClick={() => setDeleting(true)} />}
      <ConfirmByName open={deleting} onClose={() => setDeleting(false)} title="Supprimer le site" name={q.data.name} action="Supprimer définitivement"
        description={<>Les {q.data.environments.length} environnement(s) de <b>{q.data.name}</b> seront arrêtés et supprimés après une sauvegarde finale.</>}
        pending={del.isPending} error={del.error} onConfirm={() => del.mutate()} />
    </>
  );
}
