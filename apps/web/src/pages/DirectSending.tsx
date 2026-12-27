import { useEffect, useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleHelp, CircleX } from 'lucide-react';
import { api, post } from '../api';
import { SendingRecords, type SendingDns } from '../components/SendingRecords';
import { fmtDate, useToast } from '../components/ui';
import { t } from '../i18n';
import { useMe } from '../me';

type Settings = { from_name: string; from_address: string; helo: string; parallel: number; per_domain: number; per_site: number; retry_hours: number; max_mb: number; site_mb: number; total_mb: number; paused: boolean };
export type Direct = {
  settings: Settings; sender: { name: string; address: string; domain: string } | null; can_publish: boolean;
  check: { checked_at: string; ip: string | null; port25: 'open' | 'blocked' | 'unknown'; ptr: { name: string | null; ok: boolean }; helo: string | null; dns: SendingDns | null } | null;
  queue: { sent: number; queued: number; failed: number; sites: { environment_id: number; client: string; site: string | null; environment: string | null; waiting: number; held: boolean }[]; problems: { address: string; status: string; error: string; at: string; hint: string | null }[] };
};

const ICON = { ok: [CheckCircle2, 'text-emerald-600'], todo: [CircleAlert, 'text-amber-600'], bad: [CircleX, 'text-red-600'], unknown: [CircleHelp, 'text-stone-400'] } as const;
function Step({ state, title, children }: { state: keyof typeof ICON; title: string; children: ReactNode }) {
  const [Icon, tone] = ICON[state];
  return (
    <section className="flex gap-3 border-t border-stone-100 py-5 first:border-t-0 first:pt-0 last:pb-0">
      <Icon aria-hidden className={`mt-0.5 h-5 w-5 shrink-0 ${tone}`} />
      <div className="min-w-0 flex-1"><h3 className="mb-1 text-sm font-semibold">{title}</h3>{children}</div>
    </section>
  );
}

