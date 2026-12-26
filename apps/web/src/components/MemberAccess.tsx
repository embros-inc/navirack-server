/**
 * Sub-accounts: the access of a collaborator in one dialog (role preset, every site or some, mail), and the dialog a
 * team member fills before signing in as a customer (reason, read-only).
 */
import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Eye, FolderOpen, Mail, Rocket, SlidersHorizontal, Wrench } from 'lucide-react';
import { api, post, queryClient } from '../api';
import { ErrorBox, Modal, useToast } from './ui';
import { t } from '../i18n';

export type Preset = 'read' | 'deploy' | 'files' | 'mail' | 'developer' | 'custom';
export interface AccessValue { preset: Preset; all_sites: boolean; site_ids: number[]; mail: boolean }

export const PRESETS: { id: Preset; label: string; hint: string; icon: typeof Eye; mail: boolean }[] = [
  { id: 'read', label: t('Read only'), hint: t('Sees the sites, their logs and backups. Changes nothing.'), icon: Eye, mail: false },
  { id: 'deploy', label: t('Deployment'), hint: t('Deploys, starts and stops the sites. No files, no settings.'), icon: Rocket, mail: false },
  { id: 'files', label: t('Files'), hint: t('Reads and edits the files of the sites (file manager, SFTP).'), icon: FolderOpen, mail: false },
  { id: 'mail', label: t('Mail'), hint: t('Manages mail domains and mailboxes only. Sees no site.'), icon: Mail, mail: true },
  { id: 'developer', label: t('Developer'), hint: t('Everything on the sites (deploy, settings, files, SSH, database, restore), except SFTP accounts.'), icon: Wrench, mail: false },
  { id: 'custom', label: t('Custom'), hint: t('Rights chosen site by site.'), icon: SlidersHorizontal, mail: false },
];

export const presetLabel = (p: string | null | undefined) => PRESETS.find((x) => x.id === p)?.label ?? null;

