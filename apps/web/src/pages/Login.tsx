import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { post, queryClient } from '../api';
import { ErrorBox } from '../components/ui';

export function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const m = useMutation({
    mutationFn: () => post('/auth/login', { email, password }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['me'] }),
  });
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form className="card w-full max-w-sm space-y-4 p-6" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <div>
          <h1 className="text-lg font-semibold">Gestionnaire de sites</h1>
          <p className="text-sm text-stone-500">Connectez-vous pour gérer vos sites.</p>
        </div>
        <div><label className="label" htmlFor="email">Adresse e-mail</label><input id="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
        <div><label className="label" htmlFor="pw">Mot de passe</label><input id="pw" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></div>
        <ErrorBox error={m.error} />
        <button className="btn-primary w-full justify-center" disabled={m.isPending}>{m.isPending ? 'Connexion…' : 'Se connecter'}</button>
      </form>
    </div>
  );
}
