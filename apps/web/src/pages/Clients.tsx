import { useEffect, useState } from 'react';
import { Download, Store, Users } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { ExtensionSlot, useHasSlot } from '../extensions';
import { SectionTabs, type SectionTab } from '../components/SectionTabs';
import { ExportsPanel } from '../components/Exports';
import { t } from '../i18n';

export function ComplianceSetting() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['compliance-setting'], queryFn: () => get('/settings/compliance') });
  const set = useMutation({ mutationFn: (enabled: boolean) => api('PUT', '/settings/compliance', { enabled }), onSuccess: () => { toast(t('Setting saved')); queryClient.invalidateQueries({ queryKey: ['compliance-setting'] }); queryClient.invalidateQueries({ queryKey: ['me'] }); } });
  if (!q.data) return null;
  return (
    <section className="card max-w-3xl space-y-2 p-4" aria-labelledby="cmp-h">
      <h2 id="cmp-h" className="text-sm font-semibold">{t('Compliance and reports')}</h2>
      {q.data.locked ? <p className="text-sm text-stone-600">Toujours actifs dans l'édition cloud.</p> : <>
        <p className="text-sm text-stone-600">{t('Legal checks, public report form (/signaler) and report handling. On your own server, you are responsible for it: useful as soon as you host sites of third-party customers.')}</p>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={q.data.enabled} onChange={(e) => set.mutate(e.target.checked)} />{t('Turn on')}</label>
      </>}
    </section>
  );
}