/** Picker shared by the invitation form and the access dialog. */
export function AccessPicker({ value, onChange, sites }: { value: AccessValue; onChange: (v: AccessValue) => void; sites: { id: number; name: string }[] }) {
  const set = (patch: Partial<AccessValue>) => onChange({ ...value, ...patch });
  const siteRights = value.preset !== 'mail' && value.preset !== 'custom';
  return (
    <div className="space-y-4">
      <fieldset>
        <legend className="label">{t('Role')}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {PRESETS.filter((p) => p.id !== 'custom' || value.preset === 'custom').map((p) => {
            const on = value.preset === p.id;
            return (
              <label key={p.id} className={`flex cursor-pointer gap-2.5 rounded-lg border p-3 text-sm transition-colors ${on ? 'border-brand-500 bg-brand-50' : 'border-stone-200 hover:border-stone-300'}`}>
                <input type="radio" name="preset" className="sr-only" checked={on} onChange={() => set({ preset: p.id, mail: p.mail })} />
                <p.icon className={`mt-0.5 h-4 w-4 shrink-0 ${on ? 'text-brand-700' : 'text-stone-400'}`} aria-hidden />
                <span><span className="font-medium">{p.label}</span><span className="block text-xs text-stone-600">{p.hint}</span></span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {siteRights && (
        <fieldset className="space-y-2">
          <legend className="label">{t('On which sites?')}</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="scope" checked={value.all_sites} onChange={() => set({ all_sites: true })} />{t('Every site, including the ones created later')}</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="scope" checked={!value.all_sites} onChange={() => set({ all_sites: false })} />{t('Only these sites')}</label>
          {!value.all_sites && (
            <div className="ml-6 max-h-48 space-y-1 overflow-auto rounded-md border border-stone-200 p-2">
              {sites.length === 0 && <p className="text-xs text-stone-500">{t('No site yet.')}</p>}
              {sites.map((s) => (
                <label key={s.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={value.site_ids.includes(s.id)}
                    onChange={(e) => set({ site_ids: e.target.checked ? [...value.site_ids, s.id] : value.site_ids.filter((x) => x !== s.id) })} />{s.name}
                </label>
              ))}
            </div>
          )}
        </fieldset>
      )}
      {value.preset !== 'mail' && value.preset !== 'custom' && (
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value.mail} onChange={(e) => set({ mail: e.target.checked })} />{t('Also manages mail (domains and mailboxes)')}</label>
      )}
    </div>
  );
}

export function accessBody(v: AccessValue) {
  return { preset: v.preset, all_sites: v.preset === 'mail' ? false : v.all_sites, site_ids: v.all_sites ? undefined : v.site_ids, mail: v.mail };
}

export function AccessModal({ user, clientId, sites, current, onClose, onCustom }: {
  user: any; clientId: number; sites: { id: number; name: string }[];
  /** Current rights per site (from /clients/:id/permissions), to start from what exists. */
  current: { user_id: number; site_id: number }[];
  onClose: () => void; onCustom: () => void;
}) {
  const toast = useToast();
  const [v, setV] = useState<AccessValue>({ preset: 'read', all_sites: true, site_ids: [], mail: false });
  useEffect(() => {
    if (!user) return;
    const mine = current.filter((p) => p.user_id === user.id).map((p) => p.site_id);
    setV({ preset: (user.member_preset ?? (mine.length ? 'custom' : user.mail_access ? 'mail' : 'read')) as Preset, all_sites: !!user.all_sites || (!mine.length && !user.member_preset), site_ids: mine, mail: !!user.mail_access });
  }, [user, current]);
  const save = useMutation({
    mutationFn: () => api('PUT', `/clients/${clientId}/users/${user.id}/access`, accessBody(v)),
    onSuccess: () => { toast(t('Access saved')); queryClient.invalidateQueries({ queryKey: ['client', clientId] }); onClose(); },
  });
  if (!user) return null;
  return (
    <Modal open onClose={onClose} title={t('Access of {name}', { name: user.name })} size="lg">
      <AccessPicker value={v} onChange={setV} sites={sites} />
      <p className="mt-3 text-xs text-stone-500">{t('Need different rights on each site?')}{' '}
        <button type="button" className="text-brand-700 underline" onClick={onCustom}>{t('Set rights site by site')}</button></p>
      <ErrorBox error={save.error} />
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
        <button className="btn-primary" disabled={save.isPending || v.preset === 'custom' || (!v.all_sites && v.preset !== 'mail' && !v.site_ids.length)} onClick={() => save.mutate()}>{t('Save')}</button>
      </div>
    </Modal>
  );
}

/** « Sign in as »: the team member says why, and may choose a session that changes nothing. */
export function SupportSessionModal({ user, onClose }: { user: any; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [readOnly, setReadOnly] = useState(true);
  useEffect(() => { if (user) { setReason(''); setReadOnly(true); } }, [user]);
  const go = useMutation({
    mutationFn: () => post(`/auth/impersonate/${user.id}`, { reason: reason.trim(), read_only: readOnly }),
    onSuccess: () => { queryClient.clear(); window.location.href = '/'; },
  });
  if (!user) return null;
  return (
    <Modal open onClose={onClose} title={t('Sign in as {name}', { name: user.name })}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); go.mutate(); }}>
        <div>
          <label className="label" htmlFor="support-reason">{t('Reason')}</label>
          <input id="support-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} minLength={5} maxLength={300} required autoFocus
            placeholder={t('Ticket 42: the contact form no longer sends')} />
          <p className="mt-1 text-xs text-stone-500">{t('The customer sees this reason, the date and the number of changes in their profile.')}</p>
        </div>
        <label className="flex items-start gap-2 rounded-lg border border-stone-200 p-3 text-sm">
          <input type="checkbox" className="mt-0.5" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
          <span><span className="font-medium">{t('Read-only')}</span><span className="block text-stone-600">{t('Look without being able to change anything. Untick to act for the customer.')}</span></span>
        </label>
        <p className="text-xs text-stone-500">{t('The session ends by itself after one hour.')}</p>
        <ErrorBox error={go.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-primary" disabled={go.isPending || reason.trim().length < 5}>{t('Sign in')}</button></div>
      </form>
    </Modal>
  );
}
