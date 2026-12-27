import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, MailWarning } from 'lucide-react';
import { api, post, get, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, fmtDate, Loading, SecretOnce, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { t } from '../i18n';
import { SendingRecords } from '../components/SendingRecords';

const MODES: [string, string, string][] = [
  ['deliver', t('Deliver'), t('E-mails go out normally.')],
  ['capture', 'Capturer', t('Accepted but never delivered: ideal for staging so you do not write to real customers.')],
  ['disabled', t('Turn off'), t('Every send is refused.')],
];
const ACTION: Record<string, [string, string]> = {
  accept: [t('Sent'), 'text-emerald-700'], capture: [t('Captured'), 'text-sky-700'], defer: [t('Deferred'), 'text-amber-700'], reject: [t('Refused'), 'text-red-700'],
};

export function Gauge({ label, used, max }: { label: string; used: number; max: number }) {
  const pct = Math.min(100, Math.round((used / max) * 100));
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs"><span className="text-stone-600">{label}</span><span className="tabular-nums text-stone-500">{used} / {max}</span></div>
      <div className="h-2 overflow-hidden rounded-full bg-stone-100" role="progressbar" aria-label={label} aria-valuenow={used} aria-valuemax={max}>
        <div className={`h-full rounded-full ${pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** What became of a message the server delivered itself. */
function Delivery({ d }: { d: { sent: number; queued: number; failed: number; error: string | null; hint: string | null } }) {
  const [label, tone] = d.failed ? [t('Refused by the recipient'), 'text-red-700'] : d.queued ? [t('On its way'), 'text-amber-700'] : [t('Accepted by the recipient'), 'text-emerald-700'];
  const many = d.sent + d.queued + d.failed > 1;
  return (
    <>
      <span className={tone}>{label}</span>
      {many && <span className="text-stone-500"> {t('({sent} accepted, {queued} waiting, {failed} refused)', { sent: d.sent, queued: d.queued, failed: d.failed })}</span>}
      {d.error && <span className="block max-w-md break-words text-stone-500">{d.hint ?? d.error}</span>}
    </>
  );
}

export function MailTab({ envId }: { envId: number }) {
  const can = useCan();
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'mail'], queryFn: () => get(`/environments/${envId}/mail`), refetchInterval: 30_000 });
  const [secret, setSecret] = useState<any>(null);
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId, 'mail'] });
  const key = ['env', envId, 'mail'];
  const mode = useMutation({
    mutationFn: (m: string) => api('PUT', `/environments/${envId}/mail`, { mode: m }),
    // Optimistic: the choice shows at once and is rolled back if the server refuses it.
    onMutate: (m) => { const prev = queryClient.getQueryData<any>(key); if (prev) queryClient.setQueryData(key, { ...prev, account: { ...prev.account, mode: m } }); return { prev }; },
    onError: (_e, _m, c) => { if (c?.prev) queryClient.setQueryData(key, c.prev); },
    onSuccess: () => { toast(t('Sending mode saved')); inv(); },
  });
  const clear = useMutation({ mutationFn: () => post(`/environments/${envId}/mail/clear-queue`), onSuccess: () => { toast(t('Waiting e-mails removed')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const reset = useMutation({ mutationFn: () => post(`/environments/${envId}/mail/reset-password`), onSuccess: (r: any) => { setSecret(r); inv(); } });
  const unblock = useMutation({ mutationFn: () => post(`/environments/${envId}/mail/unblock`), onSuccess: () => { toast(t('Sending unblocked')); inv(); } });
  const publish = useMutation({ mutationFn: () => post(`/environments/${envId}/mail/publish-dns`), onSuccess: () => { toast(t('Records published')); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const { account, gateway, usage, limits, log, dns, direct, sending } = q.data;
  return (
    <div className="space-y-6">
      {account.status === 'blocked' && (
        <div role="alert" className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-4">
          <div className="flex gap-3"><MailWarning className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
            <div><div className="font-medium text-red-800">Envois bloqués depuis le {fmtDate(account.blocked_at)}</div>
              <p className="text-sm text-red-700">{account.blocked_reason}. Souvent le signe d'un formulaire détourné ou d'un site compromis : lancez une analyse depuis la page Alertes et quarantaine.</p></div></div>
          {isStaff(me) && <button className="btn-ghost" disabled={unblock.isPending} onClick={() => { if (confirm(t('Unblock sending? First check that the site is not compromised.'))) unblock.mutate(); }}>{t('Unblock')}</button>}
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <section className="card p-4">
          <h3 className="mb-3 text-sm font-semibold">Mode d'envoi</h3>
          <div className="space-y-2">
            {MODES.map(([k, label, help]) => (
              <label key={k} className={`flex cursor-pointer gap-3 rounded-lg border p-3 ${account.mode === k ? 'border-brand-500 bg-brand-50/40' : 'border-stone-200'} ${!can('settings') ? 'cursor-default opacity-80' : ''}`}>
                <input type="radio" name="mail-mode" className="mt-0.5" checked={account.mode === k} disabled={!can('settings') || mode.isPending} onChange={() => mode.mutate(k)} />
                <span><span className="block text-sm font-medium">{label}</span><span className="block text-xs text-stone-500">{help}</span></span>
              </label>
            ))}
          </div>
        </section>
        <section className="card space-y-4 p-4">
          <h3 className="text-sm font-semibold">{t('Plan quotas')}</h3>
          <Gauge label={t('Last hour')} used={usage.hour} max={limits.hour} />
          <Gauge label={t('Last 24 hours')} used={usage.day} max={limits.day} />
          <p className="text-xs text-stone-500">{t('Counted in recipients. Beyond the hourly quota, sends are deferred; beyond the daily quota, they are blocked for safety.')}</p>
        </section>
      </div>

      <section className="card p-4">
        <h3 className="mb-1 text-sm font-semibold">{t('SMTP settings')}</h3>
        <p className="mb-3 text-sm text-stone-600">{t('Already provided to the site through variables (')}<code>SMTP_HOST</code>, <code>SMTP_USER</code>…) : WordPress et la plupart des frameworks n'ont rien à configurer.</p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-sm">
          <dt className="text-stone-500">{t('Server')}</dt><dd className="font-mono text-xs">{gateway.host}</dd>
          <dt className="text-stone-500">Port</dt><dd className="font-mono text-xs">{gateway.port} (STARTTLS)</dd>
          <dt className="text-stone-500">Identifiant</dt><dd className="font-mono text-xs">{account.username}</dd>
        </dl>
        {can('settings') && <button className="btn-ghost mt-3" disabled={reset.isPending} onClick={() => { if (confirm(t('Generate a new SMTP password? The site will have to be redeployed.'))) reset.mutate(); }}>{t('New password')}</button>}
        {secret && <div className="mt-3 space-y-1"><SecretOnce label={t('SMTP password')} value={secret.password} /><p className="text-xs text-stone-500">{secret.note}</p></div>}
        <ErrorBox error={reset.error ?? mode.error} />
      </section>

      <section className="card p-4">
        <h3 className="mb-1 text-sm font-semibold">{t('Domain authentication')}</h3>
        {direct && sending ? (sending.dns ? (
          <>
            <p className="mb-3 text-sm text-stone-600">{sending.dns.records.every((r: any) => r.ok) ? sending.dns.ready && t('Everything is in place for {domain}.', { domain: sending.domain }) : t('Your site sends from {domain}. Without these records, its messages may be refused or land in spam.', { domain: sending.domain })}</p>
            {sending.can_publish && can('settings') && <button className="btn-primary mb-4" disabled={publish.isPending} onClick={() => publish.mutate()}>{publish.isPending ? t('Publishing…') : sending.dns.records.every((r: any) => r.ok) ? t('Give it its own address') : t('Add them for me')}</button>}
            <SendingRecords dns={sending.dns} managed={sending.can_publish && can('settings')} />
          </>
        ) : <p className="text-sm text-stone-600">{t('The DNS of {domain} does not answer for now. Try again in a few minutes.', { domain: sending.domain })}</p>)
        : !dns ? <p className="text-sm text-stone-600">{t('Add a domain (Domains tab) to send with your own address.')}</p> : (
          <>
            <p className="mb-3 text-sm text-stone-600">{t('Without these records, messages from')}{' '}<b>{dns.domain}</b> risquent d'arriver en spam.</p>
            <ul className="space-y-2 text-sm">
              {(['spf', 'dkim', 'dmarc'] as const).map((k) => (
                <li key={k} className="flex gap-2">
                  {dns[k].ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />}
                  <div className="min-w-0"><span className="font-medium uppercase">{k}</span> {dns[k].ok ? <span className="text-stone-500">correct</span> : <span className="text-stone-600">{dns[k].found ? t('to fix') : t('to create')} : <code className="break-all font-mono text-xs">{dns[k].expected}</code></span>}</div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold">Derniers envois <span className="font-normal text-stone-500">{t('(kept 30 days, without the content)')}</span></h3>
        {direct && can('settings') && log.some((m: any) => m.delivery?.queued > 0) && (
          <button className="btn-ghost mb-3" disabled={clear.isPending} onClick={() => { if (confirm(t('Remove the e-mails this site has waiting? They will not be sent.'))) clear.mutate(); }}>{t('Remove the e-mails that are waiting')}</button>
        )}
        {log.length === 0 ? <Empty>Aucun envoi pour l'instant.</Empty> : (
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">{t('Sender')}</th><th className="th">Destinataires</th><th className="th">{t('Result')}</th></tr></thead>
            <tbody>{log.map((m: any) => (
              <tr key={m.id}>
                <td className="td whitespace-nowrap text-xs text-stone-500">{fmtDate(m.created_at)}</td>
                <td className="td text-xs">{m.sender}</td>
                <td className="td text-xs">{m.first_rcpt}{m.recipients > 1 && <span className="text-stone-500"> +{m.recipients - 1}</span>}</td>
                <td className="td text-xs">{m.delivery ? <Delivery d={m.delivery} /> : <span className={ACTION[m.action][1]}>{ACTION[m.action][0]}</span>}{m.reason && <span className="block text-stone-500">{m.reason}</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </div>
  );
}
