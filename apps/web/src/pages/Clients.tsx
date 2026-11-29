import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { BrandingForm } from './Reseller';
import { ExportsPanel } from '../components/Exports';

/** Staff: makes a client a reseller, with the plans it may sell and its quotas. */
function ResellerSettings({ clientId }: { clientId: number }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['client-reseller', clientId], queryFn: () => get(`/clients/${clientId}/reseller`) });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans') });
  const [f, setF] = useState<{ enabled: boolean; max_clients: string; max_sites: string; plan_ids: number[] } | null>(null);
  useEffect(() => { if (q.data) setF({ enabled: q.data.is_reseller, max_clients: q.data.reseller_max_clients ?? '', max_sites: q.data.reseller_max_sites ?? '', plan_ids: q.data.plan_ids }); }, [q.data]);
  const save = useMutation({
    mutationFn: () => api('PUT', `/clients/${clientId}/reseller`, { enabled: f!.enabled, max_clients: f!.max_clients ? Number(f!.max_clients) : null, max_sites: f!.max_sites ? Number(f!.max_sites) : null, plan_ids: f!.plan_ids }),
    onSuccess: () => { toast('Réglages revendeur enregistrés'); queryClient.invalidateQueries({ queryKey: ['client-reseller', clientId] }); queryClient.invalidateQueries({ queryKey: ['clients'] }); },
  });
  if (!f || !plans.data) return null;
  return (
    <section className="mt-8" aria-labelledby="rs-h">
      <h2 id="rs-h" className="mb-2 text-sm font-semibold">Revente</h2>
      <form className="card space-y-3 p-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />Ce client peut revendre l'hébergement sous sa propre marque</label>
        {f.enabled && <>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="rs-c">Clients au plus (vide : illimité)</label><input id="rs-c" type="number" min={1} className="input" value={f.max_clients} onChange={(e) => setF({ ...f, max_clients: e.target.value })} /></div>
            <div><label className="label" htmlFor="rs-s">Sites au plus, les siens compris (vide : illimité)</label><input id="rs-s" type="number" min={1} className="input" value={f.max_sites} onChange={(e) => setF({ ...f, max_sites: e.target.value })} /></div>
          </div>
          <fieldset><legend className="label">Forfaits qu'il peut proposer</legend>
            <div className="flex flex-wrap gap-3">{plans.data.map((p: any) => (
              <label key={p.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.plan_ids.includes(p.id)} onChange={(e) => setF({ ...f, plan_ids: e.target.checked ? [...f.plan_ids, p.id] : f.plan_ids.filter((x) => x !== p.id) })} />{p.name}</label>
            ))}</div></fieldset>
          {q.data.clients.length > 0 && <p className="text-xs text-stone-500">{q.data.clients.length} client(s) : {q.data.clients.map((c: any) => c.name).join(', ')}</p>}
        </>}
        <ErrorBox error={save.error} />
        <button className="btn-primary" disabled={save.isPending}>Enregistrer</button>
      </form>
    </section>
  );
}

function ComplianceSetting() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['compliance-setting'], queryFn: () => get('/settings/compliance') });
  const set = useMutation({ mutationFn: (enabled: boolean) => api('PUT', '/settings/compliance', { enabled }), onSuccess: () => { toast('Réglage enregistré'); queryClient.invalidateQueries({ queryKey: ['compliance-setting'] }); queryClient.invalidateQueries({ queryKey: ['me'] }); } });
  if (!q.data) return null;
  return (
    <section className="card mt-8 space-y-2 p-4" aria-labelledby="cmp-h">
      <h2 id="cmp-h" className="text-sm font-semibold">Conformité et signalements</h2>
      {q.data.locked ? <p className="text-sm text-stone-600">Toujours actifs dans l'édition cloud.</p> : <>
        <p className="text-sm text-stone-600">Contrôles légaux, formulaire public de signalement (/signaler) et traitement des signalements. Sur votre propre serveur, vous en êtes responsable : utile dès que vous hébergez des sites de clients tiers.</p>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={q.data.enabled} onChange={(e) => set.mutate(e.target.checked)} />Activer</label>
      </>}
    </section>
  );
}

