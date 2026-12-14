import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { post } from '../api';
import { ErrorBox } from '../components/ui';
import { t } from '../i18n';

type LinkInfo = { email: string; name: string; purpose: 'setup' | 'invitation' | 'reset'; expires_at: string };

/**
 * Public page of the one-time link to choose one's password (first administrator, invited users). The token is in
 * the URL fragment: it is read here and removed from the address bar, so it does not stay in the history.
 */
export function SetPasswordPage() {
  const [token] = useState(() => location.hash.slice(1));
  useEffect(() => { if (location.hash) history.replaceState(null, '', location.pathname); }, []);
  const info = useQuery<LinkInfo>({ queryKey: ['password-link', token], queryFn: () => post('/auth/password-link/check', { token }), enabled: token.length >= 20, retry: false });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const mismatch = confirm.length > 0 && confirm !== password;
  const save = useMutation({
    mutationFn: () => post('/auth/password-link', { token, password }),
    onSuccess: (r: any) => { location.replace(`/login?email=${encodeURIComponent(r.email)}&password-set=1`); },
  });

  return (
    <div className="flex min-h-screen items-center justify-center bg-stone-50 p-4">
      <form className="card w-full max-w-sm space-y-4 p-7" onSubmit={(e) => { e.preventDefault(); if (!mismatch) save.mutate(); }}>
        <h1 className="mb-3"><img src="/brand/navirack-proue-logo-clair.svg" alt="Navirack" className="h-10 w-auto" /></h1>
        {token.length < 20 && <p className="text-sm text-stone-600">{t('This page opens from the link you received. Open the whole link again.')}</p>}
        {info.isLoading && <p className="text-sm text-stone-500">{t('Checking the link…')}</p>}
        <ErrorBox error={info.error} />
        {info.data && <>
          <div>
            <h2 className="text-lg font-semibold">{info.data.purpose === 'setup' ? t('Welcome to Navirack') : t('Choose your password')}</h2>
            <p className="text-sm text-stone-500">{t('Account: {email}. Choose a password of at least 12 characters. This link works only once.', { email: info.data.email })}</p>
          </div>
          <input type="email" className="hidden" autoComplete="username" value={info.data.email} readOnly />
          <div><label className="label" htmlFor="new-pw">{t('New password')}</label>
            <input id="new-pw" className="input" type="password" autoComplete="new-password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus /></div>
          <div><label className="label" htmlFor="confirm-pw">{t('Confirm the password')}</label>
            <input id="confirm-pw" className="input" type="password" autoComplete="new-password" minLength={12} value={confirm} onChange={(e) => setConfirm(e.target.value)} required aria-invalid={mismatch} />
            {mismatch && <p className="mt-1 text-xs text-red-700">{t('The two passwords differ.')}</p>}</div>
          <ErrorBox error={save.error} />
          <button className="btn-primary w-full justify-center" disabled={save.isPending || mismatch || password.length < 12}>{save.isPending ? t('Saving…') : t('Save my password')}</button>
          {info.data.purpose === 'setup' && <p className="text-xs text-stone-500">{t('Next step: sign in, then add a second factor (authenticator app or passkey), which is required for the team.')}</p>}
        </>}
      </form>
    </div>
  );
}
