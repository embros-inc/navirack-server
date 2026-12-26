import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Loading, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';
import { DirectSending } from './DirectSending';

type Relay = { source: 'server' | 'settings' | 'env' | 'direct' | 'none'; host: string; port: number; security: string; username: string; has_password: boolean; from_name: string; from_address: string };
type Preset = { id: string; label: string; host: string; port: number; security: string };
type Form = { host: string; port: number; security: string; username: string; password: string; from_name: string; from_address: string };

const toForm = (r: Relay | null): Form => ({ host: r?.host ?? '', port: r?.port ?? 587, security: r?.security ?? 'starttls', username: r?.username ?? '', password: '', from_name: r?.from_name || 'Navirack', from_address: r?.from_address ?? '' });
const same = (f: Form, r: Relay | null) => !!r && f.host === r.host && f.port === r.port && f.security === r.security && f.username === r.username && f.from_name === r.from_name && f.from_address === r.from_address && f.password === '';

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="border-t border-stone-100 pt-4 first:border-t-0 first:pt-0">
      <legend className="mb-2 text-sm font-semibold text-stone-800">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">{children}</div>
    </fieldset>
  );
}
const Field = ({ label, span = 'lg:col-span-3', children }: { label: string; span?: string; children: ReactNode }) => (
  <label className={`block text-sm ${span}`}><span className="text-stone-700">{label}</span>{children}</label>
);

/**
 * The SMTP relay form, organised like the rest of the settings: sender, connection, authentication. `base` is the
 * API address (global settings or one server's override); `saved` the relay saved there, if any.
 */