/** The server sends by itself: can it, what to add to the domain, a test, and the settings few people need. */
export function DirectSending({ direct, editable, onChanged }: { direct: Direct; editable: boolean; onChanged: (r: any, msg?: string) => void }) {
  const me = useMe();
  const toast = useToast();
  const { check, sender, queue } = direct;
  const [form, setForm] = useState(direct.settings);
  const [to, setTo] = useState(me.email ?? '');
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { setForm(direct.settings); }, [direct.settings]);
  const onError = (e: any) => toast(e.message, 'error');
  const again = useMutation({ mutationFn: () => post('/settings/mail/direct/check'), onSuccess: (r: any) => onChanged(r), onError });
  const publish = useMutation({ mutationFn: () => post('/settings/mail/direct/publish-dns'), onSuccess: (r: any) => onChanged(r, t('Records published')), onError });
  const save = useMutation({ mutationFn: () => api('PUT', '/settings/mail/direct', form), onSuccess: (r: any) => onChanged(r, t('Settings saved')), onError });
  const test = useMutation({
    mutationFn: () => post('/settings/mail/test', { to }),
    onSuccess: (r: any) => setResult(r.ok ? { ok: true, text: t('Accepted by the mail server of {to}. Now check that it is in the inbox, not in the spam folder.', { to }) } : { ok: false, text: r.error }),
    onError: (e: any) => setResult({ ok: false, text: e.message }),
  });
  // First visit: no need to press a button to know where things stand.
  useEffect(() => { if (!check && editable) again.mutate(); }, []);
  const pause = useMutation({ mutationFn: (paused: boolean) => api('PUT', '/settings/mail/direct', { ...direct.settings, paused }), onSuccess: (r: any) => onChanged(r, r.direct.settings.paused ? t('The sites\' e-mails are on hold') : t('The sites\' e-mails leave again')), onError });
  const clear = useMutation({ mutationFn: (environment_id: number) => post('/settings/mail/direct/clear-queue', { environment_id }), onSuccess: (r: any) => onChanged(r, t('Waiting e-mails removed')), onError });
  const changed = (Object.keys(form) as (keyof Settings)[]).some((k) => String(form[k]) !== String(direct.settings[k]));
  const text = (k: 'from_name' | 'from_address' | 'helo', label: string, placeholder: string, help?: string) => (
    <label className="block text-sm"><span className="text-stone-700">{label}</span>
      <input className="input mt-1 w-full" type={k === 'from_address' ? 'email' : 'text'} value={form[k]} placeholder={placeholder} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
      {help && <span className="mt-1 block text-xs text-stone-500">{help}</span>}</label>
  );
  const number = (k: 'parallel' | 'per_domain' | 'per_site' | 'retry_hours' | 'max_mb' | 'site_mb' | 'total_mb', label: string, max: number) => (
    <label className="block text-sm"><span className="text-stone-700">{label}</span>
      <input className="input mt-1 w-full" type="number" min={1} max={max} required value={form[k]} onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} /></label>
  );
  const port = check?.port25;
  return (
    <>
      <div className="card p-4 sm:p-5">
        <Step state={port === 'open' ? 'ok' : port === 'blocked' ? 'bad' : 'unknown'}
          title={port === 'open' ? t('This server can send e-mail') : port === 'blocked' ? t('Your hosting provider blocks e-mail from this server') : again.isPending ? t('Checking whether this server can send e-mail…') : t('Not known yet whether this server can send e-mail')}>
          {port === 'blocked' ? (
            <p className="max-w-prose text-sm text-stone-600">{t('Nothing leaves for now. Ask your hosting provider to “open outgoing port 25”: many do it on request. Otherwise choose “Through an SMTP provider” above.')}</p>
          ) : port === 'open' ? <p className="text-sm text-stone-600">{t('Large mail providers answer it.')}</p> : <p className="text-sm text-stone-600">{t('No answer from the large mail providers for now. The panel checks again by itself.')}</p>}
        </Step>
        <Step state={!sender ? 'bad' : !check?.dns ? 'unknown' : check.dns.ready ? 'ok' : 'todo'}
          title={!sender ? t('Choose the address e-mails are sent from') : check?.dns?.ready ? t('Recipients can check that the e-mails come from you') : t('Prove that the e-mails come from you')}>
          {!sender ? <p className="max-w-prose text-sm text-stone-600">{t('The panel has no domain name yet. Give it one (Address of the panel), or fill in the sender address under “More settings”.')}</p> : (
            <>
              <p className="mb-3 text-sm text-stone-600">{t('The panel sends from')} <b className="break-all font-medium">{sender.address}</b>.{' '}
                {check?.dns && check.dns.records.some((r) => !r.ok) && t('Without these records, Gmail and others may refuse the messages.')}</p>
              {direct.can_publish && editable && (
                <div className="mb-4"><button type="button" className="btn-primary" disabled={publish.isPending} onClick={() => publish.mutate()}>{publish.isPending ? t('Publishing…') : check?.dns?.records.every((r) => r.ok) ? t('Give it its own address') : t('Add them for me')}</button>
                  <p className="mt-1 text-xs text-stone-500">{t('The DNS of this domain is managed in the panel.')}</p></div>
              )}
              {check?.dns ? <SendingRecords dns={check.dns} managed={editable && direct.can_publish} /> : check && <p className="text-sm text-stone-600">{t('The DNS of {domain} does not answer for now. Try again in a few minutes.', { domain: sender.domain })}</p>}
              <p className="mt-3 text-xs text-stone-500">{t('Each site sends from its own domain: its records are in the site, on its E-mails page.')}</p>
            </>
          )}
        </Step>
        {check?.ip && (
          <Step state={check.ptr.ok ? 'ok' : 'todo'} title={check.ptr.ok ? t('The address of the server has a name') : t('Give a name to the address of the server')}>
            <p className="max-w-prose text-sm text-stone-600">{check.ptr.ok
              ? t('{ip} answers to the name {name}.', { ip: check.ip, name: check.ptr.name ?? '' })
              : t('This is set at your hosting provider, not in the DNS of your domain: look for “reverse DNS” (or PTR) of {ip} and enter {name}.', { ip: check.ip, name: check.helo ?? t('the domain of your panel') })}</p>
          </Step>
        )}
        {editable && (
          <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-stone-100 pt-4">
            <button type="button" className="btn-ghost" disabled={again.isPending} onClick={() => again.mutate()}>{again.isPending ? t('Checking…') : t('Check again')}</button>
            {check && <span className="text-xs text-stone-500">{t('Last check: {at}', { at: fmtDate(check.checked_at) })}</span>}
          </div>
        )}
      </div>

      {editable && (
        <section className="card p-4 sm:p-5">
          <form onSubmit={(e) => { e.preventDefault(); setResult(null); test.mutate(); }}>
            <label className="block text-sm"><span className="font-semibold">{t('Send a test e-mail to')}</span>
              <span className="mt-2 flex flex-wrap items-center gap-2">
                <input className="input w-full sm:w-72" type="email" required value={to} onChange={(e) => { setTo(e.target.value); setResult(null); }} />
                <button type="submit" className="btn-primary" disabled={test.isPending || !sender}>{test.isPending ? t('Sending…') : t('Send the test')}</button>
              </span>
            </label>
            {result && <p className={`mt-2 break-words text-sm ${result.ok ? 'text-emerald-700' : 'text-red-700'}`} role="status">{result.text}</p>}
          </form>
          {(queue.sent > 0 || queue.queued > 0 || queue.failed > 0) && (
            <p className="mt-4 text-sm text-stone-600">{t('In 7 days: {sent} accepted, {failed} refused. Waiting now: {queued}.', { sent: queue.sent, failed: queue.failed, queued: queue.queued })}</p>
          )}
          {queue.problems.length > 0 && (
            <div className="mt-4 border-t border-stone-100 pt-4">
              <h3 className="mb-2 text-sm font-semibold">{t('E-mails of the panel that did not get through')}</h3>
              <ul className="space-y-2 text-sm">{queue.problems.map((p, i) => (
                <li key={i}><span className="font-medium">{p.address}</span> <span className="text-xs text-stone-500">{fmtDate(p.at)} · {p.status === 'queued' ? t('will be tried again') : t('given up')}</span>
                  {p.hint && <span className="block text-stone-700">{p.hint}</span>}<span className="block break-words text-xs text-stone-500">{p.error}</span></li>
              ))}</ul>
            </div>
          )}
        </section>
      )}

      {editable && (queue.sites.length > 0 || direct.settings.paused) && (
        <section className="card p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold">{direct.settings.paused ? t('The sites\' e-mails are on hold') : t('Sites with e-mails waiting')}</h3>
            <button type="button" className="btn-ghost" disabled={pause.isPending} onClick={() => pause.mutate(!direct.settings.paused)}>{direct.settings.paused ? t('Let them leave') : t('Put all sites on hold')}</button>
          </div>
          <ul className="mt-3 divide-y divide-stone-100 text-sm">{queue.sites.map((s) => (
            <li key={s.environment_id} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <span className="min-w-0"><span className="font-medium">{s.site ? `${s.site} · ${s.environment}` : s.client}</span>
                <span className="block text-xs text-stone-500">{t('{n} waiting', { n: s.waiting })}{s.held && ` · ${t('held: sending is stopped for this site')}`}</span></span>
              <button type="button" className="btn-ghost" disabled={clear.isPending} onClick={() => { if (confirm(t('Remove the e-mails this site has waiting? They will not be sent.'))) clear.mutate(s.environment_id); }}>{t('Remove them')}</button>
            </li>
          ))}</ul>
        </section>
      )}

      {editable && (
        <details className="card p-4 sm:p-5" open={!sender || undefined}>
          <summary className="cursor-pointer text-sm font-semibold">{t('More settings')}</summary>
          <form className="mt-4 space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
            <div className="grid gap-4 sm:grid-cols-2">
              {text('from_name', t('From name'), 'Navirack')}
              {text('from_address', t('From address'), sender?.address ?? 'no-reply@example.com', t('Empty: no-reply@ the domain of the panel. No site can write from this address.'))}
              {text('helo', t('Name the server gives'), check?.helo ?? 'mail.example.com', t('Empty: found automatically.'))}
              {number('retry_hours', t('Keep trying for (hours)'), 240)}
              {number('parallel', t('E-mails sent at the same time'), 500)}
              {number('per_domain', t('Of these, to the same provider'), 100)}
              {number('per_site', t('Of these, for the same site'), 500)}
              {number('max_mb', t('Largest e-mail of a site (MB)'), 50)}
              {number('site_mb', t('E-mails waiting, per site (MB)'), 100_000)}
              {number('total_mb', t('E-mails waiting, all sites (MB)'), 1_000_000)}
            </div>
            <button type="submit" className="btn-primary" disabled={!changed || save.isPending}>{save.isPending ? t('Saving…') : t('Save')}</button>
          </form>
        </details>
      )}
    </>
  );
}