function PlatformBranding() {
  const q = useQuery({ queryKey: ['branding-platform'], queryFn: () => get('/branding/platform') });
  if (q.isLoading) return null;
  return <div className="mt-8"><BrandingForm initial={q.data} path="/branding/platform" /></div>;
}

export function ClientsPage() {
  const me = useMe();
  const q = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients') });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans') });
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<any>(null);
  const [f, setF] = useState({ name: '', plan_id: '', owner_name: '', owner_email: '' });
  const m = useMutation({
    mutationFn: () => post('/clients', { name: f.name, plan_id: Number(f.plan_id), owner: { name: f.owner_name, email: f.owner_email } }),
    onSuccess: (r) => { setCreated(r); setOpen(false); queryClient.invalidateQueries({ queryKey: ['clients'] }); },
  });
  return (
    <>
      <PageHeader title="Clients" subtitle="Chaque client ne voit que ses propres sites." actions={<button className="btn-primary" onClick={() => setOpen(true)}>Nouveau client</button>} />
      {created && <div className="card mb-4 space-y-2 p-4"><div className="text-sm">Client <b>{created.client.name}</b> créé. Propriétaire : {created.owner.email}. Une invitation lui a été envoyée.</div><SecretOnce label="Mot de passe initial" value={created.initialPassword} /></div>}
      {!q.data ? <Loading error={q.error} /> : q.data.length === 0 ? <Empty>Aucun client.</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Client</th><th className="th">Revendeur</th><th className="th">Forfait</th><th className="th">Sites</th><th className="th">État</th><th className="th">Créé le</th></tr></thead>
          <tbody>{q.data.map((c: any) => (
            <tr key={c.id} className="hover:bg-stone-50">
              <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/clients/${c.id}`}>{c.name}</Link>{c.is_reseller && <span className="ml-2 rounded bg-brand-50 px-1.5 py-0.5 text-[11px] text-brand-700">revendeur · {c.sub_clients} client(s)</span>}</td>
              <td className="td text-stone-600">{c.parent_name ?? '—'}</td>
              <td className="td">{c.plan_name}</td><td className="td tabular-nums">{c.sites}</td>
              <td className="td"><Status value={c.status} /></td><td className="td text-stone-500">{fmtDate(c.created_at)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {me.role === 'superadmin' && <PlatformBranding />}
      {me.role === 'superadmin' && <ComplianceSetting />}
      <Modal open={open} onClose={() => setOpen(false)} title="Nouveau client">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
          <div><label className="label">Nom du client</label><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></div>
          <div><label className="label">Forfait</label>
            <select className="input" value={f.plan_id} onChange={(e) => setF({ ...f, plan_id: e.target.value })} required>
              <option value="">Choisir…</option>
              {plans.data?.map((p: any) => <option key={p.id} value={p.id}>{p.name} — {p.max_sites} sites, {p.memory_mb} Mo, PHP ≤ {p.php_memory_max}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label">Propriétaire — nom</label><input className="input" value={f.owner_name} onChange={(e) => setF({ ...f, owner_name: e.target.value })} required /></div>
            <div><label className="label">Propriétaire — e-mail</label><input className="input" type="email" value={f.owner_email} onChange={(e) => setF({ ...f, owner_email: e.target.value })} required /></div>
          </div>
          <ErrorBox error={m.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Annuler</button><button className="btn-primary" disabled={m.isPending}>Créer</button></div>
        </form>
      </Modal>
    </>
  );
}

export function ClientPage() {
  const id = Number(useParams().id);
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['client', id], queryFn: () => get(`/clients/${id}`) });
  const sites = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const [created, setCreated] = useState<any>(null);
  const [u, setU] = useState({ name: '', email: '', client_role: 'collaborator' });
  const [permFor, setPermFor] = useState<any>(null);
  const addUser = useMutation({ mutationFn: () => post(`/clients/${id}/users`, u), onSuccess: (r) => { setCreated(r); setU({ name: '', email: '', client_role: 'collaborator' }); queryClient.invalidateQueries({ queryKey: ['client', id] }); } });
  const status = useMutation({
    mutationFn: (s: 'active' | 'suspended') => post(`/clients/${id}/status`, { status: s, reason: prompt('Motif (envoyé au client) :') || 'Non précisé' }),
    onSuccess: () => { toast('État du client mis à jour'); queryClient.invalidateQueries({ queryKey: ['client', id] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const impersonate = useMutation({ mutationFn: (userId: number) => post(`/auth/impersonate/${userId}`), onSuccess: () => { queryClient.clear(); window.location.href = '/'; } });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans'), enabled: isStaff(me) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['client', id] });
  const removeUser = useMutation({ mutationFn: (uid: number) => api('DELETE', `/clients/${id}/users/${uid}`), onSuccess: () => { toast('Accès retiré'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const resetPw = useMutation({ mutationFn: (uid: number) => post(`/clients/${id}/users/${uid}/reset-password`), onSuccess: (r: any) => setCreated(r), onError: (e: any) => toast(e.message, 'error') });
  const changePlan = useMutation({ mutationFn: (plan_id: number) => api('PATCH', `/clients/${id}`, { plan_id }), onSuccess: () => { toast('Forfait modifié'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const c = q.data;
  const clientSites = (sites.data ?? []).filter((s: any) => s.client_id === id);
  return (
    <>
      <PageHeader title={<span className="flex items-center gap-3">{c.name} <Status value={c.status} /></span>}
        subtitle={isStaff(me) && plans.data ? (
          <span className="flex flex-wrap items-center gap-2">Forfait
            <select aria-label="Forfait" className="rounded-md border border-stone-200 bg-white px-1.5 py-0.5 text-sm" value={c.plan_id} disabled={changePlan.isPending}
              onChange={(e) => { const p = plans.data.find((x: any) => x.id === Number(e.target.value)); if (confirm(`Passer ${c.name} au forfait ${p.name} ?`)) changePlan.mutate(p.id); }}>
              {plans.data.map((p: any) => <option key={p.id} value={p.id}>{p.name} — {p.max_sites} sites, {p.memory_mb} Mo</option>)}
            </select> · {clientSites.length}/{c.max_sites} sites</span>
        ) : `Forfait ${c.plan_name} · ${clientSites.length}/${c.max_sites} sites`}
        actions={isStaff(me) && (c.status === 'active'
          ? <button className="btn-danger" onClick={() => { if (confirm('Suspendre ce client ? Ses sites seront arrêtés et ses accès coupés.')) status.mutate('suspended'); }}>Suspendre</button>
          : <button className="btn-primary" onClick={() => status.mutate('active')}>Réactiver</button>)} />
      {!isStaff(me) && me.clientRole === 'owner' && <ExportsPanel />}
      <h2 className="mb-2 text-sm font-semibold">Utilisateurs</h2>
      <div className="card mb-4 overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">Nom</th><th className="th">E-mail</th><th className="th">Rôle</th><th className="th" /></tr></thead>
        <tbody>{c.users.map((x: any) => (
          <tr key={x.id}>
            <td className="td">{x.name}</td><td className="td">{x.email}</td><td className="td">{x.client_role === 'owner' ? 'Propriétaire' : 'Collaborateur'}</td>
            <td className="td whitespace-nowrap text-right text-xs">
              {x.client_role === 'collaborator' && <button className="mr-3 text-brand-700 hover:underline" onClick={() => setPermFor(x)}>Droits par site</button>}
              {x.id !== me.id && <button className="mr-3 text-stone-600 hover:underline" onClick={() => { if (confirm(`Générer un nouveau mot de passe pour ${x.name} ? Ses sessions ouvertes seront fermées.`)) resetPw.mutate(x.id); }}>Nouveau mot de passe</button>}
              {isStaff(me) && <button className="mr-3 text-stone-600 hover:underline" onClick={() => impersonate.mutate(x.id)}>Se connecter en tant que</button>}
              {x.id !== me.id && <button className="text-red-700 hover:underline" onClick={() => { if (confirm(`Retirer l'accès de ${x.name} ?`)) removeUser.mutate(x.id); }}>Retirer</button>}
            </td>
          </tr>
        ))}</tbody>
      </table></div>
      {created && <div className="mb-4"><SecretOnce label={`Mot de passe de ${created.email} — à transmettre par un canal sûr`} value={created.initialPassword} /></div>}
      <form className="card flex flex-wrap items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); addUser.mutate(); }}>
        <div><label className="label">Nom</label><input className="input" value={u.name} onChange={(e) => setU({ ...u, name: e.target.value })} required /></div>
        <div><label className="label">E-mail</label><input className="input" type="email" value={u.email} onChange={(e) => setU({ ...u, email: e.target.value })} required /></div>
        <div><label className="label">Rôle</label><select className="input" value={u.client_role} onChange={(e) => setU({ ...u, client_role: e.target.value })}><option value="collaborator">Collaborateur</option><option value="owner">Propriétaire</option></select></div>
        <button className="btn-primary" disabled={addUser.isPending}>Inviter</button>
        <div className="w-full"><ErrorBox error={addUser.error} /></div>
      </form>
      <PermissionsModal user={permFor} sites={clientSites} clientId={id} onClose={() => setPermFor(null)} />
      {isStaff(me) && !c.parent_id && <ResellerSettings clientId={id} />}
    </>
  );
}

