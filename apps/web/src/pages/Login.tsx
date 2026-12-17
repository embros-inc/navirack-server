import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { ApiError, get, post, queryClient } from '../api';
import { ErrorBox } from '../components/ui';
import { BrandMark, isDefaultBrand, useBranding } from '../components/Brand';
import { t } from '../i18n';

type Methods = { password: boolean; emailCode: boolean; passkey: boolean; passkeyOrigin: string };
type Factor = { totp: boolean; passkey: boolean; passkeyOptions?: any };

/** WebAuthn errors (cancelled prompt, unknown key) shown in plain French. */
export function passkeyError(e: unknown): Error {
  if (e instanceof ApiError) return e;
  const name = (e as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return new Error(t('Operation cancelled or timed out.'));
  if (name === 'InvalidStateError') return new Error(t('This passkey is already registered.'));
  return new Error(t('Passkey not available on this device or browser.'));
}

/** Six-digit code field: accepts a pasted code with spaces or dashes. */
export function CodeInput({ id, label, value, onChange, autoFocus }: { id: string; label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input id={id} className="input font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" title="6 chiffres"
        value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))} autoFocus={autoFocus} required />
    </div>
  );
}

/** Sign-in form. `onSignedIn` set: shown over a page whose session ended (no full-page layout, no navigation). */
export function LoginPage({ onSignedIn, knownEmail }: { onSignedIn?: (user: { id: number }) => void; knownEmail?: string } = {}) {
  const brand = useBranding();
  const methodsQ = useQuery<Methods>({ queryKey: ['auth-methods'], queryFn: () => get('/auth/methods'), staleTime: 60_000 });
  const methods: Methods = methodsQ.data ?? { password: true, emailCode: false, passkey: false, passkeyOrigin: '' };
  const passkeyAvailable = methods.passkey && methods.passkeyOrigin === location.origin && browserSupportsWebAuthn();
  const [mode, setMode] = useState<'password' | 'email' | 'code'>('password');
  const [email, setEmail] = useState(() => knownEmail ?? new URLSearchParams(location.search).get('email') ?? '');
  const passwordJustSet = new URLSearchParams(location.search).has('password-set');
  const [password, setPassword] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [totp, setTotp] = useState('');
  const [factor, setFactor] = useState<Factor | null>(null);
  const [resendIn, setResendIn] = useState(0);

  useEffect(() => { if (methodsQ.data && !methodsQ.data.password && methodsQ.data.emailCode && mode === 'password') setMode('email'); }, [methodsQ.data, mode]);
  useEffect(() => { if (resendIn <= 0) return; const t = setTimeout(() => setResendIn(resendIn - 1), 1000); return () => clearTimeout(t); }, [resendIn]);

  const done = (user?: any) => { if (onSignedIn) onSignedIn(user); else queryClient.invalidateQueries({ queryKey: ['me'] }); };
  const onFactor = (e: any) => { if (e?.details?.secondFactor || e?.details?.totp) setFactor({ totp: !!(e.details.totp ?? true), passkey: !!e.details.passkey, passkeyOptions: e.details.passkeyOptions }); };

  /** First factor (password or e-mail code) with the optional second factor. */
  const submit = (second: { code?: string; passkey?: any }) => mode === 'code'
    ? post('/auth/email-code/verify', { email, code: emailCode, totp: second.code, passkey: second.passkey })
    : post('/auth/login', { email, password, code: second.code, passkey: second.passkey });

  const signIn = useMutation({ mutationFn: () => submit({ code: factor?.totp && totp ? totp : undefined }), onSuccess: done, onError: onFactor });
  const secondPasskey = useMutation({
    mutationFn: async () => {
      let response;
      try { response = await startAuthentication({ optionsJSON: factor!.passkeyOptions }); } catch (e) { throw passkeyError(e); }
      return submit({ passkey: response });
    },
    onSuccess: done, onError: onFactor,
  });
  const sendCode = useMutation({
    mutationFn: () => post('/auth/email-code', { email }),
    onSuccess: (r: any) => { setMode('code'); setEmailCode(''); setFactor(null); setResendIn(r?.resendAfterSeconds ?? 60); },
  });
  const passkeyLogin = useMutation({
    mutationFn: async () => {
      const options = await post('/auth/passkey/options');
      let response;
      try { response = await startAuthentication({ optionsJSON: options }); } catch (e) { throw passkeyError(e); }
      return post('/auth/passkey/verify', { response });
    },
    onSuccess: done,
  });

  const switchTo = (m: 'password' | 'email') => { setMode(m); setFactor(null); setTotp(''); signIn.reset(); sendCode.reset(); secondPasskey.reset(); };
  const pending = signIn.isPending || sendCode.isPending || passkeyLogin.isPending || secondPasskey.isPending;
  const waitingForTotp = factor?.totp && !totp;
  const error = sendCode.error ?? passkeyLogin.error ?? secondPasskey.error ?? (waitingForTotp ? null : signIn.error);

  return (
    <div className={onSignedIn ? 'fixed inset-0 z-[60] flex items-center justify-center bg-stone-900/50 p-4 backdrop-blur-sm' : 'flex min-h-screen items-center justify-center bg-stone-50 p-4'}>
      <form role={onSignedIn ? 'dialog' : undefined} aria-modal={onSignedIn ? true : undefined} aria-labelledby={onSignedIn ? 'relogin-title' : undefined} className="card w-full max-w-sm space-y-4 p-7 shadow-pop" onSubmit={(e) => { e.preventDefault(); if (mode === 'email') sendCode.mutate(); else signIn.mutate(); }}>
        <div>
          {isDefaultBrand(brand)
            ? <h1 className="mb-3"><img src="/brand/navirack-proue-logo-clair.svg" alt={brand.product_name} className="h-10 w-auto" /></h1>
            : <><div className="mb-4"><BrandMark b={brand} size="lg" /></div><h1 className="text-xl font-semibold">{brand.product_name}</h1></>}
          {onSignedIn
            ? <p id="relogin-title" className="text-sm text-stone-600">{t('Your session has ended. Sign in again to continue: the page and what you typed stay as they are.')}</p>
            : <p className="text-sm text-stone-500">{t('Sign in to manage your sites.')}</p>}
        </div>

        {passwordJustSet && <p className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-800" role="status">{t('Password saved. Sign in with it.')}</p>}

        <div><label className="label" htmlFor="email">Adresse e-mail</label>
          <input id="email" className="input" type="email" autoComplete="username webauthn" value={email} onChange={(e) => { setEmail(e.target.value); if (mode === 'code') switchTo('email'); }} readOnly={!!factor} required /></div>

        {mode === 'password' && <div><label className="label" htmlFor="pw">{t('Password')}</label><input id="pw" className="input" type="password" autoComplete="current-password" autoFocus={!!onSignedIn} value={password} onChange={(e) => setPassword(e.target.value)} readOnly={!!factor} required /></div>}

        {mode === 'code' && (
          <div className="space-y-2">
            <p className="rounded-md bg-stone-50 p-3 text-sm text-stone-600" role="status">Si un compte correspond à cette adresse, un code à 6 chiffres vient d'y être envoyé. Il est valable 10 minutes.</p>
            <CodeInput id="email-code" label={t('Code received by e-mail')} value={emailCode} onChange={setEmailCode} autoFocus={!factor} />
            {!factor && <div className="flex justify-between text-xs">
              <button type="button" className="text-stone-600 underline disabled:no-underline disabled:opacity-60" disabled={resendIn > 0 || pending} onClick={() => sendCode.mutate()}>{resendIn > 0 ? t('Resend the code ({resendIn} s)', { resendIn }) : t('Resend the code')}</button>
              <button type="button" className="text-stone-600 underline" onClick={() => switchTo('email')}>Changer d'adresse</button>
            </div>}
          </div>
        )}

        {factor && (
          <div className="space-y-3 rounded-md border border-stone-200 p-3">
            <p className="text-sm font-medium">Second facteur requis</p>
            {factor.totp && <CodeInput id="code" label={t('Authenticator app code')} value={totp} onChange={setTotp} autoFocus />}
            {factor.passkey && <button type="button" className="btn-ghost w-full justify-center" onClick={() => secondPasskey.mutate()} disabled={pending}>{secondPasskey.isPending ? t('Checking…') : t('Use a passkey')}</button>}
          </div>
        )}

        <ErrorBox error={error} />

        {(!factor || factor.totp) && (
          <button className="btn-primary w-full justify-center" disabled={pending}>
            {mode === 'email' ? (sendCode.isPending ? 'Envoi…' : t('Get a code by e-mail')) : signIn.isPending ? t('Signing in…') : 'Se connecter'}
          </button>
        )}

        {!factor && (
          <div className="space-y-2 border-t border-stone-100 pt-4">
            {mode === 'password' && methods.emailCode && <button type="button" className="btn-ghost w-full justify-center" onClick={() => switchTo('email')}>{t('Get a code by e-mail')}</button>}
            {mode !== 'password' && methods.password && <button type="button" className="btn-ghost w-full justify-center" onClick={() => switchTo('password')}>{t('Sign in with a password')}</button>}
            {passkeyAvailable && <button type="button" className="btn-ghost w-full justify-center" onClick={() => { signIn.reset(); sendCode.reset(); passkeyLogin.mutate(); }} disabled={pending}>{passkeyLogin.isPending ? t('Checking…') : t('Sign in with a passkey')}</button>}
          </div>
        )}

        {(brand.support_email || brand.support_url) && <p className="text-center text-xs text-stone-500">Besoin d'aide ? {brand.support_url ? <a className="underline" href={brand.support_url}>{brand.support_email ?? 'Support'}</a> : <a className="underline" href={`mailto:${brand.support_email}`}>{brand.support_email}</a>}</p>}
      </form>
    </div>
  );
}
