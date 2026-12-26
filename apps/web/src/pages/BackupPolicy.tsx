/** General switch of the automatic backups, their overview, and the hours of the sites that set none of their own. */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronRight, DatabaseBackup, FlaskConical, Globe, HardDriveDownload, Inbox, Pause, ShieldCheck, type LucideIcon } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { HourGrid, localHour } from '../components/HourGrid';
import { ErrorBox, fmtBytes, fmtDate, Loading, Modal, useToast } from '../components/ui';
import { t } from '../i18n';
import { useMe } from '../me';

export interface BackupPolicyView {
  enabled: boolean; resumeAt: string | null; hours: number[]; clientsMayDisable: boolean;
  environments: { total: number; default: number; custom: number; off: number };
  activity: { ok_at: string | null; ok_24h: number; failed_24h: number; bytes: number; kept: number };
  panel: { enabled: boolean; hour: number }; mail: { enabled: boolean; hours: number[]; mailboxes: number; saved: number }; tests: { enabled: boolean; hour: number };
  last_change: { at: string; by: string | null } | null;
}

export const useBackupPolicy = () => useQuery<BackupPolicyView>({ queryKey: ['backup-policy'], queryFn: () => get('/backup-policy') });
const refresh = () => { queryClient.invalidateQueries({ queryKey: ['backup-policy'] }); queryClient.invalidateQueries({ queryKey: ['env'] }); };
const hoursText = (hours: number[]) => hours.map(localHour).join(', ');

/** Reminder on the other tabs that nothing starts by itself. */
export function BackupsOffNotice() {
  const q = useBackupPolicy();
  if (!q.data || q.data.enabled) return null;
  return (
    <p role="status" className="mb-4 flex flex-wrap items-center gap-x-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <Pause aria-hidden className="h-4 w-4 shrink-0" />
      {q.data.resumeAt ? t('Automatic backups are off until {date}.', { date: fmtDate(q.data.resumeAt) }) : t('Automatic backups are off.')}
      <Link to="/backups" className="font-medium underline">{t('See the switch')}</Link>
    </p>
  );
}

