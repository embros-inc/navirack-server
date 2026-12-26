import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { BellRing, Plus } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, fmtDate, Loading, Modal, SecretOnce, useToast } from '../components/ui';
import { t } from '../i18n';

const EVENT_LABELS: Record<string, string> = {
  'uptime.down': t('Site unreachable'), 'uptime.up': t('Site back online'), 'wordpress.updated': t('WordPress updated'),
  'wordpress.update_rolled_back': t('WordPress update cancelled'), 'deployment.failed': t('Deploy failed'),
  'certificate.renew_failed': t('Certificate renewal failed'), 'security.scan_infected': t('Malicious files found'),
};
const KIND_LABELS: Record<string, string> = { email: 'E-mail', webhook: 'Webhook', slack: 'Slack', discord: 'Discord', google_sheets: 'Google Sheets', telegram: 'Telegram' };
const TARGET_HELP: Record<string, [string, string]> = {
  email: [t('Addresses (comma separated, ten at most)'), 'alerte@exemple.ci, technique@exemple.ci'],
  webhook: [t('Receiving address (HTTPS)'), 'https://exemple.ci/hooks/navirack'],
  slack: [t('Slack incoming webhook address'), 'https://hooks.slack.com/services/…'],
  discord: [t('Discord webhook address'), 'https://discord.com/api/webhooks/…'],
  google_sheets: [t('Address of the Apps Script web app'), 'https://script.google.com/macros/s/…/exec'],
  telegram: [t('Chat id (number, or @channel)'), '-1001234567890'],
};
const SHEETS_SCRIPT = `function doPost(e) {
  var d = JSON.parse(e.postData.contents);
  SpreadsheetApp.getActiveSpreadsheet().getSheets()[0]
    .appendRow([d.at, d.site, d.environment, d.domain, d.event, d.title, d.message]);
  return ContentService.createTextOutput('ok');
}`;
const DEFAULT_EVENTS = ['uptime.down', 'uptime.up', 'wordpress.update_rolled_back', 'deployment.failed'];

export const every = (n: number) => n === 0 ? t('never (monitoring off)') : n === 1 ? t('every minute') : n === 60 ? t('every hour') : n === 1440 ? t('once a day')
  : n % 60 === 0 ? t('every {n} hours', { n: n / 60 }) : t('every {n} minutes', { n });

