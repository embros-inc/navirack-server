import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { post, queryClient } from '../api';
import { ErrorBox } from '../components/ui';
import { BrandMark, useBranding } from '../components/Brand';

export function LoginPage() {
  const brand = useBranding();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const m = useMutation({
    mutationFn: () => post('/auth/login', { email, password, code: needCode ? code : undefined }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['me'] }),
    onError: (e: any) => { if (e.details?.totp) setNeedCode(true); },
  });
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-stone-100 via-stone-50 to-brand-50 p-4">
      <form className="card w-full max-w-sm space-y-4 p-7 shadow-lg" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <div>
          <div className="mb-4"><BrandMark b={brand} size="lg" /></div>
          <h1 className="text-lg font-semibold">{brand.product_name}</h1>
          <p className="text-sm text-stone-500">Connectez-vous pour gérer vos sites.</p>
        </div>
        <div><label className="label" htmlFor="email">Adresse e-mail</label><input id="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
        <div><label className="label" htmlFor="pw">Mot de passe</label><input id="pw" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></div>
        {needCode && <div><label className="label" htmlFor="code">Code de l'application d'authentification</label><input id="code" className="input font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus required /></div>}
        {!(needCode && !code) && <ErrorBox error={m.error} />}
        <button className="btn-primary w-full justify-center" disabled={m.isPending}>{m.isPending ? 'Connexion…' : 'Se connecter'}</button>
        {(brand.support_email || brand.support_url) && <p className="text-center text-xs text-stone-500">Besoin d'aide ? {brand.support_url ? <a className="underline" href={brand.support_url}>{brand.support_email ?? 'Support'}</a> : <a className="underline" href={`mailto:${brand.support_email}`}>{brand.support_email}</a>}</p>}
      </form>
    </div>
  );
}
