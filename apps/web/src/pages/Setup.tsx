/**
 * First connection to a new panel: installation code, account and password, second factor. Shown instead of the sign-in
 * page until it is done, so nobody has to type a command or receive an e-mail (no SMTP relay exists yet at this point).
 * The link printed by the installer carries the code in its fragment, read here and removed from the address bar.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { ArrowRight, Check, Eye, EyeOff, Globe, KeyRound, Link2, Mail } from 'lucide-react';
import { get, post, queryClient } from '../api';
import { ErrorBox, Loading } from '../components/ui';
import type { Me } from '../me';
import { CodeInput, passkeyError } from './Login';
import { t } from '../i18n';

const STEPS = [t('Code'), t('Account'), t('Protection')];

/** Groups of four, as the installer prints it. */
const formatCode = (v: string) => (v.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12).match(/.{1,4}/g) ?? []).join('-');

function Stepper({ step }: { step: number }) {
  return (
    <ol className="flex items-center gap-2" aria-label={t('Steps')}>
      {STEPS.map((label, i) => {
        const done = i < step, now = i === step;
        return (
          <li key={label} aria-current={now ? 'step' : undefined} className={`flex items-center gap-2 ${i < STEPS.length - 1 ? 'flex-1' : ''}`}>
            <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${done ? 'bg-inverse text-on-inverse' : now ? 'bg-brand-600 text-brand-ink' : 'border border-line-strong text-stone-600'}`}>
              {done ? <Check aria-hidden className="h-3.5 w-3.5" strokeWidth={3} /> : i + 1}
            </span>
            <span className={`text-[13px] ${now ? 'font-semibold text-stone-900' : 'text-stone-500'}`}>{label}{done && <span className="sr-only"> ({t('done')})</span>}</span>
            {i < STEPS.length - 1 && <span aria-hidden className={`h-px flex-1 ${done ? 'bg-stone-400' : 'bg-stone-200'}`} />}
          </li>
        );
      })}
    </ol>
  );
}

const Title = ({ children, intro }: { children: ReactNode; intro: ReactNode }) => (
  <div><h1 className="text-lg font-semibold">{children}</h1><p className="mt-1 text-sm text-stone-600">{intro}</p></div>
);

function CodeStep({ initial, onDone }: { initial: string; onDone: (code: string, email: string) => void }) {
  const [code, setCode] = useState(formatCode(initial));
  const check = useMutation<{ email: string }, Error, string>({ mutationFn: (c) => post('/auth/setup/check', { code: c }), onSuccess: (r, c) => onDone(c, r.email) });
  // Opened from the installer's link: nothing to type.
  useEffect(() => { if (code.length === 14) check.mutate(code); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); check.mutate(code); }}>
      <Title intro={t('This panel is new and has no owner yet. The installation code proves that it is yours.')}>{t('Welcome to Navirack')}</Title>
      <div>
        <label className="label" htmlFor="setup-code">{t('Installation code')}</label>
        <input id="setup-code" className="input font-mono text-base tracking-wider" value={code} onChange={(e) => { setCode(formatCode(e.target.value)); check.reset(); }}
          placeholder="XXXX-XXXX-XXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus required aria-describedby="setup-code-help" />
        <p id="setup-code-help" className="mt-1.5 text-xs text-stone-500">{t('It is shown at the very end of the installation, under the address of the panel.')}</p>
      </div>
      <ErrorBox error={check.error} />
      <button className="btn-primary w-full justify-center" disabled={code.length !== 14 || check.isPending}>{check.isPending ? t('Checking…') : t('Continue')}</button>
      <details className="text-xs text-stone-600">
        <summary className="cursor-pointer">{t('I no longer have this code')}</summary>
        <p className="mt-2">{t('On the server, this command shows a new one:')} <code className="font-mono">sudo navirack setup-code</code></p>
      </details>
    </form>
  );
}

function AccountStep({ code, knownEmail, onDone }: { code: string; knownEmail: string; onDone: () => void }) {
  const [f, setF] = useState({ name: '', email: knownEmail, password: '', confirm: '' });
  const [show, setShow] = useState(false);
  const mismatch = f.confirm.length > 0 && f.confirm !== f.password;
  const save = useMutation({ mutationFn: () => post('/auth/setup', { code, name: f.name, email: f.email, password: f.password }), onSuccess: onDone });
  const type = show ? 'text' : 'password';
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!mismatch) save.mutate(); }}>
      <Title intro={t('You will sign in with this address and this password. No e-mail is sent.')}>{t('Create your account')}</Title>
      <div><label className="label" htmlFor="setup-name">{t('Your name')}</label>
        <input id="setup-name" className="input" autoComplete="name" maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required autoFocus /></div>
      <div><label className="label" htmlFor="setup-email">{t('E-mail address')}</label>
        <input id="setup-email" className="input" type="email" autoComplete="username" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required /></div>
      <div>
        <div className="flex items-baseline justify-between"><label className="label" htmlFor="setup-pw">{t('Password')}</label>
          <button type="button" className="inline-flex items-center gap-1 text-xs text-stone-600 hover:text-stone-900" aria-pressed={show} onClick={() => setShow(!show)}>
            {show ? <EyeOff aria-hidden className="h-3.5 w-3.5" /> : <Eye aria-hidden className="h-3.5 w-3.5" />}{show ? t('Hide') : t('Show')}</button></div>
        <input id="setup-pw" className="input" type={type} autoComplete="new-password" minLength={12} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required aria-describedby="setup-pw-help" />
        <p id="setup-pw-help" className={`mt-1 text-xs ${f.password.length >= 12 ? 'text-emerald-700' : 'text-stone-500'}`}>{t('12 characters at least. A short sentence works well.')}</p>
      </div>
      <div><label className="label" htmlFor="setup-pw2">{t('Confirm the password')}</label>
        <input id="setup-pw2" className="input" type={type} autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} required aria-invalid={mismatch} />
        {mismatch && <p className="mt-1 text-xs text-red-700">{t('The two passwords differ.')}</p>}</div>
      <ErrorBox error={save.error} />
      <button className="btn-primary w-full justify-center" disabled={save.isPending || f.password.length < 12 || f.confirm !== f.password}>{save.isPending ? t('Saving…') : t('Continue')}</button>
    </form>
  );
}

function ProtectionStep({ onDone }: { onDone: () => void }) {
  const methods = useQuery<{ passkeyOrigin: string }>({ queryKey: ['auth-methods'], queryFn: () => get('/auth/methods'), staleTime: 60_000 });
  const canPasskey = methods.data?.passkeyOrigin === location.origin && browserSupportsWebAuthn();
  const [code, setCode] = useState('');
  const setup = useMutation<{ qr: string; secret: string }>({ mutationFn: () => post('/me/2fa/setup') });
  useEffect(() => { setup.mutate(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const enable = useMutation({ mutationFn: () => post('/me/2fa/enable', { code }), onSuccess: onDone });
  const passkey = useMutation({
    mutationFn: async () => {
      const options = await post('/me/passkeys/register/options');
      let response;
      try { response = await startRegistration({ optionsJSON: options }); } catch (e) { throw passkeyError(e); }
      return post('/me/passkeys/register/verify', { response, name: t('My device') });
    },
    onSuccess: onDone,
  });
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); enable.mutate(); }}>
      <Title intro={t('Even with your password, nobody can sign in without your phone.')}>{t('Protect your account')}</Title>
      <ol className="space-y-4 text-sm">
        <li><b className="font-semibold">1.</b> {t('Install an authenticator app on your phone, for example Google Authenticator or Microsoft Authenticator.')}</li>
        <li>
          <b className="font-semibold">2.</b> {t('In the app, add an account and scan this code.')}
          <div className="mt-3 flex justify-center">
            {setup.data ? <img src={setup.data.qr} alt={t('Setup QR code')} className="h-44 w-44 rounded border border-stone-200" /> : <div className="h-44 w-44 rounded bg-stone-100" />}
          </div>
          {setup.data && <details className="mt-2 text-xs text-stone-600"><summary className="cursor-pointer">{t('I cannot scan it')}</summary><p className="mt-1.5">{t('Type this key in the app:')} <code className="break-all font-mono">{setup.data.secret}</code></p></details>}
        </li>
        <li><b className="font-semibold">3.</b> <span id="setup-totp-label">{t('Type the 6 digits that the app shows.')}</span>
          <div className="mt-2"><CodeInput id="setup-totp" label={t('Authenticator app code')} value={code} onChange={setCode} /></div></li>
      </ol>
      <ErrorBox error={setup.error ?? enable.error ?? passkey.error} />
      <button className="btn-primary w-full justify-center" disabled={enable.isPending || code.length !== 6}>{enable.isPending ? t('Checking…') : t('Finish')}</button>
      {canPasskey && (
        <div className="border-t border-stone-100 pt-4">
          <button type="button" className="btn-ghost w-full justify-center" disabled={passkey.isPending} onClick={() => passkey.mutate()}><KeyRound aria-hidden className="h-4 w-4" />{t('Use a passkey instead')}</button>
          <p className="mt-1.5 text-center text-xs text-stone-500">{t('Fingerprint, face or PIN of this device. It only works at this address of the panel.')}</p>
        </div>
      )}
    </form>
  );
}

function DoneStep() {
  const next = [
    { to: '/settings/email', Icon: Mail, title: t('Set up e-mail sending'), text: t('Required for alerts, invitations and lost passwords.') },
    { to: '/settings/address', Icon: Link2, title: t('Change the address of the panel'), text: t('If you want another name than {host}.', { host: location.host }) },
    { to: '/sites', Icon: Globe, title: t('Create a first site'), text: t('WordPress, files or a Git repository.') },
  ];
  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-emerald-50 text-emerald-700"><Check aria-hidden className="h-5 w-5" strokeWidth={2.5} /></span>
        <Title intro={t('Next time, sign in at this address with your e-mail address and your password.')}>{t('Your panel is ready')}</Title>
      </div>
      <ul className="divide-y divide-stone-100 border-y border-stone-100">
        {next.map(({ to, Icon, title, text }) => (
          <li key={to}><Link to={to} className="group flex items-center gap-3 py-3">
            <Icon aria-hidden className="h-4 w-4 shrink-0 text-stone-500" />
            <span className="min-w-0 flex-1"><span className="block text-sm font-medium group-hover:underline">{title}</span><span className="block text-xs text-stone-500">{text}</span></span>
            <ArrowRight aria-hidden className="h-4 w-4 shrink-0 text-stone-400" />
          </Link></li>
        ))}
      </ul>
      <Link to="/" className="btn-primary w-full justify-center">{t('Open the panel')}</Link>
    </div>
  );
}

export function SetupPage({ me }: { me?: Me }) {
  const [fragment] = useState(() => location.hash.slice(1));
  useEffect(() => { if (location.hash) history.replaceState(history.state, '', location.pathname); }, []);
  const state = useQuery<{ pending: boolean }>({ queryKey: ['first-setup'], queryFn: () => get('/auth/setup'), enabled: !me, retry: false, staleTime: Infinity, refetchOnWindowFocus: false });
  const [account, setAccount] = useState<{ code: string; email: string } | null>(null);
  const [created, setCreated] = useState(false);
  const [finished, setFinished] = useState(false);
  const refreshMe = () => queryClient.invalidateQueries({ queryKey: ['me'] });
  // Signed in by the server; if this browser refused the session (plain HTTP), the usual sign-in page explains itself.
  const accountDone = async () => {
    setCreated(true);
    queryClient.setQueryData(['first-setup'], { pending: false });
    try { await queryClient.fetchQuery({ queryKey: ['me'], queryFn: () => get('/me'), staleTime: 0, retry: false }); } catch { location.replace(`/login?email=${encodeURIComponent(account!.email)}&password-set=1`); }
  };

  let step: number;
  if (finished) step = 3;
  else if (me) {
    if (me.require2fa) step = 2; // also when the page was closed or reloaded before the second factor
    else if (created) step = 3;  // a panel that does not require a second factor
    else return <Navigate to="/" replace />;
  } else if (created) return <Loading />;
  else if (!state.data) return <Loading error={state.error} />;
  else if (!state.data.pending && !account) return <Navigate to="/login" replace />;
  else step = account ? 1 : 0;

  return (
    <main className="flex min-h-screen items-center justify-center bg-stone-50 p-4">
      <div className="w-full max-w-md">
        <div className="card space-y-6 p-6 shadow-pop sm:p-7">
          <img src="/brand/navirack-proue-logo-clair.svg" alt="Navirack" className="h-10 w-auto" />
          {step < 3 && <Stepper step={step} />}
          {step === 0 && <CodeStep initial={fragment} onDone={(code, email) => setAccount({ code, email })} />}
          {step === 1 && <AccountStep code={account!.code} knownEmail={account!.email} onDone={accountDone} />}
          {step === 2 && <ProtectionStep onDone={() => { setFinished(true); refreshMe(); }} />}
          {step === 3 && <DoneStep />}
        </div>
      </div>
    </main>
  );
}
