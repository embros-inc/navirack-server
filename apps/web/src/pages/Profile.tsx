import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ApiError, api, get, post, queryClient } from '../api';
import { useQuery } from '@tanstack/react-query';
import { ErrorBox, PageHeader, useToast } from '../components/ui';
import { useMe } from '../me';

export function ProfilePage({ forced = false }: { forced?: boolean }) {
  const me = useMe();
  const toast = useToast();
  const [setup, setSetup] = useState<any>(null);
  const [code, setCode] = useState('');
  const start = useMutation({ mutationFn: () => post('/me/2fa/setup'), onSuccess: setSetup });
  const enable = useMutation({
    mutationFn: () => post('/me/2fa/enable', { code }),
    onSuccess: () => { toast('Double authentification activée'); queryClient.invalidateQueries({ queryKey: ['me'] }); setSetup(null); },
  });
  return (
    <>
      <PageHeader title="Mon profil" subtitle={`${me.name} · ${me.email}`} />
      {forced && <p className="mb-4 rounded-md bg-amber-50 p-3 text-sm text-amber-900">Votre rôle donne accès à tous les clients : la double authentification est obligatoire avant de continuer.</p>}
      <section className="card max-w-xl p-5">
        <h2 className="mb-1 font-semibold">Double authentification</h2>
        {me.totp ? <p className="text-sm text-emerald-700">Active. Un code vous est demandé à chaque connexion.</p> : !setup ? (
          <>
            <p className="mb-3 text-sm text-stone-600">Utilisez une application comme Google Authenticator, Microsoft Authenticator ou Aegis.</p>
            <button className="btn-primary" onClick={() => start.mutate()} disabled={start.isPending}>Configurer</button>
            <ErrorBox error={start.error} />
          </>
        ) : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); enable.mutate(); }}>
            <p className="text-sm text-stone-600">1. Scannez ce code avec votre application.</p>
            <img src={setup.qr} alt="QR code de configuration" className="h-44 w-44 rounded border border-stone-200" />
            <p className="text-xs text-stone-500">Ou saisissez la clé : <code className="font-mono">{setup.secret}</code></p>
            <label className="label" htmlFor="totp">2. Saisissez le code à 6 chiffres affiché</label>
            <input id="totp" className="input w-40 font-mono tracking-widest" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required />
            <ErrorBox error={enable.error} />
            <button className="btn-primary" disabled={enable.isPending || code.length !== 6}>Activer</button>
          </form>
        )}
      </section>
      {!forced && !me.impersonatorId && <PasswordForm />}
      {!forced && <NotificationPrefs />}
    </>
  );
}

function PasswordForm() {
  const toast = useToast();
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const m = useMutation({
    mutationFn: () => { if (f.next !== f.confirm) throw new ApiError(422, 'Les deux nouveaux mots de passe ne correspondent pas'); return post('/me/password', { current: f.current, next: f.next }); },
    onSuccess: () => { toast('Mot de passe modifié. Vos autres sessions ont été fermées.'); setF({ current: '', next: '', confirm: '' }); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-3 font-semibold">Mot de passe</h2>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <div><label className="label" htmlFor="pw-cur">Mot de passe actuel</label><input id="pw-cur" className="input" type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required /></div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label className="label" htmlFor="pw-new">Nouveau (12 caractères min.)</label><input id="pw-new" className="input" type="password" autoComplete="new-password" minLength={12} value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required /></div>
          <div><label className="label" htmlFor="pw-conf">Confirmation</label><input id="pw-conf" className="input" type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} required /></div>
        </div>
        <ErrorBox error={m.error} />
        <button className="btn-primary" disabled={m.isPending}>Changer le mot de passe</button>
      </form>
    </section>
  );
}

function NotificationPrefs() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['notification-prefs'], queryFn: () => get('/me/notification-prefs') });
  const m = useMutation({
    mutationFn: (p: { family: string; email: boolean }) => api('PUT', '/me/notification-prefs', p),
    onSuccess: () => { toast('Préférence enregistrée'); queryClient.invalidateQueries({ queryKey: ['notification-prefs'] }); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-1 font-semibold">Notifications par e-mail</h2>
      <p className="mb-3 text-sm text-stone-600">Toutes les alertes restent visibles dans le panneau (cloche). Les e-mails de sécurité et de compte ne peuvent pas être désactivés.</p>
      <ul className="space-y-2">
        {(q.data ?? []).map((p: any) => (
          <li key={p.family}><label className={`flex items-center justify-between gap-3 text-sm ${p.locked ? 'text-stone-500' : ''}`}>
            <span>{p.label}</span>
            <input type="checkbox" className="h-4 w-4" checked={p.email} disabled={p.locked || m.isPending} onChange={(e) => m.mutate({ family: p.family, email: e.target.checked })} aria-label={`E-mails : ${p.label}`} />
          </label></li>
        ))}
      </ul>
      <ErrorBox error={m.error} />
    </section>
  );
}
