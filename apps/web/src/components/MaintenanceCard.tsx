import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Construction } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { ErrorBox, fmtDate, useToast } from './ui';
import { t } from '../i18n';

/**
 * Maintenance mode of a site, served by the proxy: visitors see a page (503, search engines keep the ranking) while
 * the allowed addresses still reach the site. Works for any technology; applied at once, no redeployment.
 */
export function MaintenanceCard({ envId, canEdit }: { envId: number; canEdit: boolean }) {
  const toast = useToast();
  const q = useQuery<any>({ queryKey: ['env', envId, 'maintenance'], queryFn: () => get(`/environments/${envId}/maintenance`) });
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (q.data) setF({ title: q.data.title, message: q.data.message, ips: q.data.allow_ips.join('\n'), allowMe: !q.data.enabled, until: q.data.until ? q.data.until.slice(0, 16) : '' }); }, [q.data]);
  const save = useMutation({
    mutationFn: (enabled: boolean) => api('PUT', `/environments/${envId}/maintenance`, {
      enabled, title: f.title, message: f.message, allow_ips: f.ips.split(/[\s,]+/).filter(Boolean), allow_me: enabled && f.allowMe,
      until: enabled && f.until ? new Date(f.until).toISOString() : null,
    }),
    onSuccess: (r: any) => { toast(r.active ? t('Site in maintenance: visitors see the page') : t('Maintenance ended: the site is served again')); queryClient.setQueryData(['env', envId, 'maintenance'], r); },
  });
  if (!q.data || !f) return null;
  const d = q.data;
  const ro = !canEdit || !d.supported || !d.deployed;
  return (
    <section className={`card space-y-3 p-4 text-sm ${d.active ? 'border border-amber-300 bg-amber-50/60' : ''}`} aria-labelledby="maintenance-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="maintenance-title" className="flex items-center gap-2 font-semibold"><Construction className="h-4 w-4" />{t('Maintenance mode')}</h3>
        {d.active && <span className="rounded-full bg-amber-200 px-2 py-0.5 text-xs text-amber-900">{t('On since {date}', { date: fmtDate(d.since) })}{d.until ? ` · ${t('ends {date}', { date: fmtDate(d.until) })}` : ''}</span>}
      </div>
      <p className="text-stone-600">{t('Visitors see a maintenance page while you work; the addresses you allow keep seeing the site. Search engines are told to come back later, the ranking is kept.')}</p>
      {!d.supported && <p className="text-xs text-stone-500">{t('Needs the Navirack proxy (not available with this engine).')}</p>}
      {d.supported && !d.deployed && <p className="text-xs text-stone-500">{t('Deploy the site once to use it.')}</p>}
      <div className="grid gap-3 md:grid-cols-2">
        <label className="block"><span className="label">{t('Title (optional)')}</span>
          <input className="input" maxLength={120} disabled={ro} placeholder={t('Site under maintenance')} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
        <label className="block"><span className="label">{t('Planned end (optional)')}</span>
          <input className="input" type="datetime-local" disabled={ro} value={f.until} onChange={(e) => setF({ ...f, until: e.target.value })} /></label>
        <label className="block md:col-span-2"><span className="label">{t('Message (optional)')}</span>
          <textarea className="input min-h-20" maxLength={2000} disabled={ro} placeholder={t('We are doing a short intervention on this site. Please come back in a few minutes.')} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} /></label>
        <label className="block md:col-span-2"><span className="label">{t('Addresses that still see the site (one per line, IP or range)')}</span>
          <textarea className="input min-h-16 font-mono text-xs" disabled={ro} value={f.ips} onChange={(e) => setF({ ...f, ips: e.target.value })} /></label>
      </div>
      {!d.enabled && d.your_ip && <label className="flex items-center gap-2"><input type="checkbox" disabled={ro} checked={f.allowMe} onChange={(e) => setF({ ...f, allowMe: e.target.checked })} />{t('Let me see the site (my address: {ip})', { ip: d.your_ip })}</label>}
      <ErrorBox error={save.error} />
      {!ro && (
        <div className="flex flex-wrap gap-2">
          {d.enabled ? <>
            <button type="button" className="btn-primary" disabled={save.isPending} onClick={() => save.mutate(false)}>{t('End the maintenance')}</button>
            <button type="button" className="btn-ghost" disabled={save.isPending} onClick={() => save.mutate(true)}>{t('Update the page')}</button>
          </> : <button type="button" className="btn-primary" disabled={save.isPending} onClick={() => save.mutate(true)}>{t('Put the site in maintenance')}</button>}
        </div>
      )}
    </section>
  );
}
