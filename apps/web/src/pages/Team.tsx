import { useState } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Avatar } from '../components/Avatar';
import { ErrorBox, fmtDate, Loading, Modal, PageHeader, useToast } from '../components/ui';
import { t } from '../i18n';

const ROLE_LABEL: Record<string, string> = { superadmin: t('Administrator'), technician: t('Technician') };
const ROLE_HELP: Record<string, string> = {
  superadmin: t('Every right: customers, plans, servers, security, updates and the team.'),
  technician: t('Daily work on customers, sites and servers. No plans, platform security, server terminal or team management.'),
};

/** The hosting team: administrators and technicians. Administrators invite, change and remove members. */
export function TeamPage() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['team'], queryFn: () => get('/team') });
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ name: '', email: '', role: 'technician' });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['team'] });
  const add = useMutation({
    mutationFn: () => post('/team', f),
    onSuccess: (r: any) => { toast(r.existing_account ? t('{email} already had a customer account: they now reach the administration with it', { email: r.email }) : t('Invitation sent to {email}', { email: r.email })); setOpen(false); setF({ name: '', email: '', role: 'technician' }); refresh(); },
  });
  const update = useMutation({
    mutationFn: ({ id, ...b }: { id: number; role?: string; disabled?: boolean }) => api('PATCH', `/team/${id}`, b),
    onSuccess: () => { toast(t('Team updated')); refresh(); }, onError: (e: any) => toast(e.message, 'error'),
  });
  const resend = useMutation({ mutationFn: (id: number) => post(`/team/${id}/invitation`), onSuccess: () => toast(t('Invitation sent again')), onError: (e: any) => toast(e.message, 'error') });
  const remove = useMutation({ mutationFn: (id: number) => api('DELETE', `/team/${id}`), onSuccess: () => { toast(t('Member removed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const { members, can_manage: canManage, require2fa } = q.data;
  return (
    <>
      <PageHeader title={t('Team')} subtitle={t('The people who run this panel. Each one signs in with their own account, and every action is in the audit log.')}
        actions={canManage && <button className="btn-primary" onClick={() => setOpen(true)}>{t('Add a member')}</button>} />
      <div className="card overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">{t('Name')}</th><th className="th">{t('Role')}</th><th className="th">{t('Second factor')}</th><th className="th">{t('Last sign-in')}</th><th className="th" /></tr></thead>
        <tbody>{members.map((m: any) => (
          <tr key={m.id} className={m.disabled ? 'opacity-60' : ''}>
            <td className="td">
              <div className="flex items-start gap-3"><Avatar name={m.name} email={m.email} quiet={!m.me} /><div className="min-w-0">
              <div className="font-medium">{m.name}{m.me && <span className="ml-2 text-xs font-normal text-stone-500">({t('you')})</span>}</div>
              <div className="text-xs text-stone-500">{m.email}{m.invited_by && <> · {t('added by {name}', { name: m.invited_by })}</>}</div>
              {m.customer_name && <div className="mt-0.5 text-xs text-stone-500">{t('Also a customer: {name}', { name: m.customer_name })}</div>}
              {!m.security_email && <div className="mt-0.5 text-xs text-amber-800">{t('Security e-mails off')}</div>}
              </div></div>
            </td>
            <td className="td">
              {canManage && !m.me
                ? <select aria-label={t('Role of {name}', { name: m.name })} className="rounded-md border border-stone-200 bg-surface px-1.5 py-0.5 text-sm" value={m.role} disabled={update.isPending}
                    onChange={(e) => update.mutate({ id: m.id, role: e.target.value })}>
                    <option value="superadmin">{ROLE_LABEL.superadmin}</option><option value="technician">{ROLE_LABEL.technician}</option>
                  </select>
                : ROLE_LABEL[m.role]}
              {m.disabled && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] text-stone-600">{t('disabled')}</span>}
            </td>
            <td className="td text-sm">{m.mfa
              ? <span className="inline-flex items-center gap-1 text-emerald-700"><ShieldCheck className="h-4 w-4" aria-hidden />{t('On')}</span>
              : <span className="inline-flex items-center gap-1 text-amber-700"><ShieldAlert className="h-4 w-4" aria-hidden />{require2fa ? t('To set up at first sign-in') : t('Off')}</span>}</td>
            <td className="td text-sm text-stone-500">{m.invitation_pending && !m.last_seen_at ? t('Invitation pending') : fmtDate(m.last_seen_at)}</td>
            <td className="td whitespace-nowrap text-right text-xs">
              {canManage && !m.me && <>
                {m.invitation_pending && !m.disabled && !m.customer_name && <button className="mr-3 text-brand-700 hover:underline" onClick={() => resend.mutate(m.id)}>{t('Send the invitation again')}</button>}
                {!m.customer_name && <button className="mr-3 text-stone-600 hover:underline" onClick={() => { if (m.disabled || confirm(t('Disable {name}? Their sessions end now.', { name: m.name }))) update.mutate({ id: m.id, disabled: !m.disabled }); }}>{m.disabled ? t('Enable') : t('Disable')}</button>}
                <button className="text-red-700 hover:underline" onClick={() => { if (confirm(m.customer_name ? t('Remove {name} from the team? Their customer account stays.', { name: m.name }) : t('Remove {name} from the team? Their past actions stay in the audit log.', { name: m.name }))) remove.mutate(m.id); }}>{t('Remove')}</button>
              </>}
            </td>
          </tr>
        ))}</tbody>
      </table></div>
      {!canManage && <p className="mt-3 text-sm text-stone-500">{t('Only an administrator can change the team.')}</p>}
      <Modal open={open} onClose={() => setOpen(false)} title={t('Add a member')}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="tm-name">{t('Name')}</label><input id="tm-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required minLength={2} /></div>
            <div><label className="label" htmlFor="tm-email">E-mail</label><input id="tm-email" className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required /></div>
          </div>
          <fieldset className="space-y-2">
            <legend className="label">{t('Role')}</legend>
            {(['technician', 'superadmin'] as const).map((r) => (
              <label key={r} className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm ${f.role === r ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
                <input type="radio" name="tm-role" className="mt-0.5" checked={f.role === r} onChange={() => setF({ ...f, role: r })} />
                <span><span className="font-medium">{ROLE_LABEL[r]}</span><span className="block text-stone-600">{ROLE_HELP[r]}</span></span>
              </label>
            ))}
          </fieldset>
          <p className="text-xs text-stone-500">{t('They receive an e-mail to choose their password (link valid 48 h). Nobody else ever sees it.')} {t('If the address already belongs to a customer, they keep their account and switch between the two spaces from their menu.')}</p>
          <ErrorBox error={add.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button><button className="btn-primary" disabled={add.isPending}>{t('Send the invitation')}</button></div>
        </form>
      </Modal>
    </>
  );
}