export function BackupOverview() {
  const me = useMe();
  const toast = useToast();
  const q = useBackupPolicy();
  const targets = useQuery<any>({ queryKey: ['backup-targets'], queryFn: () => get('/backup-targets') });
  const [asking, setAsking] = useState(false);
  const on = useMutation({ mutationFn: () => api('PUT', '/backup-policy', { enabled: true }), onSuccess: () => { toast(t('Automatic backups are on again')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const p = q.data;
  const owner = me.role === 'superadmin';
  const active = p.environments.total - p.environments.off;
  const def = targets.data?.targets?.find((x: any) => x.is_default);
  const stopped = t('Stopped by the general switch');
  return (
    <>
      <section className={`card mb-6 p-5 ${p.enabled ? '' : 'border-amber-300 bg-amber-50'}`} aria-labelledby="backup-switch">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 gap-3">
            <span aria-hidden className={`mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg ${p.enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}>{p.enabled ? <ShieldCheck className="h-5 w-5" /> : <Pause className="h-5 w-5" />}</span>
            <div className="min-w-0">
              <h2 id="backup-switch" className="font-semibold">{p.enabled ? t('Automatic backups are on') : t('Automatic backups are off')}</h2>
              <p className="mt-0.5 max-w-prose text-sm text-stone-600">
                {p.enabled ? t('The sites, the mailboxes and the panel are saved by themselves, at the hours chosen in the settings.')
                  : p.resumeAt ? t('Nothing is saved by itself until {date}, then everything starts again.', { date: fmtDate(p.resumeAt) })
                    : t('Nothing is saved by itself until you switch them on again. Backups by hand still work.')}
              </p>
              {!p.enabled && p.last_change && <p className="mt-1 text-xs text-stone-600">{p.last_change.by ? t('Switched off {date} by {name}', { date: fmtDate(p.last_change.at), name: p.last_change.by }) : t('Switched off {date}', { date: fmtDate(p.last_change.at) })}</p>}
            </div>
          </div>
          {owner ? (p.enabled
            ? <button className="btn-ghost" onClick={() => setAsking(true)}>{t('Switch off')}</button>
            : <button className="btn-primary" disabled={on.isPending} onClick={() => on.mutate()}>{t('Switch on again')}</button>)
            : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
        </div>
      </section>

      <section className="card mb-6 divide-y divide-stone-100" aria-label={t('What is saved')}>
        <Row icon={Globe} to="/backups/settings" title={t('Sites')} off={!p.enabled || (p.environments.total > 0 && active === 0)}
          value={!p.enabled ? stopped : p.environments.total === 0 ? t('No site yet') : t('{active} of {total} site(s) saved automatically', { active, total: p.environments.total })}
          detail={[t('Platform schedule: {hours}', { hours: hoursText(p.hours) }), p.environments.custom ? t('{n} with their own hours', { n: p.environments.custom }) : null, p.environments.off ? t('{n} switched off', { n: p.environments.off }) : null].filter(Boolean).join(' · ')} />
        <Row icon={DatabaseBackup} to="/backups/settings" title={t('Panel')} off={!p.enabled || !p.panel.enabled}
          value={!p.enabled ? stopped : p.panel.enabled ? t('Every night at {hour}', { hour: localHour(p.panel.hour) }) : t('Off')} detail={t('Accounts, customers, settings and keys')} />
        <Row icon={Inbox} to="/mail/backups" title={t('Mailboxes')} off={!p.enabled || !p.mail.enabled}
          value={!p.enabled ? stopped : !p.mail.enabled ? t('Off') : p.mail.mailboxes === 0 ? t('No mailbox yet') : t('{saved} of {total} mailbox(es) saved in the last two days', { saved: p.mail.saved, total: p.mail.mailboxes })} detail={t('Apart from the sites, message by message · {hours}', { hours: hoursText(p.mail.hours) })} />
        <Row icon={FlaskConical} to="/backups/tests" title={t('Restore tests')} off={!p.enabled || !p.tests.enabled}
          value={!p.enabled ? stopped : p.tests.enabled ? t('Every night at {hour}', { hour: localHour(p.tests.hour) }) : t('Off')} detail={t('Proves that the backups can be restored')} />
        <Row icon={HardDriveDownload} to="/backups/destinations" title={t('Default destination')} off={false}
          value={def ? def.name : t('Server disk')} detail={!def || def.provider === 'local' ? t('On this server: lost with it. Add an external storage.') : t('Off the server')} />
      </section>

      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <Figure label={t('Last successful backup')} value={p.activity.ok_at ? fmtDate(p.activity.ok_at) : t('None yet')} />
        <Figure label={t('Last 24 hours')} value={t('{n} successful', { n: p.activity.ok_24h })} alert={p.activity.failed_24h ? t('{n} failure(s)', { n: p.activity.failed_24h }) : undefined} />
        <Figure label={t('Backups kept')} value={`${p.activity.kept} · ${fmtBytes(p.activity.bytes)}`} />
      </dl>
      {asking && <SwitchOff onClose={() => setAsking(false)} />}
    </>
  );
}

function Row({ icon: Icon, title, value, detail, to, off }: { icon: LucideIcon; title: string; value: string; detail: string; to: string; off: boolean }) {
  return (
    <Link to={to} className="group flex items-center gap-3 px-4 py-3 text-sm first:rounded-t-xl last:rounded-b-xl hover:bg-stone-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500">
      <Icon aria-hidden className={`h-4 w-4 shrink-0 ${off ? 'text-stone-300' : 'text-brand-700'}`} />
      <span className="grid min-w-0 flex-1 gap-x-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
        <span className="font-medium">{title}</span>
        <span className="min-w-0"><span className={off ? 'text-amber-800' : 'text-stone-900'}>{value}</span><span className="block text-xs text-stone-500">{detail}</span></span>
      </span>
      <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-stone-300 transition-colors duration-150 group-hover:text-stone-600" />
    </Link>
  );
}

function Figure({ label, value, alert }: { label: string; value: ReactNode; alert?: string }) {
  return <div className="card p-4"><dt className="text-xs text-stone-500">{label}</dt><dd className="mt-0.5 font-medium tabular-nums">{value}{alert && <span className="ml-2 text-red-700">{alert}</span>}</dd></div>;
}

/** Until when, and what it means, before everything stops. */
function SwitchOff({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [days, setDays] = useState(0);
  const save = useMutation<any>({
    mutationFn: () => api('PUT', '/backup-policy', { enabled: false, resumeAt: days ? new Date(Date.now() + days * 86400_000).toISOString() : null }),
    onSuccess: (r) => { toast(r.cancelled ? t('Automatic backups are off, {n} waiting task(s) cancelled', { n: r.cancelled }) : t('Automatic backups are off')); refresh(); onClose(); },
  });
  const choices: [number, string][] = [[0, t('Until I switch them on again')], [1, t('For 24 hours')], [7, t('For 7 days')], [30, t('For 30 days')]];
  return (
    <Modal open onClose={onClose} title={t('Switch off the automatic backups')}>
      <form className="space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="label">{t('How long')}</legend>
          {choices.map(([d, label]) => (
            <label key={d} className={`flex cursor-pointer items-center gap-2 rounded-lg border p-3 ${days === d ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
              <input type="radio" name="backup-pause" checked={days === d} onChange={() => setDays(d)} />{label}
            </label>
          ))}
        </fieldset>
        <div><b className="font-medium">{t('What stops, on every server:')}</b> {t('the backups of all the sites and mailboxes, the nightly backup of the panel, the restore tests and the integrity checks.')}</div>
        <div><b className="font-medium">{t('What stays:')}</b> {t('the backups already made (the latest one of each site never expires), backups by hand, and the safety backup taken before a restore or an update.')}</div>
        <ErrorBox error={save.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-danger" disabled={save.isPending}>{t('Switch off')}</button></div>
      </form>
    </Modal>
  );
}

/** Hours of every site that keeps the platform schedule, and what customers may do. */
export function SitesBackupSchedule() {
  const me = useMe();
  const toast = useToast();
  const owner = me.role === 'superadmin';
  const q = useBackupPolicy();
  const [f, setF] = useState<{ hours: number[]; clientsMayDisable: boolean } | null>(null);
  const save = useMutation({ mutationFn: () => api('PUT', '/backup-policy', f), onSuccess: () => { toast(t('Backup schedule saved')); setF(null); refresh(); } });
  if (!q.data) return <Loading error={q.error} />;
  const v = f ?? { hours: q.data.hours, clientsMayDisable: q.data.clientsMayDisable };
  return (
    <section className="card mb-6 space-y-3 p-4 text-sm" aria-labelledby="sites-schedule">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="sites-schedule" className="font-semibold">{t('Backups of the sites')}</h2>
        <span className="text-xs text-stone-500">{t('{n} backup(s) a day', { n: v.hours.length })} · {hoursText(v.hours)}</span>
      </div>
      <p className="max-w-prose text-stone-600">{t('Every site is saved at these hours, within the daily maximum of its plan. A site can choose its own hours in its Backups tab.')}</p>
      <HourGrid hours={v.hours} disabled={!owner} onChange={(hours) => setF({ ...v, hours })} />
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" disabled={!owner} checked={v.clientsMayDisable} onChange={(e) => setF({ ...v, clientsMayDisable: e.target.checked })} />
        <span>{t('Customers may switch off the automatic backups of their own sites')}</span>
      </label>
      {(q.data.environments.custom > 0 || q.data.environments.off > 0) && <p className="text-xs text-stone-500">{t('{custom} site(s) with their own hours, {off} with their backups switched off.', q.data.environments)}</p>}
      <ErrorBox error={save.error} />
      {owner ? (f && <div className="flex gap-2"><button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button><button className="btn-ghost" onClick={() => setF(null)}>{t('Cancel')}</button></div>)
        : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
    </section>
  );
}