/** Monitoring tab: how often the site is checked, after how many failures it is declared down, and who is told. */
export function MonitoringTab({ envId }: { envId: number }) {
  const can = useCan();
  const toast = useToast();
  const key = ['env', envId, 'monitoring'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/environments/${envId}/monitoring`) });
  const refresh = () => { queryClient.invalidateQueries({ queryKey: key }); queryClient.invalidateQueries({ queryKey: ['env', envId, 'uptime'] }); };
  const save = useMutation({
    mutationFn: (b: any) => api('PUT', `/environments/${envId}/monitoring`, b),
    onMutate: (b: any) => { const prev = queryClient.getQueryData(key); queryClient.setQueryData(key, (o: any) => o && { ...o, ...b }); return { prev }; },
    onSuccess: () => { toast(t('Saved')); refresh(); },
    onError: (e: any, _b, c: any) => { queryClient.setQueryData(key, c?.prev); toast(e.message, 'error'); },
  });
  const patch = useMutation({ mutationFn: ({ id, body }: any) => api('PATCH', `/notifications/${id}`, body), onSuccess: refresh, onError: (e: any) => toast(e.message, 'error') });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/notifications/${id}`), onSuccess: () => { toast(t('Channel deleted')); refresh(); } });
  const test = useMutation({ mutationFn: (id: number) => post(`/notifications/${id}/test`), onSuccess: () => { toast(t('Test message sent (within a few seconds)')); setTimeout(refresh, 8000); }, onError: (e: any) => toast(e.message, 'error') });
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  if (!q.data) return <Loading error={q.error} />;
  const m = q.data;
  const editable = can('settings');
  return (
    <div className="space-y-6">
      <section className="card p-4">
        <h3 className="mb-3 text-sm font-semibold">{t('Availability check')}</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="mon-int">{t('Check frequency')}</label>
            <select id="mon-int" className="input" disabled={!editable} value={m.uptime_interval_min ?? ''} onChange={(e) => save.mutate({ uptime_interval_min: e.target.value === '' ? null : Number(e.target.value) })}>
              <option value="">{t('{value} (server default)', { value: every(m.default_interval_min) })}</option>
              {m.intervals.map((n: number) => <option key={n} value={n}>{every(n)}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="mon-thr">{t('Declared down after')}</label>
            <select id="mon-thr" className="input" disabled={!editable} value={m.uptime_fail_threshold} onChange={(e) => save.mutate({ uptime_fail_threshold: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n === 1 ? t('1 failed check (alert at once)') : t('{n} failed checks in a row', { n })}</option>)}
            </select>
          </div>
        </div>
        <p className="mt-2 text-xs text-stone-500">{t('The home page is requested over HTTPS; an answer under 500 counts as up. Last check: {date}.', { date: fmtDate(m.last_check) })}</p>
        {(m.uptime_interval_min ?? m.default_interval_min) === 0
          ? <p className="mt-1 text-xs text-amber-700">{t('This site is not watched: nobody is told if it stops answering.')}</p>
          : <p className="mt-1 text-xs text-stone-500">{t('A failure is checked again a minute later, even with a long interval, so that the alert is not late.')}</p>}
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div><h3 className="text-sm font-semibold">{t('Notifications')}</h3><p className="text-xs text-stone-500">{t('Where the alerts of this environment go. Each channel picks its events.')}</p></div>
          {editable && <button className="btn-primary" onClick={() => { setCreated(null); setOpen(true); }}><Plus className="h-4 w-4" />{t('Add a channel')}</button>}
        </div>
        {created && <div className="mb-3"><SecretOnce label={t('Signing secret (header X-Navirack-Signature: sha256=HMAC of the body)')} value={created} /></div>}
        <ErrorBox error={patch.error ?? del.error} />
        {m.channels.length === 0 ? <Empty>{t('No channel yet: alerts only go to the account owners by e-mail.')}</Empty> : (
          <div className="card divide-y divide-stone-100">{m.channels.map((c: any) => (
            <div key={c.id} className="flex flex-wrap items-start justify-between gap-3 p-3 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2"><BellRing className="h-4 w-4 text-stone-400" /><b>{KIND_LABELS[c.kind]}</b>{c.label && <span className="text-stone-500">· {c.label}</span>}{!c.active && <span className="rounded bg-stone-100 px-1.5 text-xs text-stone-500">{t('paused')}</span>}</div>
                <div className="mt-0.5 truncate font-mono text-xs text-stone-600">{c.target}</div>
                <div className="mt-1 flex flex-wrap gap-1">{c.events.map((e: string) => <span key={e} className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] text-stone-600">{EVENT_LABELS[e] ?? e}</span>)}</div>
                {c.last_at && <div className={`mt-1 text-xs ${c.last_status === 'ok' ? 'text-emerald-700' : 'text-red-700'}`}>{c.last_status === 'ok' ? t('Last sent {date}', { date: fmtDate(c.last_at) }) : t('Last attempt failed {date}: {error}', { date: fmtDate(c.last_at), error: c.last_error ?? '' })}</div>}
              </div>
              {editable && <div className="flex shrink-0 gap-1">
                <button className="btn-ghost" disabled={test.isPending} onClick={() => test.mutate(c.id)}>{t('Test')}</button>
                <button className="btn-ghost" onClick={() => patch.mutate({ id: c.id, body: { active: !c.active } })}>{c.active ? t('Pause') : t('Resume')}</button>
                <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Delete this channel?'))) del.mutate(c.id); }}>{t('Delete')}</button>
              </div>}
            </div>
          ))}</div>
        )}
      </section>
      <NewChannel envId={envId} open={open} onClose={() => setOpen(false)} events={m.events} onCreated={(secret) => { setOpen(false); setCreated(secret); refresh(); }} />
    </div>
  );
}

function NewChannel({ envId, open, onClose, events, onCreated }: { envId: number; open: boolean; onClose: () => void; events: string[]; onCreated: (secret: string | null) => void }) {
  const [f, setF] = useState({ kind: 'email', label: '', target: '', token: '', events: DEFAULT_EVENTS });
  const create = useMutation({
    mutationFn: () => post(`/environments/${envId}/notifications`, { kind: f.kind, label: f.label || undefined, target: f.target, token: f.kind === 'telegram' ? f.token : undefined, events: f.events }),
    onSuccess: (r: any) => { setF({ kind: 'email', label: '', target: '', token: '', events: DEFAULT_EVENTS }); onCreated(r.secret); },
  });
  const pick = (e: string) => setF({ ...f, events: f.events.includes(e) ? f.events.filter((x) => x !== e) : [...f.events, e] });
  const [label, placeholder] = TARGET_HELP[f.kind];
  return (
    <Modal open={open} onClose={onClose} title={t('New notification channel')}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <div className="grid grid-cols-2 gap-3">
          <div><label className="label" htmlFor="ch-kind">Type</label>
            <select id="ch-kind" className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, target: '' })}>{Object.entries(KIND_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
          <div><label className="label" htmlFor="ch-label">{t('Label (optional)')}</label><input id="ch-label" className="input" value={f.label} placeholder={t('e.g. Technical team')} onChange={(e) => setF({ ...f, label: e.target.value })} /></div>
        </div>
        <div><label className="label" htmlFor="ch-target">{label}</label><input id="ch-target" className="input font-mono text-xs" required value={f.target} placeholder={placeholder} onChange={(e) => setF({ ...f, target: e.target.value })} /></div>
        {f.kind === 'telegram' && <div><label className="label" htmlFor="ch-token">{t('Bot token (from @BotFather)')}</label><input id="ch-token" className="input font-mono text-xs" required value={f.token} placeholder="123456789:AA…" onChange={(e) => setF({ ...f, token: e.target.value })} /><p className="mt-1 text-xs text-stone-500">{t('Add the bot to the group or channel first. The token is stored encrypted and never shown again.')}</p></div>}
        {f.kind === 'webhook' && <p className="text-xs text-stone-500">{t('JSON sent by POST, signed with a secret shown once after creation (header X-Navirack-Signature).')}</p>}
        {f.kind === 'google_sheets' && (
          <div className="space-y-1 text-xs text-stone-600">
            <p>{t('In your sheet: Extensions > Apps Script, paste this code, then Deploy > New deployment > Web app (run as: me, access: anyone). Paste the address given here.')}</p>
            <pre className="overflow-x-auto rounded-lg bg-code p-2 font-mono text-[11px] text-code-ink">{SHEETS_SCRIPT}</pre>
            <p>{t('Each alert adds a row: date, site, environment, domain, event, title, message.')}</p>
          </div>
        )}
        <div><div className="label">{t('Events')}</div><div className="flex flex-wrap gap-2">{events.map((e) => (
          <button type="button" key={e} onClick={() => pick(e)} aria-pressed={f.events.includes(e)} className={`rounded-full border px-3 py-1 text-xs ${f.events.includes(e) ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{EVENT_LABELS[e] ?? e}</button>
        ))}</div></div>
        <ErrorBox error={create.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-primary" disabled={create.isPending || !f.events.length}>{t('Add')}</button></div>
      </form>
    </Modal>
  );
}
