import { useState, type ReactNode } from 'react';
import { useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { Bell, CircleUser, Monitor, Moon, Palette, Sun } from 'lucide-react';
import { ApiError, api, get, post, queryClient } from '../api';
import { Avatar } from '../components/Avatar';
import { SectionTabs } from '../components/SectionTabs';
import { ThemePreview } from '../components/ThemePreview';
import { ErrorBox, fmtDate, Modal, PageHeader, Switch, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { useAppearance, useSetAppearance, storedMode, type Mode, type ThemeView } from '../theme';
import { t } from '../i18n';
import { useView, type UiMode } from '../view';
import { passkeyError } from './Login';

const TABS = [
  { key: 'account', label: t('Profile'), to: '/profile', icon: CircleUser },
  { key: 'appearance', label: t('Appearance'), to: '/profile/appearance', icon: Palette },
  { key: 'notifications', label: t('Notifications'), to: '/profile/notifications', icon: Bell },
];

/** The signed-in person: who they are and how they sign in, how the panel looks for them, what they are told about. */
export function ProfilePage({ forced = false }: { forced?: boolean }) {
  const me = useMe();
  const { tab = 'account' } = useParams();
  if (forced) return (
    <div className="max-w-2xl space-y-4">
      <PageHeader title={t('Protect your account')} subtitle={`${me.name} · ${me.email}`} />
      <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">{t('Your role gives access to every customer: two-factor authentication (an authenticator app or a passkey) is required before going further.')}</p>
      <TwoFactor /><Passkeys />
    </div>
  );
  const active = TABS.some((x) => x.key === tab) ? tab : 'account';
  return (
    <div className="max-w-2xl">
      <PageHeader title={t('My profile')} />
      <SectionTabs tabs={TABS} active={active} />
      <div className="space-y-4">
        {active === 'account' && <><Identity />{!me.impersonatorId && <PasswordForm />}<TwoFactor /><Passkeys />{me.role === 'client' && <SupportAccess />}</>}
        {active === 'appearance' && <><AppearanceSection /><ViewSection /></>}
        {active === 'notifications' && <NotificationPrefs />}
      </div>
    </div>
  );
}

interface ProfileView { name: string; email: string; pending_email: { new_email: string; expires_at: string } | null; can_mail: boolean }
const refreshProfile = () => { for (const k of ['me', 'profile', 'team']) queryClient.invalidateQueries({ queryKey: [k] }); };

function Identity() {
  const me = useMe();
  const toast = useToast();
  const own = !me.impersonatorId;
  const q = useQuery<ProfileView>({ queryKey: ['profile'], queryFn: () => get('/me/profile'), enabled: own });
  const [name, setName] = useState(me.name);
  const [dialog, setDialog] = useState<'ask' | 'code' | null>(null);
  const save = useMutation({
    mutationFn: () => api('PATCH', '/me/profile', { name }),
    onSuccess: () => { toast(t('Name saved')); refreshProfile(); },
  });
  const cancel = useMutation({ mutationFn: () => api('DELETE', '/me/email'), onSuccess: () => { toast(t('Change cancelled')); refreshProfile(); } });
  const pending = q.data?.pending_email;
  return (
    <section className="card p-5" aria-label={t('Identity')}>
      <div className="flex items-center gap-4">
        <Avatar name={name} email={me.email} size="lg" />
        <div className="min-w-0">
          <div className="truncate text-lg font-semibold leading-tight">{me.name}</div>
          <div className="truncate text-sm text-stone-500">{me.email}</div>
        </div>
      </div>
      {own && <>
        <form className="mt-5" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <label className="label" htmlFor="pf-name">{t('Name')}</label>
          <div className="flex gap-2">
            <input id="pf-name" className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={80} required />
            <button className="btn-primary shrink-0" disabled={save.isPending || name.trim() === me.name || name.trim().length < 2}>{t('Save')}</button>
          </div>
          <ErrorBox error={save.error} />
        </form>
        <div className="mt-4">
          <div className="label" id="pf-email">{t('E-mail address')}</div>
          <div className="flex items-center gap-2">
            <div aria-labelledby="pf-email" role="group" className="min-w-0 flex-1 truncate rounded-md border border-stone-200 bg-stone-50 px-3 py-1.5 text-sm">{me.email}</div>
            <button type="button" className="btn-ghost shrink-0" onClick={() => setDialog('ask')}>{t('Change')}</button>
          </div>
          <p className="mt-1.5 text-xs text-stone-500">{t('Used to sign in and to receive your e-mails.')}</p>
          {pending && (
            <div role="status" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
              <span className="min-w-0 break-words">{t('Waiting for the code sent to {email}.', { email: pending.new_email })}</span>
              <span className="flex gap-1">
                <button type="button" className="btn-ghost" onClick={() => setDialog('code')}>{t('Enter the code')}</button>
                <button type="button" className="btn-ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{t('Cancel')}</button>
              </span>
            </div>
          )}
          <ErrorBox error={cancel.error ?? q.error} />
        </div>
      </>}
      {dialog && <EmailDialog start={dialog} pendingTo={pending?.new_email} canMail={q.data?.can_mail ?? true} onClose={() => setDialog(null)} />}
    </section>
  );
}

/** New address, proof that it is really them, then the code received at the new address. */
function EmailDialog({ start, pendingTo, canMail, onClose }: { start: 'ask' | 'code'; pendingTo?: string; canMail: boolean; onClose: () => void }) {
  const me = useMe();
  const toast = useToast();
  const [step, setStep] = useState(start);
  const [email, setEmail] = useState('');
  const [proof, setProof] = useState<'password' | 'code'>('password');
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const done = (address: string) => { toast(t('Your address is now {email}. Your other sessions were closed.', { email: address })); refreshProfile(); onClose(); };
  const ask = useMutation<{ email: string; confirm: boolean }>({
    mutationFn: () => post('/me/email', { email, [proof]: secret }),
    onSuccess: (r) => { if (!r.confirm) return done(r.email); setSecret(''); setCode(''); setStep('code'); refreshProfile(); },
  });
  const confirm = useMutation<{ email: string }>({ mutationFn: () => post('/me/email/confirm', { code }), onSuccess: (r) => done(r.email) });
  const blocked = !canMail && !isStaff(me);
  return (
    <Modal open onClose={onClose} title={t('Change my e-mail address')}>
      {blocked ? <p className="text-sm text-stone-600">{t('The panel cannot send e-mail yet: ask your host to change your address.')}</p> : step === 'ask' ? (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); ask.mutate(); }}>
          <div><label className="label" htmlFor="em-new">{t('New address')}</label>
            <input id="em-new" className="input" type="email" autoComplete="email" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <label className="label" htmlFor="em-proof">{proof === 'password' ? t('Your password') : t('Two-factor code')}</label>
              {me.totp && <button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => { setProof(proof === 'password' ? 'code' : 'password'); setSecret(''); }}>{proof === 'password' ? t('Use a two-factor code') : t('Use my password')}</button>}
            </div>
            {proof === 'password'
              ? <input key="password" id="em-proof" className="input" type="password" autoComplete="current-password" value={secret} onChange={(e) => setSecret(e.target.value)} required />
              : <input key="code" id="em-proof" className="input w-40 font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" value={secret} onChange={(e) => setSecret(e.target.value.replace(/\D/g, '').slice(0, 6))} required />}
          </div>
          {canMail
            ? <p className="text-sm text-stone-600">{t('We send a 6-digit code to the new address. Your current address stays valid until you enter it.')}</p>
            : <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">{t('This panel does not send e-mail yet, so the address changes at once, without a code. Check it carefully: you will sign in with it.')}</p>}
          <ErrorBox error={ask.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
            <button className="btn-primary" disabled={ask.isPending || !secret}>{canMail ? t('Send the code') : t('Change the address')}</button></div>
        </form>
      ) : (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); confirm.mutate(); }}>
          <p className="text-sm text-stone-600">{t('Enter the code sent to {email}. It is valid for 15 minutes.', { email: ask.data?.email ?? pendingTo ?? '' })}</p>
          <div><label className="label" htmlFor="em-code">{t('Code received')}</label>
            <input id="em-code" className="input w-40 font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} required /></div>
          <ErrorBox error={confirm.error} />
          <div className="flex flex-wrap justify-between gap-2">
            <button type="button" className="btn-ghost" onClick={() => { confirm.reset(); setStep('ask'); }}>{t('Another address or a new code')}</button>
            <button className="btn-primary" disabled={confirm.isPending || code.length !== 6}>{t('Confirm')}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function TwoFactor() {
  const me = useMe();
  const toast = useToast();
  const [setup, setSetup] = useState<any>(null);
  const [code, setCode] = useState('');
  const start = useMutation({ mutationFn: () => post('/me/2fa/setup'), onSuccess: setSetup });
  const enable = useMutation({
    mutationFn: () => post('/me/2fa/enable', { code }),
    onSuccess: () => { toast(t('Two-factor authentication on')); queryClient.invalidateQueries({ queryKey: ['me'] }); setSetup(null); },
  });
  return (
    <section className="card p-5">
      <h2 className="mb-1 font-semibold">{t('Two-factor authentication')}</h2>
      {me.totp ? <p className="text-sm text-emerald-700">{t('On. A code (or a passkey) is asked at each sign-in with a password or an e-mail code.')}</p> : !setup ? (
        <>
          <p className="mb-3 text-sm text-stone-600">{t('Use an app such as Google Authenticator, Microsoft Authenticator or Aegis.')}</p>
          <button className="btn-primary" onClick={() => start.mutate()} disabled={start.isPending}>{t('Set up')}</button>
          <ErrorBox error={start.error} />
        </>
      ) : (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); enable.mutate(); }}>
          <p className="text-sm text-stone-600">{t('1. Scan this code with your app.')}</p>
          <img src={setup.qr} alt={t('Setup QR code')} className="h-44 w-44 rounded border border-stone-200" />
          <p className="text-xs text-stone-500">{t('Or enter the key:')}{' '}<code className="font-mono">{setup.secret}</code></p>
          <label className="label" htmlFor="totp">{t('2. Enter the 6-digit code shown')}</label>
          <input id="totp" className="input w-40 font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} required />
          <ErrorBox error={enable.error} />
          <button className="btn-primary" disabled={enable.isPending || code.length !== 6}>{t('Turn on')}</button>
        </form>
      )}
    </section>
  );
}