function RelayForm({ base, saved, start, presets, editable, onSaved, extraActions }: {
  base: string; saved: Relay | null; start: Relay | null; presets: Preset[]; editable: boolean;
  onSaved: (r: any, msg: string) => void; extraActions?: ReactNode;
}) {
  const toast = useToast();
  const me = useMe();
  const [form, setForm] = useState<Form>(() => toForm(saved ?? start));
  const [to, setTo] = useState(me.email ?? '');
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { setForm(toForm(saved ?? start)); }, [saved, start]);
  const set = (patch: Partial<Form>) => { setForm({ ...form, ...patch }); setResult(null); };
  const onError = (e: any) => toast(e.details?.length ? `${e.message} : ${e.details.map((d: any) => d.path).join(', ')}` : e.message, 'error');
  const save = useMutation({ mutationFn: () => api('PUT', base, { ...form, password: form.password || undefined }), onSuccess: (r: any) => onSaved(r, t('Relay saved')), onError });
  const test = useMutation({
    mutationFn: () => api('POST', `${base}/test`, { to }),
    onSuccess: (r: any) => setResult(r.ok ? { ok: true, text: t('Test e-mail sent to {to} through {host}. Check the inbox (and the spam folder).', { to, host: r.host }) } : { ok: false, text: r.error }),
    onError: (e: any) => setResult({ ok: false, text: e.message }),
  });
  const changed = !same(form, saved);
  const keepsPassword = !!(saved?.has_password || start?.has_password) && form.username === (saved ?? start)?.username;
  return (
    <>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="space-y-4">
          <fieldset disabled={!editable} className="space-y-4">
            <label className="block text-sm">
              <span className="block text-stone-700">{t('Provider')}</span>
              <select className="input mt-1 w-full sm:w-72" value={presets.find((p) => p.host === form.host)?.id ?? ''}
                onChange={(e) => { const p = presets.find((x) => x.id === e.target.value); if (p) set({ host: p.host, port: p.port, security: p.security }); }}>
                <option value="">{t('Other (fill in below)')}</option>
                {presets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            </label>
            <Group title={t('Sender')}>
              <Field label={t('From name')}>
                <input className="input mt-1 w-full" value={form.from_name} placeholder="Navirack" onChange={(e) => set({ from_name: e.target.value })} />
              </Field>
              <Field label={t('From address')}>
                <input className="input mt-1 w-full" type="email" required value={form.from_address} placeholder="no-reply@example.com" onChange={(e) => set({ from_address: e.target.value.trim() })} />
              </Field>
              <p className="text-xs text-stone-500 sm:col-span-2 lg:col-span-6">{t('Its domain must be verified at the provider. Each site sends from its own domain, which must be verified there too (SPF and DKIM, shown in the site\'s E-mail tab).')}</p>
            </Group>
            <Group title={t('Connection')}>
              <Field label={t('SMTP server')}>
                <input className="input mt-1 w-full" required value={form.host} placeholder="smtp-relay.brevo.com" onChange={(e) => set({ host: e.target.value.trim() })} />
              </Field>
              <Field label={t('Port')} span="lg:col-span-1">
                <input className="input mt-1 w-full" type="number" inputMode="numeric" min={1} max={65535} required value={form.port} onChange={(e) => set({ port: Number(e.target.value) })} />
              </Field>
              <Field label={t('Encryption')} span="lg:col-span-2">
                <select className="input mt-1 w-full" value={form.security} onChange={(e) => set({ security: e.target.value })}>
                  <option value="starttls">STARTTLS (587)</option>
                  <option value="tls">TLS (465)</option>
                  <option value="none">{t('None (not recommended)')}</option>
                </select>
              </Field>
            </Group>
            <Group title={t('Authentication')}>
              <Field label={t('Login')}>
                <input className="input mt-1 w-full" autoComplete="off" value={form.username} onChange={(e) => set({ username: e.target.value.trim() })} />
              </Field>
              <Field label={t('Password or API key')}>
                <input className="input mt-1 w-full" type="password" autoComplete="new-password" value={form.password}
                  placeholder={keepsPassword ? t('(leave empty to keep it)') : ''} onChange={(e) => set({ password: e.target.value })} />
              </Field>
            </Group>
          </fieldset>
        {editable ? (
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn-primary" disabled={!changed || save.isPending}>{save.isPending ? t('Saving…') : t('Save')}</button>
            {extraActions}
          </div>
        ) : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
      </form>
      {editable && saved && (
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
    </>
  );
}

/** Settings > E-mail: how mail leaves, for the panel and for the sites of every server without its own relay. */
export function MailSettings() {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['settings', 'mail'], queryFn: () => get('/settings/mail') });
  const [picked, setPicked] = useState<'direct' | 'relay' | null>(null);
  const done = (r: any, msg?: string) => {
    queryClient.setQueryData(['settings', 'mail'], r);
    queryClient.invalidateQueries({ queryKey: ['server'] });
    queryClient.invalidateQueries({ queryKey: ['server-todo'] });
    queryClient.invalidateQueries({ queryKey: ['servers'] });
    setPicked(null);
    if (msg) toast(msg);
  };
  const onError = (e: any) => { setPicked(null); toast(e.message, 'error'); };
  const remove = useMutation({ mutationFn: () => api('DELETE', '/settings/mail'), onSuccess: (r: any) => done(r, t('Relay removed')), onError });
  const goDirect = useMutation({ mutationFn: () => api('PUT', '/settings/mail/direct', q.data.direct.settings), onSuccess: (r: any) => done(r, t('The server now sends the e-mails itself')), onError });
  const goRelay = useMutation({ mutationFn: () => post('/settings/mail/use-relay'), onSuccess: (r: any) => done(r, t('E-mails now go through {host}', { host: r.relay.host })), onError });
  if (!q.data) return <Loading error={q.error} />;
  const relay: Relay = q.data.relay;
  const saved: Relay | null = q.data.saved;
  const inUse = relay.source === 'direct' ? 'direct' : 'relay';
  const shown = picked ?? inUse;
  const busy = goDirect.isPending || goRelay.isPending;
  const pick = (way: 'direct' | 'relay') => {
    setPicked(way);
    if (way === inUse) return setPicked(null);
    if (way === 'direct') goDirect.mutate();
    else if (saved) goRelay.mutate();
  };
  const ways = [
    { id: 'direct', title: t('From this server'), text: t('Nothing to subscribe to. You add a few records to your domain, shown below.') },
    { id: 'relay', title: t('Through an SMTP provider'), text: t('Brevo, Mailgun, Amazon SES… Useful when your hosting provider blocks e-mail, or to send a lot of it.') },
  ] as const;
  return (
    <div className="space-y-6">
      <fieldset disabled={!editable || busy}>
        <legend className="mb-2 text-base font-semibold">{t('How e-mails leave')}</legend>
        <div className="grid gap-3 md:grid-cols-2">
          {ways.map((w) => (
            <label key={w.id} className={`card flex gap-3 p-4 ${editable ? 'cursor-pointer' : ''} ${shown === w.id ? 'border-brand-500 bg-brand-50/40' : ''}`}>
              <input type="radio" name="mail-way" className="mt-1" checked={shown === w.id} onChange={() => pick(w.id)} />
              <span><span className="block text-sm font-medium">{w.title}</span><span className="block text-sm text-stone-500">{w.text}</span></span>
            </label>
          ))}
        </div>
      </fieldset>
      {shown === 'direct' ? (inUse === 'direct' ? <DirectSending direct={q.data.direct} editable={editable} onChanged={done} /> : <Loading />) : (
        <section className="card p-4" aria-labelledby="mail-settings-title">
          <h2 id="mail-settings-title" className="mb-1 text-base font-semibold">{t('SMTP provider')}</h2>
          <p className={`mb-4 text-sm ${inUse === 'direct' || relay.source === 'none' ? 'text-stone-600' : 'text-emerald-700'}`} role="status">
            {relay.source === 'settings' ? t('Relay in use: {host}', { host: relay.host })
              : relay.source === 'env' ? t('Relay in use: {host} (from navirack.env, SMTP_URL). Saving here replaces it.', { host: relay.host })
              : t('Fill in what your provider gives you. The server keeps sending by itself until you save.')}
          </p>
          <RelayForm base="/settings/mail" saved={relay.source === 'settings' || relay.source === 'env' ? relay : null} start={null} presets={q.data.presets} editable={editable} onSaved={done}
            extraActions={relay.source === 'settings' && <button type="button" className="btn-ghost" disabled={remove.isPending} onClick={() => remove.mutate()}>{t('Remove the relay')}</button>} />
        </section>
      )}
    </div>
  );
}

/** Server page: follows the global relay, or uses its own for the sites placed on this server. */
export function ServerMailRelay({ serverId, isLocal }: { serverId: number; isLocal: boolean }) {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const key = ['servers', serverId, 'mail-relay'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/servers/${serverId}/mail-relay`) });
  const [custom, setCustom] = useState<boolean | null>(null);
  const done = (r: any, msg: string) => { queryClient.setQueryData(key, r); setCustom(null); toast(msg); };
  const back = useMutation({ mutationFn: () => api('DELETE', `/servers/${serverId}/mail-relay`), onSuccess: (r: any) => done(r, t('This server uses the global relay again')), onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const override: Relay | null = q.data.override;
  const global: Relay = q.data.global;
  const own = custom ?? !!override;
  return (
    <section className="card mb-6 p-4" aria-labelledby="server-mail-title">
      <h3 id="server-mail-title" className="text-sm font-semibold">{t('E-mail sending')}</h3>
      <p className="mb-3 text-sm text-stone-500">
        {global.source === 'none' ? t('No global relay yet.') : global.source === 'direct' ? t('By default, this server\'s sites send through the main server itself.') : t('Global relay: {host}.', { host: global.host })}{' '}
        <Link to="/settings/email" className="text-brand-700 underline">{t('Settings > E-mail')}</Link>
      </p>
      <fieldset disabled={!editable} className="mb-4 space-y-2 text-sm">
        <label className="flex items-start gap-2">
          <input type="radio" name={`mail-${serverId}`} className="mt-1" checked={!own} onChange={() => (override ? back.mutate() : setCustom(false))} />
          <span>{t('Use the global setting')} <span className="block text-xs text-stone-500">{t('Recommended: one place to change it for every server.')}</span></span>
        </label>
        <label className="flex items-start gap-2">
          <input type="radio" name={`mail-${serverId}`} className="mt-1" checked={own} onChange={() => setCustom(true)} />
          <span>{t('Customise for this server')} <span className="block text-xs text-stone-500">{t('The sites placed on this server send through this relay; the panel\'s own e-mails keep the global one.')}</span></span>
        </label>
      </fieldset>
      {!isLocal && <p className="mb-3 text-xs text-amber-700">{t('For now, only the sites of the main server reach the mail gateway: the sites of this server cannot send e-mail yet, whatever is set here.')}</p>}
      {own && <RelayForm base={`/servers/${serverId}/mail-relay`} saved={override} start={global.source === 'none' || global.source === 'direct' ? null : global} presets={q.data.presets} editable={editable} onSaved={done} />}
    </section>
  );
}