export function ClientsPage() {
  const me = useMe();
  const q = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients') });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans') });
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<any>(null);
  const EMPTY = { name: '', plan_id: '', owner_name: '', owner_email: '' };
  const [f, setF] = useState(EMPTY);
  // The owner is optional; once started, both the name and the e-mail are needed.
  const withOwner = !!(f.owner_name.trim() || f.owner_email.trim());
  const m = useMutation({
    mutationFn: () => post('/clients', { name: f.name, plan_id: Number(f.plan_id), ...(withOwner ? { owner: { name: f.owner_name, email: f.owner_email } } : {}) }),
    onSuccess: (r) => { setCreated(r); setOpen(false); setF(EMPTY); queryClient.invalidateQueries({ queryKey: ['clients'] }); },
  });
  return (
    <>
      <PageHeader title={t('Customers')} subtitle={t('Each customer only sees their own sites.')} actions={<button className="btn-primary" onClick={() => setOpen(true)}>Nouveau client</button>} />
      {created && !created.owner && <div className="card mb-4 space-y-1 p-4 text-sm"><div>{t('Customer {name} created, without an owner.', { name: created.client.name })}</div>
        <p className="text-stone-600">{t('You can already create its sites. To give it access to the panel, invite an owner from its page.')}{' '}<Link className="text-brand-700 hover:underline" to={`/clients/${created.client.id}`}>{t('Open the customer')}</Link></p></div>}
      {created?.owner && <div className="card mb-4 space-y-2 p-4"><div className="text-sm">{t('Customer')}{' '}<b>{created.client.name}</b> créé. Propriétaire : {created.owner.email}. Une invitation lui a été envoyée.</div><SecretOnce label={t('Initial password')} value={created.initialPassword} /></div>}
      {!q.data ? <Loading error={q.error} /> : q.data.length === 0 ? <Empty>Aucun client.</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">{t('Customer')}</th><th className="th">Revendeur</th><th className="th">Forfait</th><th className="th">Sites</th><th className="th">{t('State')}</th><th className="th">{t('Created on')}</th></tr></thead>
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
      <ExtensionSlot name="clients.list.after" />
      <Modal open={open} onClose={() => setOpen(false)} title="Nouveau client">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
          <div><label className="label">{t('Customer name')}</label><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></div>
          <div><label className="label">Forfait</label>
            <select className="input" value={f.plan_id} onChange={(e) => setF({ ...f, plan_id: e.target.value })} required>
              <option value="">Choisir…</option>
              {plans.data?.map((p: any) => <option key={p.id} value={p.id}>{p.name} — {p.max_sites} sites, {p.memory_mb} Mo, PHP ≤ {p.php_memory_max}</option>)}
            </select>
          </div>
          <fieldset aria-describedby="owner-hint">
            <legend className="label">{t('Owner (optional)')}</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <input className="input" aria-label={t('Owner: name')} placeholder={t('Name')} value={f.owner_name} onChange={(e) => setF({ ...f, owner_name: e.target.value })} required={withOwner} />
              <input className="input" aria-label={t('Owner: e-mail')} placeholder="E-mail" type="email" value={f.owner_email} onChange={(e) => setF({ ...f, owner_email: e.target.value })} required={withOwner} />
            </div>
            <p id="owner-hint" className="mt-1 text-xs text-stone-500">{t('Receives an invitation to sign in to the panel. You can add one later.')}</p>
          </fieldset>
          <ErrorBox error={m.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button><button className="btn-primary" disabled={m.isPending}>{t('Create')}</button></div>
        </form>
      </Modal>
    </>
  );
}

export function ClientPage() {
  const { id: param, tab = '' } = useParams();
  const id = Number(param);
  const resaleSlot = useHasSlot('client.resale');
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['client', id], queryFn: () => get(`/clients/${id}`) });
  const sites = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const [created, setCreated] = useState<any>(null);
  // No role chosen yet: the first user of a customer without an owner is its owner, the next ones are collaborators.
  const [u, setU] = useState({ name: '', email: '', client_role: '' });
  const noOwner = !!q.data && !q.data.users.some((x: any) => x.client_role === 'owner');
  const newRole = u.client_role || (noOwner ? 'owner' : 'collaborator');
  const [permFor, setPermFor] = useState<any>(null);
  const addUser = useMutation({ mutationFn: () => post(`/clients/${id}/users`, { ...u, client_role: newRole }), onSuccess: (r) => { setCreated(r); setU({ name: '', email: '', client_role: '' }); queryClient.invalidateQueries({ queryKey: ['client', id] }); } });
  const status = useMutation({
    mutationFn: (s: 'active' | 'suspended') => post(`/clients/${id}/status`, { status: s, reason: prompt(t('Reason (sent to the customer):')) || t('Not specified') }),
    onSuccess: () => { toast(t('Customer state updated')); queryClient.invalidateQueries({ queryKey: ['client', id] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const impersonate = useMutation({ mutationFn: (userId: number) => post(`/auth/impersonate/${userId}`), onSuccess: () => { queryClient.clear(); window.location.href = '/'; } });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans'), enabled: isStaff(me) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['client', id] });
  const removeUser = useMutation({ mutationFn: (uid: number) => api('DELETE', `/clients/${id}/users/${uid}`), onSuccess: () => { toast(t('Access removed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const resetPw = useMutation({ mutationFn: (uid: number) => post(`/clients/${id}/users/${uid}/reset-password`), onSuccess: (r: any) => setCreated(r), onError: (e: any) => toast(e.message, 'error') });
  const changePlan = useMutation({ mutationFn: (plan_id: number) => api('PATCH', `/clients/${id}`, { plan_id }), onSuccess: () => { toast(t('Plan changed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const c = q.data;
  const clientSites = (sites.data ?? []).filter((s: any) => s.client_id === id);
  const base = `/clients/${id}`;
  const tabs: SectionTab[] = [
    { key: '', label: t('Users'), to: base, icon: Users },
    // One level of resale: a reseller's own client cannot become one.
    ...(isStaff(me) && resaleSlot && !c.parent_id ? [{ key: 'resale', label: t('Resale'), to: `${base}/resale`, icon: Store }] : []),
    ...(!isStaff(me) && me.clientRole === 'owner' ? [{ key: 'exports', label: t('Data export'), to: `${base}/exports`, icon: Download }] : []),
  ];
  const active = tabs.some((x) => x.key === tab) ? tab : '';
  return (
    <>
      <PageHeader title={<span className="flex items-center gap-3">{c.name} <Status value={c.status} /></span>}
        subtitle={isStaff(me) && plans.data ? (
          <span className="flex flex-wrap items-center gap-2">Forfait
            <select aria-label="Forfait" className="rounded-md border border-stone-200 bg-surface px-1.5 py-0.5 text-sm" value={c.plan_id} disabled={changePlan.isPending}
              onChange={(e) => { const p = plans.data.find((x: any) => x.id === Number(e.target.value)); if (confirm(t('Move {name} to the {name2} plan?', { name: c.name, name2: p.name }))) changePlan.mutate(p.id); }}>
              {plans.data.map((p: any) => <option key={p.id} value={p.id}>{p.name} — {p.max_sites} sites, {p.memory_mb} Mo</option>)}
            </select> · {clientSites.length}/{c.max_sites} sites</span>
        ) : `Forfait ${c.plan_name} · ${clientSites.length}/${c.max_sites} sites`}
        actions={isStaff(me) && (c.status === 'active'
          ? <button className="btn-danger" onClick={() => { if (confirm(t('Suspend this customer? Their sites will be stopped and their access cut.'))) status.mutate('suspended'); }}>{t('Suspend')}</button>
          : <button className="btn-primary" onClick={() => status.mutate('active')}>{t('Reactivate')}</button>)} />
      {tabs.length > 1 && <SectionTabs tabs={tabs} active={active} />}
      {active === 'exports' && <ExportsPanel />}
      {active === 'resale' && <ExtensionSlot name="client.resale" clientId={id} client={c} />}
      {!active && <>
      {noOwner && <p className="card mb-4 p-4 text-sm text-stone-600">{t('This customer has no owner yet: nobody can sign in to manage it. Invite one below when you need to.')}</p>}
      {c.users.length > 0 && <div className="card mb-4 overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">{t('Name')}</th><th className="th">E-mail</th><th className="th">{t('Role')}</th><th className="th" /></tr></thead>
        <tbody>{c.users.map((x: any) => (
          <tr key={x.id}>
            <td className="td">{x.name}</td><td className="td">{x.email}</td><td className="td">{x.client_role === 'owner' ? t('Owner') : 'Collaborateur'}</td>
            <td className="td whitespace-nowrap text-right text-xs">
              {x.client_role === 'collaborator' && <button className="mr-3 text-brand-700 hover:underline" onClick={() => setPermFor(x)}>{t('Rights per site')}</button>}
              {x.id !== me.id && <button className="mr-3 text-stone-600 hover:underline" onClick={() => { if (confirm(t('Generate a new password for {name}? Their open sessions will be closed.', { name: x.name }))) resetPw.mutate(x.id); }}>{t('New password')}</button>}
              {isStaff(me) && <button className="mr-3 text-stone-600 hover:underline" onClick={() => impersonate.mutate(x.id)}>{t('Sign in as')}</button>}
              {x.id !== me.id && <button className="text-red-700 hover:underline" onClick={() => { if (confirm(t('Remove the access of {name}?', { name: x.name }))) removeUser.mutate(x.id); }}>{t('Remove')}</button>}
            </td>
          </tr>
        ))}</tbody>
      </table></div>}
      {created && <div className="mb-4"><SecretOnce label={t('Password of {email}: send it through a safe channel', { email: created.email })} value={created.initialPassword} /></div>}
      <form className="card flex flex-wrap items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); addUser.mutate(); }}>
        <div><label className="label">{t('Name')}</label><input className="input" aria-label={t('Name')} value={u.name} onChange={(e) => setU({ ...u, name: e.target.value })} required /></div>
        <div><label className="label">E-mail</label><input className="input" aria-label="E-mail" type="email" value={u.email} onChange={(e) => setU({ ...u, email: e.target.value })} required /></div>
        <div><label className="label">{t('Role')}</label><select className="input" aria-label={t('Role')} value={newRole} onChange={(e) => setU({ ...u, client_role: e.target.value })}><option value="collaborator">Collaborateur</option><option value="owner">{t('Owner')}</option></select></div>
        <button className="btn-primary" disabled={addUser.isPending}>{t('Invite')}</button>
        <div className="w-full"><ErrorBox error={addUser.error} /></div>
      </form>
      </>}
      <PermissionsModal user={permFor} sites={clientSites} clientId={id} onClose={() => setPermFor(null)} />
      {!active && <ExtensionSlot name="client.detail.after" clientId={id} client={c} />}
    </>
  );
}

export const PERM_LABELS: Record<string, string> = {
  view: 'Voir', control: t('Start / stop'), deploy: t('Deploy'), settings: 'Configuration', files: 'Fichiers', ssh: 'SSH', logs: 'Journaux',
  'backups.read': t('Backups: view and create'), 'backups.restore': 'Sauvegardes : restaurer', database: t('Database'), 'access.manage': t('Manage SFTP/SSH accounts'),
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
    onSuccess: () => { toast(t('Rights saved')); queryClient.invalidateQueries({ queryKey: ['client', clientId, 'permissions'] }); onClose(); },
  });
  if (!user) return null;
  return (
    <Modal open onClose={onClose} title={t('Rights of {name}', { name: user.name })}>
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
      <p className="mt-3 text-xs text-stone-500">{t('Without any right on a site, the collaborator does not see it.')}</p>
      <ErrorBox error={save.error} />
      <div className="mt-3 flex justify-end gap-2"><button className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-primary" disabled={save.isPending || !dirty} onClick={() => save.mutate()}>{t('Save')}</button></div>
    </Modal>
  );
}