interface Pref { family: string; label: string; locked: boolean; email: boolean; in_app: boolean }
const FAMILY_HINT: Record<string, string> = {
  security: t('Flaws, malware, blocked e-mail sending, certificates, server sign-ins, suspended tokens.'),
  server: t('Disk almost full, memory, load.'),
  operations: t('Deployments, failed backups and scheduled tasks.'),
  sites: t('Site down or back up, disk quota, suspension, announcements.'),
  account: t('New sign-in, new passkey.'),
};

/** What this person is told about, by e-mail and in the panel. A member of the team may turn everything off. */
function NotificationPrefs() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery<{ families: Pref[]; other_security_recipients: number | null }>({ queryKey: ['notification-prefs'], queryFn: () => get('/me/notification-prefs') });
  const m = useMutation({
    mutationFn: (p: { family?: string; email?: boolean; in_app?: boolean }) => api('PUT', '/me/notification-prefs', p),
    onSuccess: () => { toast(t('Preference saved')); for (const k of ['notification-prefs', 'team', 'notifications']) queryClient.invalidateQueries({ queryKey: [k] }); },
  });
  const families = q.data?.families ?? [];
  const free = families.filter((f) => !f.locked);
  const anyOn = free.some((f) => f.email || f.in_app);
  const securityOff = families.some((f) => f.family === 'security' && !f.email);
  const others = q.data?.other_security_recipients ?? null;
  const off = m.isPending || !!me.impersonatorId;
  const cell = (f: Pref, channel: 'email' | 'in_app', label: string): ReactNode => f.locked
    ? <span className="text-xs text-stone-500">{t('Always on')}</span>
    : <Switch checked={f[channel]} disabled={off} label={`${f.label} · ${label}`} onChange={(on) => m.mutate({ family: f.family, [channel]: on })} />;
  return (
    <section className="card p-5" aria-labelledby="notif-h">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id="notif-h" className="font-semibold">{t('What you are told about')}</h2>
          <p className="mt-1 text-sm text-stone-600">{isStaff(me) ? t('These choices are yours only, and each change is written to the audit log.') : t('Security and account messages always reach you.')}</p>
        </div>
        {free.length > 0 && <button type="button" className="btn-ghost" disabled={off} onClick={() => m.mutate({ email: !anyOn, in_app: !anyOn })}>{anyOn ? t('Turn everything off') : t('Turn everything on')}</button>}
      </div>
      {securityOff && others !== null && (
        <p role="status" className={`mt-4 rounded-md p-3 text-sm ${others ? 'bg-stone-50 text-stone-700' : 'bg-amber-50 text-amber-900'}`}>
          {others ? t('You no longer receive security alerts by e-mail. {n} other team member(s) still do.', { n: others }) : t('Nobody in the team receives security alerts by e-mail any more. Look at the Security page regularly.')}
        </p>
      )}
      {families.length > 0 && (
        <table className="mt-4 w-full text-sm">
          <thead><tr className="text-xs text-stone-500">
            <th scope="col" className="pb-2 text-left font-medium"><span className="sr-only">{t('Family')}</span></th>
            <th scope="col" className="w-20 pb-2 text-center font-medium">{t('E-mail')}</th>
            <th scope="col" className="w-20 pb-2 text-center font-medium">{t('Panel')}</th>
          </tr></thead>
          <tbody className="divide-y divide-stone-100 border-t border-stone-100">{families.map((f) => (
            <tr key={f.family}>
              <th scope="row" className="py-3 pr-3 text-left font-normal"><span className="font-medium">{f.label}</span>{FAMILY_HINT[f.family] && <span className="block text-xs text-stone-500">{FAMILY_HINT[f.family]}</span>}</th>
              <td className="py-3 text-center align-middle">{cell(f, 'email', t('E-mail'))}</td>
              <td className="py-3 text-center align-middle">{cell(f, 'in_app', t('Panel'))}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <p className="mt-3 text-xs text-stone-500">{t('Sign-in codes, invitations and password links are always sent: without them you could no longer sign in.')}</p>
      <ErrorBox error={m.error ?? q.error} />
    </section>
  );
}

function PasswordForm() {
  const toast = useToast();
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const m = useMutation({
    mutationFn: () => { if (f.next !== f.confirm) throw new ApiError(422, t('The two new passwords do not match')); return post('/me/password', { current: f.current, next: f.next }); },
    onSuccess: () => { toast(t('Password changed. Your other sessions were closed.')); setF({ current: '', next: '', confirm: '' }); },
  });
  return (
    <section className="card p-5">
      <h2 className="mb-3 font-semibold">{t('Password')}</h2>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <div><label className="label" htmlFor="pw-cur">{t('Current password')}</label><input id="pw-cur" className="input" type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label className="label" htmlFor="pw-new">{t('New (12 characters min.)')}</label><input id="pw-new" className="input" type="password" autoComplete="new-password" minLength={12} value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required /></div>
          <div><label className="label" htmlFor="pw-conf">Confirmation</label><input id="pw-conf" className="input" type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} required /></div>
        </div>
        <ErrorBox error={m.error} />
        <button className="btn-primary" disabled={m.isPending}>{t('Change the password')}</button>
      </form>
    </section>
  );
}

function Passkeys() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['passkeys'], queryFn: () => get('/me/passkeys') });
  const methods = useQuery<any>({ queryKey: ['auth-methods'], queryFn: () => get('/auth/methods'), staleTime: 60_000 });
  const [name, setName] = useState('');
  const supported = browserSupportsWebAuthn();
  const wrongOrigin = methods.data && methods.data.passkeyOrigin !== location.origin;
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['passkeys'] }); queryClient.invalidateQueries({ queryKey: ['me'] }); };
  const add = useMutation({
    mutationFn: async () => {
      const options = await post('/me/passkeys/register/options');
      let response;
      try { response = await startRegistration({ optionsJSON: options }); } catch (e) { throw passkeyError(e); }
      return post('/me/passkeys/register/verify', { name, response });
    },
    onSuccess: () => { toast(t('Passkey added')); setName(''); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/passkeys/${id}`),
    onSuccess: () => { toast(t('Passkey deleted')); refresh(); },
  });
  return (
    <section className="card p-5">
      <h2 className="mb-1 font-semibold">Clés d'accès</h2>
      <p className="mb-3 text-sm text-stone-600">Connectez-vous sans mot de passe avec l'empreinte, le visage ou le code de votre appareil, ou avec une clé de sécurité. Une clé d'accès vaut aussi second facteur : dès qu'elle est enregistrée, la connexion par mot de passe ou par code e-mail la demande (ou le code de l'application).</p>
      {me.impersonatorId ? <p className="text-sm text-stone-500">{t('Not available while signed in “as” someone else.')}</p>
        : !supported ? <p className="text-sm text-stone-500">Ce navigateur ne prend pas en charge les clés d'accès.</p>
        : wrongOrigin ? <p className="text-sm text-stone-500">Les clés d'accès s'enregistrent et s'utilisent uniquement à l'adresse {methods.data.passkeyOrigin}.</p>
        : (
          <form className="mb-4 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
            <div className="min-w-0 flex-1"><label className="label" htmlFor="passkey-name">{t('Key name')}</label>
              <input id="passkey-name" className="input" placeholder={t('e.g. Office computer')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} /></div>
            <button className="btn-primary" disabled={add.isPending}>{add.isPending ? t('Waiting for the device…') : t('Add a passkey')}</button>
          </form>
        )}
      <ErrorBox error={add.error ?? remove.error} />
      {q.data?.length ? (
        <ul className="divide-y divide-stone-100 text-sm" aria-label={t('Registered passkeys')}>{q.data.map((p: any) => (
          <li key={p.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="font-medium">{p.name}{p.backed_up && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-xs font-normal text-stone-600">{t('synced')}</span>}</div>
              <div className="text-xs text-stone-500">Ajoutée le {fmtDate(p.created_at)} · {p.last_used_at ? t('used on {value}', { value: fmtDate(p.last_used_at) }) : t('never used')}</div>
            </div>
            {!me.impersonatorId && <button className="btn-ghost text-red-700" aria-label={t('Delete the key “{name}”', { name: p.name })} disabled={remove.isPending}
              onClick={() => { if (confirm(t('Delete the passkey “{name}”? Also remember to remove it from the device or the password manager.', { name: p.name }))) remove.mutate(p.id); }}>{t('Delete')}</button>}
          </li>
        ))}</ul>
      ) : <p className="text-sm text-stone-500">Aucune clé d'accès.</p>}
    </section>
  );
}

/** Sessions the hosting team opened on this account (« sign in as »): when, who, why, and what they changed. */
function SupportAccess() {
  const q = useQuery({ queryKey: ['support-access'], queryFn: () => get('/me/support-access') });
  return (
    <section className="card p-5" aria-labelledby="support-h">
      <h2 id="support-h" className="mb-1 font-semibold">{t('Access by your host\'s team')}</h2>
      <p className="mb-3 text-sm text-stone-600">{t('Each time a member of the team signs in to your account to help you, it shows here with its reason. Their actions are in your activity log.')}</p>
      {!q.data ? null : q.data.length === 0 ? <p className="text-sm text-stone-500">{t('No access so far.')}</p> : (
        <div className="relative overflow-x-auto"><table className="w-full text-sm">
          <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">{t('Team member')}</th><th className="th">{t('Account')}</th><th className="th">{t('Reason')}</th><th className="th">{t('Changes')}</th></tr></thead>
          <tbody>{q.data.map((r: any) => (
            <tr key={r.id}>
              <td className="td whitespace-nowrap">{fmtDate(r.at)}</td>
              <td className="td">{r.staff ?? '—'}</td>
              <td className="td text-stone-600">{r.user}</td>
              <td className="td">{r.reason ?? '—'}</td>
              <td className="td tabular-nums">{r.read_only ? t('read-only') : r.changes}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}

const MODE_CHOICES: [Mode, string, typeof Sun][] = [['light', t('Light'), Sun], ['dark', t('Dark'), Moon], ['system', t('System'), Monitor]];

/** Mode and theme, saved on the account: they follow the user from one device to another. */
function AppearanceSection() {
  const ap = useAppearance();
  const set = useSetAppearance();
  const themes = useQuery<ThemeView[]>({ queryKey: ['themes'], queryFn: () => get('/themes') });
  const mode = ap.data?.mode ?? storedMode();
  const dark = typeof document !== 'undefined' && document.documentElement.dataset.mode === 'dark';
  const selected = ap.data?.choice ?? themes.data?.find((t) => t.is_default)?.slug;
  return (
    <section className="card p-5" aria-labelledby="appearance">
      <h2 id="appearance" className="mb-3 font-semibold">{t('Appearance')}</h2>
      <div role="radiogroup" aria-label="Mode" className="inline-flex rounded-md border border-line-strong/60 p-0.5">
        {MODE_CHOICES.map(([m, label, Icon]) => (
          <button key={m} role="radio" aria-checked={mode === m} onClick={() => set.mutate({ mode: m })}
            className={`inline-flex items-center gap-1.5 rounded-[7px] px-3 py-1 text-sm transition-colors duration-150 ${mode === m ? 'bg-inverse font-semibold text-on-inverse' : 'text-stone-600 hover:text-stone-900'}`}>
            <Icon className="h-3.5 w-3.5" />{label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-sm text-stone-500">{t('“System” follows the light or dark setting of your device.')}</p>
      {themes.data && themes.data.length > 1 && (
        <>
          <h3 className="mb-2 mt-5 text-sm font-semibold text-stone-700">{t('Theme')}</h3>
          <div role="radiogroup" aria-label={t('Theme')} className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {themes.data.map((theme) => (
              <button key={theme.slug} role="radio" aria-checked={selected === theme.slug} onClick={() => set.mutate({ theme: theme.is_default ? null : theme.slug })}
                className={`rounded-lg p-1.5 text-left ring-1 transition-shadow duration-150 ${selected === theme.slug ? 'ring-2 ring-brand-600' : 'ring-stone-200 hover:ring-stone-400'}`}>
                <ThemePreview p={dark ? theme.palettes.dark : theme.palettes.light} label="" />
                <span className="mt-1.5 block truncate px-0.5 text-sm font-medium">{theme.name}</span>
                <span className="block px-0.5 text-xs text-stone-500">{theme.is_default ? t('Default') : theme.author ? t('By {author}', { author: theme.author }) : '\u00a0'}</span>
              </button>
            ))}
          </div>
        </>
      )}
      <ErrorBox error={set.error} />
    </section>
  );
}

/** Simple or full view: the same panel with fewer or more details. */
function ViewSection() {
  const view = useView();
  const me = useMe();
  const opts: [UiMode, string, string][] = [
    ['simple', t('Simple view'), t('The essentials: sites, domains, mail, backups. Variables, scheduled tasks, SFTP accounts, the terminal and integrations are folded away.')],
    ['full', t('Full view'), t('Every page and every advanced setting, for developers.')],
  ];
  return (
    <section className="card p-5" aria-labelledby="view-h">
      <h2 id="view-h" className="mb-1 font-semibold">{t('Level of detail')}</h2>
      {me.impersonatorId && <p className="mb-2 text-xs text-stone-500">{t('In a support session the choice applies to you only, for this session.')}</p>}
      <div className="mt-2 space-y-2">{opts.map(([k, label, hint]) => (
        <label key={k} className={`flex cursor-pointer gap-2.5 rounded-lg border p-3 text-sm ${view.mode === k ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
          <input type="radio" name="ui-mode" className="mt-0.5" checked={view.mode === k} onChange={() => view.setMode(k)} />
          <span><span className="font-medium">{label}</span><span className="block text-stone-600">{hint}</span></span>
        </label>
      ))}</div>
    </section>
  );
}
