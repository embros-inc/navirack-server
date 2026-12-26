import { useEffect, useState } from 'react';
import { Download, Lock, Store, Users } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { ShowMore, useDebounced, usePages } from '../components/Paged';
import { ExtensionSlot, useHasSlot } from '../extensions';
import { SectionTabs, type SectionTab } from '../components/SectionTabs';
import { ExportsPanel } from '../components/Exports';
import { t } from '../i18n';
import { AccessModal, AccessPicker, accessBody, presetLabel, SupportSessionModal, type AccessValue } from '../components/MemberAccess';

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
  const [filter, setFilter] = useState('');
  const dq = useDebounced(filter.trim(), 200);
  const q = usePages(['clients', 'page'], '/clients', { q: dq });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans') });
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<any>(null);
  const EMPTY = { name: '', plan_id: '', owner_name: '', owner_email: '', private: false };
  const [f, setF] = useState(EMPTY);
  // The owner is optional; once started, both the name and the e-mail are needed.
  const withOwner = !!(f.owner_name.trim() || f.owner_email.trim());
  const m = useMutation({
    mutationFn: () => post('/clients', { name: f.name, plan_id: Number(f.plan_id), private: withOwner && f.private, ...(withOwner ? { owner: { name: f.owner_name, email: f.owner_email } } : {}) }),
    onSuccess: (r) => { setCreated(r); setOpen(false); setF(EMPTY); queryClient.invalidateQueries({ queryKey: ['clients'] }); },
  });
  return (
    <>
      <PageHeader title={t('Customers')} subtitle={t('Each customer only sees their own sites.')} actions={<button className="btn-primary" onClick={() => setOpen(true)}>Nouveau client</button>} />
      {created && !created.owner && <div className="card mb-4 space-y-1 p-4 text-sm"><div>{t('Customer {name} created, without an owner.', { name: created.client.name })}</div>
        <p className="text-stone-600">{t('You can already create its sites. To give it access to the panel, invite an owner from its page.')}{' '}<Link className="text-brand-700 hover:underline" to={`/clients/${created.client.id}`}>{t('Open the customer')}</Link></p></div>}
      {created?.owner && <div className="card mb-4 space-y-2 p-4"><div className="text-sm">{t('Customer')}{' '}<b>{created.client.name}</b> créé. Propriétaire : {created.owner.email}. Une invitation lui a été envoyée.</div>
        {created.initialPassword ? <SecretOnce label={t('Initial password')} value={created.initialPassword} /> : <p className="text-sm text-stone-600">{t('Private customer: the owner chooses their password from the invitation, the team never sees it.')}</p>}</div>}
      <input className="input mb-4 max-w-xs" placeholder={t('Search a customer…')} aria-label={t('Search a customer…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
      {!q.items ? <Loading error={q.error} /> : q.items.length === 0 ? <Empty>Aucun client.</Empty> : (<>
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">{t('Customer')}</th><th className="th">Revendeur</th><th className="th">Forfait</th><th className="th">Sites</th><th className="th">{t('State')}</th><th className="th">{t('Created on')}</th></tr></thead>
          <tbody>{q.items.map((c: any) => (
            <tr key={c.id} className="hover:bg-stone-50">
              <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/clients/${c.id}`}>{c.name}</Link>{c.is_reseller && <span className="ml-2 rounded bg-brand-50 px-1.5 py-0.5 text-[11px] text-brand-700">revendeur · {c.sub_clients} client(s)</span>}{c.private && <PrivateBadge />}</td>
              <td className="td text-stone-600">{c.parent_name ?? '—'}</td>
              <td className="td">{c.plan_name}</td><td className="td tabular-nums">{c.sites}</td>
              <td className="td"><Status value={c.status} /></td><td className="td text-stone-500">{fmtDate(c.created_at)}</td>
            </tr>
          ))}</tbody>
        </table></div>
        <ShowMore q={q} />
      </>)}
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
          <label className="flex items-start gap-2 rounded-lg border border-stone-200 p-3 text-sm">
            <input type="checkbox" className="mt-0.5" checked={withOwner && f.private} disabled={!withOwner} onChange={(e) => setF({ ...f, private: e.target.checked })} />
            <span><span className="font-medium">{t('Private customer')}</span><span className="block text-stone-600">{t('The team keeps the account (plan, state, usage) but never sees its sites, files, logs, databases or backups, and cannot sign in as its users. Only the customer can lift it.')}{!withOwner && <> {t('Requires an owner.')}</>}</span></span>
          </label>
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
  const sites = useQuery<any[]>({ queryKey: ['sites', 'names', id], queryFn: () => get(`/sites?fields=name&client_id=${id}`) });
  const [created, setCreated] = useState<any>(null);
  // No role chosen yet: the first user of a customer without an owner is its owner, the next ones are collaborators.
  const [u, setU] = useState({ name: '', email: '', client_role: '' });
  const noOwner = !!q.data && !q.data.users.some((x: any) => x.client_role === 'owner');
  const newRole = u.client_role || (noOwner ? 'owner' : 'collaborator');
  const NEW_ACCESS: AccessValue = { preset: 'read', all_sites: true, site_ids: [], mail: false };
  const [newAccess, setNewAccess] = useState<AccessValue>(NEW_ACCESS);
  const [permFor, setPermFor] = useState<any>(null);
  const [accessFor, setAccessFor] = useState<any>(null);
  const [supportFor, setSupportFor] = useState<any>(null);
  const perms = useQuery({ queryKey: ['client', id, 'permissions'], queryFn: () => get(`/clients/${id}/permissions`), enabled: !!accessFor });
  const addUser = useMutation({
    mutationFn: () => post(`/clients/${id}/users`, { ...u, client_role: newRole, ...(newRole === 'collaborator' ? { access: accessBody(newAccess) } : {}) }),
    onSuccess: (r) => { setCreated(r); setU({ name: '', email: '', client_role: '' }); setNewAccess(NEW_ACCESS); queryClient.invalidateQueries({ queryKey: ['client', id] }); },
  });
  const status = useMutation({
    mutationFn: (s: 'active' | 'suspended') => post(`/clients/${id}/status`, { status: s, reason: prompt(t('Reason (sent to the customer):')) || t('Not specified') }),
    onSuccess: () => { toast(t('Customer state updated')); queryClient.invalidateQueries({ queryKey: ['client', id] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans'), enabled: isStaff(me) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['client', id] });
  const removeUser = useMutation({ mutationFn: (uid: number) => api('DELETE', `/clients/${id}/users/${uid}`), onSuccess: () => { toast(t('Access removed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const resetPw = useMutation({ mutationFn: (uid: number) => post(`/clients/${id}/users/${uid}/reset-password`), onSuccess: (r: any) => setCreated(r), onError: (e: any) => toast(e.message, 'error') });
  const changePlan = useMutation({ mutationFn: (plan_id: number) => api('PATCH', `/clients/${id}`, { plan_id }), onSuccess: () => { toast(t('Plan changed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const c = q.data;
  const clientSites = sites.data ?? [];
  // Private customer seen by the team: the account only (plan, state, users' names to reach them), no management.
  const sealed = isStaff(me) && c.private && me.clientId !== id;
  const ownerHere = !isStaff(me) && me.clientRole === 'owner';
  const base = `/clients/${id}`;
  const tabs: SectionTab[] = [
    { key: '', label: t('Users'), to: base, icon: Users },
    // One level of resale: a reseller's own client cannot become one.
    ...(isStaff(me) && resaleSlot && !c.parent_id ? [{ key: 'resale', label: t('Resale'), to: `${base}/resale`, icon: Store }] : []),
    ...(!sealed && (isStaff(me) || (ownerHere && !me.impersonatorId)) ? [{ key: 'privacy', label: t('Privacy'), to: `${base}/privacy`, icon: Lock }] : []),
    ...(ownerHere ? [{ key: 'exports', label: t('Data export'), to: `${base}/exports`, icon: Download }] : []),
  ];
  const active = tabs.some((x) => x.key === tab) ? tab : '';
  const siteCount = sealed ? c.sites_count ?? '—' : clientSites.length;
  return (
    <>
      <PageHeader title={<span className="flex items-center gap-3">{c.name} <Status value={c.status} />{c.private && <PrivateBadge />}</span>}
        subtitle={isStaff(me) && plans.data ? (
          <span className="flex flex-wrap items-center gap-2">Forfait
            <select aria-label="Forfait" className="rounded-md border border-stone-200 bg-surface px-1.5 py-0.5 text-sm" value={c.plan_id} disabled={changePlan.isPending}
              onChange={(e) => { const p = plans.data.find((x: any) => x.id === Number(e.target.value)); if (confirm(t('Move {name} to the {name2} plan?', { name: c.name, name2: p.name }))) changePlan.mutate(p.id); }}>
              {plans.data.map((p: any) => <option key={p.id} value={p.id}>{p.name} — {p.max_sites} sites, {p.memory_mb} Mo</option>)}
            </select> · {siteCount}/{c.max_sites} sites</span>
        ) : `Forfait ${c.plan_name} · ${siteCount}/${c.max_sites} sites`}
        actions={isStaff(me) && (c.status === 'active'
          ? <button className="btn-danger" onClick={() => { if (confirm(t('Suspend this customer? Their sites will be stopped and their access cut.'))) status.mutate('suspended'); }}>{t('Suspend')}</button>
          : <button className="btn-primary" onClick={() => status.mutate('active')}>{t('Reactivate')}</button>)} />
      {tabs.length > 1 && <SectionTabs tabs={tabs} active={active} />}
      {active === 'exports' && <ExportsPanel />}
      {active === 'resale' && <ExtensionSlot name="client.resale" clientId={id} client={c} />}
      {/* A private customer's notice explains what is missing: it stays in sight on the users too. */}
      {(active === 'privacy' || (sealed && !active)) && <PrivacyCard client={c} sealed={sealed} canLift={ownerHere && !me.impersonatorId} />}
      {!active && <>
      {noOwner && <p className="card mb-4 p-4 text-sm text-stone-600">{t('This customer has no owner yet: nobody can sign in to manage it. Invite one below when you need to.')}</p>}
      {c.users.length > 0 && <div className="card mb-4 overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">{t('Name')}</th><th className="th">E-mail</th><th className="th">{t('Role')}</th><th className="th" /></tr></thead>
        <tbody>{c.users.map((x: any) => (
          <tr key={x.id}>
            <td className="td">{x.name}</td><td className="td">{x.email}</td><td className="td">{x.client_role === 'owner' ? t('Owner') : <>{t('Collaborator')}{presetLabel(x.member_preset) && <span className="ml-1.5 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] text-stone-700">{presetLabel(x.member_preset)}{x.all_sites ? ` · ${t('all sites')}` : ''}{x.mail_access && x.member_preset !== 'mail' ? ` · ${t('mail')}` : ''}</span>}</>}</td>
            <td className="td whitespace-nowrap text-right text-xs">
              {!sealed && x.client_role === 'collaborator' && <button className="mr-3 text-brand-700 hover:underline" onClick={() => setAccessFor(x)}>{t('Access')}</button>}
              {!sealed && x.client_role === 'collaborator' && <button className="mr-3 text-stone-600 hover:underline" onClick={() => setPermFor(x)}>{t('Rights per site')}</button>}
              {!sealed && x.id !== me.id && <button className="mr-3 text-stone-600 hover:underline" onClick={() => { if (confirm(t('Generate a new password for {name}? Their open sessions will be closed.', { name: x.name }))) resetPw.mutate(x.id); }}>{t('New password')}</button>}
              {isStaff(me) && !sealed && <button className="mr-3 text-stone-600 hover:underline" onClick={() => setSupportFor(x)}>{t('Sign in as')}</button>}
              {!sealed && x.id !== me.id && <button className="text-red-700 hover:underline" onClick={() => { if (confirm(t('Remove the access of {name}?', { name: x.name }))) removeUser.mutate(x.id); }}>{t('Remove')}</button>}
            </td>
          </tr>
        ))}</tbody>
      </table></div>}
      {created && <div className="mb-4"><SecretOnce label={t('Password of {email}: send it through a safe channel', { email: created.email })} value={created.initialPassword} /></div>}
      {!sealed && <form className="card flex flex-wrap items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); addUser.mutate(); }}>
        <div><label className="label">{t('Name')}</label><input className="input" aria-label={t('Name')} value={u.name} onChange={(e) => setU({ ...u, name: e.target.value })} required /></div>
        <div><label className="label">E-mail</label><input className="input" aria-label="E-mail" type="email" value={u.email} onChange={(e) => setU({ ...u, email: e.target.value })} required /></div>
        <div><label className="label">{t('Role')}</label><select className="input" aria-label={t('Role')} value={newRole} onChange={(e) => setU({ ...u, client_role: e.target.value })}><option value="collaborator">Collaborateur</option><option value="owner">{t('Owner')}</option></select></div>
        {newRole === 'collaborator' && <div className="w-full"><AccessPicker value={newAccess} onChange={setNewAccess} sites={clientSites} /></div>}
        <button className="btn-primary" disabled={addUser.isPending}>{t('Invite')}</button>
        <div className="w-full"><ErrorBox error={addUser.error} /></div>
      </form>}
      </>}
      <PermissionsModal user={permFor} sites={clientSites} clientId={id} onClose={() => setPermFor(null)} />
      <AccessModal user={accessFor} clientId={id} sites={clientSites} current={perms.data ?? []} onClose={() => setAccessFor(null)} onCustom={() => { setPermFor(accessFor); setAccessFor(null); }} />
      <SupportSessionModal user={supportFor} onClose={() => setSupportFor(null)} />
      {!active && <ExtensionSlot name="client.detail.after" clientId={id} client={c} />}
    </>
  );
}

function PrivateBadge() {
  return <span className="ml-2 inline-flex items-center gap-1 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] font-medium text-stone-700" title={t('Private customer')}><Lock className="h-3 w-3" aria-hidden />{t('private')}</span>;
}

/** Private mode: the owner turns it on or off; the team can only turn it on (and then sees the account only). */
function PrivacyCard({ client, sealed, canLift }: { client: any; sealed: boolean; canLift: boolean }) {
  const me = useMe();
  const toast = useToast();
  const noOwner = !client.users.some((x: any) => x.client_role === 'owner');
  const set = useMutation({
    mutationFn: (enabled: boolean) => api('PUT', `/clients/${client.id}/private`, { enabled }),
    onSuccess: (r: any) => { toast(r.private ? t('Private mode on') : t('Private mode off')); queryClient.invalidateQueries({ queryKey: ['client', client.id] }); queryClient.invalidateQueries({ queryKey: ['clients'] }); queryClient.invalidateQueries({ queryKey: ['sites'] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (sealed) return (
    <section className="card mb-6 flex gap-3 p-4" aria-labelledby="priv-h">
      <Lock className="mt-0.5 h-5 w-5 shrink-0 text-stone-500" aria-hidden />
      <div className="text-sm">
        <h2 id="priv-h" className="font-semibold">{t('Private customer')}</h2>
        <p className="mt-1 text-stone-600">{t('Its sites, services, files, logs, databases, mailboxes and backups are not shown to the team, and nobody can sign in as its users. You keep its plan, its state and its usage. Only an owner of the account can lift this mode.')}</p>
        {client.private_since && <p className="mt-1 text-xs text-stone-500">{t('Private since {date}', { date: fmtDate(client.private_since) })}</p>}
      </div>
    </section>
  );
  if (isStaff(me) && me.clientId !== client.id) return (
    <section className="card mb-6 flex flex-wrap items-center justify-between gap-3 p-4">
      <p className="text-sm text-stone-600">{t('Private mode hides this customer\'s resources from the team. Once on, only the customer can turn it off.')}</p>
      <button className="btn-ghost" disabled={set.isPending || noOwner} title={noOwner ? t('Requires an owner.') : undefined} onClick={() => { if (confirm(t('Make {name} private? You will no longer see its sites, and only the customer can undo it.', { name: client.name }))) set.mutate(true); }}>{t('Make private')}</button>
    </section>
  );
  if (!canLift) return null;
  return (
    <section className="card mb-6 space-y-2 p-4" aria-labelledby="priv-h">
      <h2 id="priv-h" className="flex items-center gap-2 text-sm font-semibold"><Lock className="h-4 w-4" aria-hidden />{t('Privacy')}</h2>
      <p className="text-sm text-stone-600">{t('In private mode, your host\'s team no longer sees your sites, services, files, logs, databases, mailboxes or backups, and cannot sign in as you. It still sees your account, plan and usage, and can suspend it. You manage everything yourself.')}</p>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!client.private} disabled={set.isPending}
        onChange={(e) => { if (e.target.checked || confirm(t('Turn off private mode? The team will see your resources again.'))) set.mutate(e.target.checked); }} />{t('Private mode')}</label>
      <p className="text-xs text-stone-500">{t('A limit to know: whoever runs the server itself can still read its disks. Private mode closes the panel, not the machine.')}</p>
    </section>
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
    onSuccess: () => { toast(t('Rights saved')); queryClient.invalidateQueries({ queryKey: ['client', clientId] }); onClose(); },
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
