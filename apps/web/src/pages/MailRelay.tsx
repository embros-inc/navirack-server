import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { Loading, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

type Relay = { source: 'panel' | 'env' | 'none'; host: string; port: number; security: string; username: string; has_password: boolean; from: string };
type Preset = { id: string; label: string; host: string; port: number; security: string };

/**
 * Outgoing SMTP relay of the server (Brevo, Mailgun, SES…): carries the panel's own mail and the sites' mail
 * (WordPress forms…), with a test e-mail.
 */
export function MailRelaySection() {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['server', 'mail-relay'], queryFn: () => get('/server/mail-relay') });
  const [form, setForm] = useState<(Omit<Relay, 'source' | 'has_password'> & { password: string }) | null>(null);
  const [to, setTo] = useState(me.email ?? '');
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (q.data && !form) { const r: Relay = q.data.relay; setForm({ host: r.host, port: r.port, security: r.security, username: r.username, from: r.from, password: '' }); }
  }, [q.data, form]);
  const onDone = (r: any, msg: string) => {
    queryClient.setQueryData(['server', 'mail-relay'], r);
    queryClient.invalidateQueries({ queryKey: ['server'] });
    setForm({ host: r.relay.host, port: r.relay.port, security: r.relay.security, username: r.relay.username, from: r.relay.from, password: '' });
    toast(msg);
  };
  const onError = (e: any) => toast(e.details?.length ? `${e.message} : ${e.details.map((d: any) => d.path).join(', ')}` : e.message, 'error');
  const save = useMutation({ mutationFn: (body: object) => api('PUT', '/server/mail-relay', body), onSuccess: (r: any) => onDone(r, t('Relay saved')), onError });
  const remove = useMutation({ mutationFn: () => api('DELETE', '/server/mail-relay'), onSuccess: (r: any) => onDone(r, t('Relay removed')), onError });
  const test = useMutation({
    mutationFn: () => api('POST', '/server/mail-relay/test', { to }),
    onSuccess: (r: any) => setResult(r.ok ? { ok: true, text: t('Test e-mail sent to {to}. Check the inbox (and the spam folder).', { to }) } : { ok: false, text: r.error }),
    onError: (e: any) => setResult({ ok: false, text: e.message }),
  });
  if (!q.data || !form) return <Loading error={q.error} />;
  const relay: Relay = q.data.relay;
  const presets: Preset[] = q.data.presets;
  const set = (patch: Partial<typeof form>) => { setForm({ ...form, ...patch }); setResult(null); };
  const changed = form.host !== relay.host || form.port !== relay.port || form.security !== relay.security || form.username !== relay.username || form.from !== relay.from || form.password !== '';
  const status = relay.source === 'panel' ? t('Relay in use: {host}', { host: relay.host })
    : relay.source === 'env' ? t('Relay in use: {host} (from navirack.env, SMTP_URL). Saving here replaces it.', { host: relay.host })
    : t('No relay yet: the panel\'s e-mails are only written to the log and the sites cannot send any.');
  return (
    <section className="card mb-6 p-4" aria-labelledby="mail-relay-title">
      <h3 id="mail-relay-title" className="text-sm font-semibold">{t('E-mail sending')}</h3>
      <p className="mb-1 text-sm text-stone-500">{t('An SMTP relay (Brevo, Mailgun, Amazon SES…) delivers the panel\'s alerts and invitations as well as the sites\' e-mails (WordPress forms, orders…).')}</p>
      <p className={`mb-4 text-sm ${relay.source === 'none' ? 'text-amber-700' : 'text-emerald-700'}`} role="status">{status}</p>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate({ ...form, password: form.password || undefined }); }} className="space-y-4">
        <fieldset disabled={!editable} className="space-y-3">
          <label className="block text-sm">
            <span className="text-stone-700">{t('Provider')}</span>
            <select className="input mt-1 w-full sm:w-72" value={presets.find((p) => p.host === form.host)?.id ?? ''}
              onChange={(e) => { const p = presets.find((x) => x.id === e.target.value); if (p) set({ host: p.host, port: p.port, security: p.security }); }}>
              <option value="">{t('Other (fill in below)')}</option>
              {presets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="block text-sm lg:col-span-2"><span className="text-stone-700">{t('SMTP server')}</span>
              <input className="input mt-1 w-full" required value={form.host} placeholder="smtp-relay.brevo.com" onChange={(e) => set({ host: e.target.value.trim() })} /></label>
            <label className="block text-sm"><span className="text-stone-700">{t('Port')}</span>
              <input className="input mt-1 w-full" type="number" inputMode="numeric" min={1} max={65535} required value={form.port} onChange={(e) => set({ port: Number(e.target.value) })} /></label>
            <label className="block text-sm"><span className="text-stone-700">{t('Encryption')}</span>
              <select className="input mt-1 w-full" value={form.security} onChange={(e) => set({ security: e.target.value })}>
                <option value="starttls">STARTTLS (587)</option>
                <option value="tls">TLS (465)</option>
                <option value="none">{t('None (not recommended)')}</option>
              </select></label>
            <label className="block text-sm lg:col-span-2"><span className="text-stone-700">{t('Login')}</span>
              <input className="input mt-1 w-full" autoComplete="off" value={form.username} onChange={(e) => set({ username: e.target.value })} /></label>
            <label className="block text-sm lg:col-span-2"><span className="text-stone-700">{t('Password or API key')}</span>
              <input className="input mt-1 w-full" type="password" autoComplete="new-password" value={form.password}
                placeholder={relay.has_password ? t('(leave empty to keep it)') : ''} onChange={(e) => set({ password: e.target.value })} /></label>
            <label className="block text-sm sm:col-span-2 lg:col-span-4"><span className="text-stone-700">{t('Sender of the panel\'s e-mails')}</span>
              <input className="input mt-1 w-full" required value={form.from} placeholder="Navirack <no-reply@example.com>" onChange={(e) => set({ from: e.target.value })} />
              <span className="mt-1 block text-xs text-stone-500">{t('Its domain must be verified at the provider. Each site sends from its own domain, which must be verified there too (SPF and DKIM, shown in the site\'s E-mail tab).')}</span></label>
          </div>
        </fieldset>
        {editable ? (
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn-primary" disabled={!changed || save.isPending}>{save.isPending ? t('Saving…') : t('Save')}</button>
            {relay.source === 'panel' && <button type="button" className="btn-ghost" disabled={remove.isPending} onClick={() => remove.mutate()}>{t('Remove the relay')}</button>}
          </div>
        ) : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
      </form>
      {editable && relay.source !== 'none' && (
        <form className="mt-5 border-t border-stone-100 pt-4" onSubmit={(e) => { e.preventDefault(); test.mutate(); }}>
          <label className="block text-sm"><span className="text-stone-700">{t('Send a test e-mail to')}</span>
            <span className="mt-1 flex flex-wrap items-center gap-2">
              <input className="input w-full sm:w-72" type="email" required value={to} onChange={(e) => { setTo(e.target.value); setResult(null); }} />
              <button type="submit" className="btn-ghost" disabled={test.isPending || changed}>{test.isPending ? t('Sending…') : t('Send the test')}</button>
            </span>
          </label>
          {changed && <p className="mt-1 text-xs text-stone-500">{t('Save the changes first: the test uses the saved relay.')}</p>}
          {result && <p className={`mt-2 text-sm ${result.ok ? 'text-emerald-700' : 'text-red-700'}`} role="status">{result.text}</p>}
        </form>
      )}
    </section>
  );
}