const PERM_LABELS: Record<string, string> = {
  view: 'Voir', control: 'Démarrer / arrêter', deploy: 'Déployer', settings: 'Configuration', files: 'Fichiers', ssh: 'SSH', logs: 'Journaux',
  'backups.read': 'Sauvegardes : voir et créer', 'backups.restore': 'Sauvegardes : restaurer', database: 'Base de données', 'access.manage': 'Gérer les comptes SFTP/SSH',
};
function PermissionsModal({ user, sites, clientId, onClose }: { user: any; sites: any[]; clientId: number; onClose: () => void }) {
  const toast = useToast();
  const [sel, setSel] = useState<Record<number, string[]>>({});
  const [dirty, setDirty] = useState(false);
  const current = useQuery({ queryKey: ['client', clientId, 'permissions'], queryFn: () => get(`/clients/${clientId}/permissions`), enabled: !!user });
  useEffect(() => {
    if (!user || !current.data) return;
    setSel(Object.fromEntries(current.data.filter((p: any) => p.user_id === user.id).map((p: any) => [p.site_id, p.permissions])));
    setDirty(false);
  }, [user, current.data]);
  const save = useMutation({
    mutationFn: async () => { for (const [siteId, permissions] of Object.entries(sel)) await api('PUT', `/sites/${siteId}/permissions/${user.id}`, { permissions }); },
    onSuccess: () => { toast('Droits enregistrés'); queryClient.invalidateQueries({ queryKey: ['client', clientId, 'permissions'] }); onClose(); },
  });
  if (!user) return null;
  return (
    <Modal open onClose={onClose} title={`Droits de ${user.name}`}>
      <div className="max-h-[60vh] space-y-4 overflow-auto">
        {sites.length === 0 && <Empty>Aucun site.</Empty>}
        {sites.map((s) => (
          <div key={s.id}>
            <div className="mb-1 text-sm font-medium">{s.name}</div>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(PERM_LABELS).map(([k, label]) => {
                const on = (sel[s.id] ?? []).includes(k);
                return <button key={k} type="button" onClick={() => { setDirty(true); setSel((x) => ({ ...x, [s.id]: on ? (x[s.id] ?? []).filter((p) => p !== k) : [...(x[s.id] ?? []), k] })); }}
                  className={`rounded-full border px-2 py-0.5 text-xs ${on ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-stone-200 text-stone-500'}`}>{label}</button>;
              })}
            </div>
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-stone-500">Sans aucun droit sur un site, le collaborateur ne le voit pas.</p>
      <ErrorBox error={save.error} />
      <div className="mt-3 flex justify-end gap-2"><button className="btn-ghost" onClick={onClose}>Annuler</button><button className="btn-primary" disabled={save.isPending || !dirty} onClick={() => save.mutate()}>Enregistrer</button></div>
    </Modal>
  );
}
