import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ApiError, api, get, post, queryClient } from '../api';
import { useQuery } from '@tanstack/react-query';
import { ErrorBox, fmtDate, PageHeader, SecretOnce, useToast } from '../components/ui';
import { hasFeature, useMe } from '../me';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { passkeyError } from './Login';
import { Monitor, Moon, Sun } from 'lucide-react';
import { ThemePreview } from '../components/ThemePreview';
import { useAppearance, useSetAppearance, storedMode, type Mode, type ThemeView } from '../theme';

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
      {forced && <p className="mb-4 rounded-md bg-amber-50 p-3 text-sm text-amber-900">Votre rôle donne accès à tous les clients : la double authentification (application d'authentification ou clé d'accès) est obligatoire avant de continuer.</p>}
      {!forced && <AppearanceSection />}
      <section className={`card max-w-xl p-5 ${forced ? '' : 'mt-4'}`}>
        <h2 className="mb-1 font-semibold">Double authentification</h2>
        {me.totp ? <p className="text-sm text-emerald-700">Active. Un code (ou une clé d'accès) vous est demandé à chaque connexion par mot de passe ou par code e-mail.</p> : !setup ? (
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
            <input id="totp" className="input w-40 font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} required />
            <ErrorBox error={enable.error} />
            <button className="btn-primary" disabled={enable.isPending || code.length !== 6}>Activer</button>
          </form>
        )}
      </section>
      <Passkeys />
      {!forced && !me.impersonatorId && <PasswordForm />}
      {!forced && <NotificationPrefs />}
      {!forced && hasFeature(me, 'api_tokens') && <ApiTokens />}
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

function ApiTokens() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['tokens'], queryFn: () => get('/me/tokens') });
  const [name, setName] = useState('');
  const [write, setWrite] = useState(false);
  const [days, setDays] = useState('90');
  const [created, setCreated] = useState<any>(null);
  const create = useMutation<any>({
    mutationFn: () => post('/me/tokens', { name, read_only: !write, expires_days: days === 'never' ? null : Number(days) }),
    onSuccess: (t) => { setCreated(t); setName(''); setWrite(false); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  const resume = useMutation({
    mutationFn: (id: number) => post(`/me/tokens/${id}/resume`),
    onSuccess: () => { toast('Jeton réactivé'); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  const revoke = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/tokens/${id}`),
    onSuccess: () => { toast('Jeton révoqué'); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-1 font-semibold">Jetons d'API</h2>
      <p className="mb-3 text-sm text-stone-600">Pour vos scripts et outils : en-tête <code className="text-xs">Authorization: Bearer gsm_…</code>. Un jeton a vos droits, jamais plus, et ne peut pas modifier votre compte. Pour un agent IA compatible MCP : serveur <code className="text-xs">{window.location.origin}/api/mcp</code> avec ce même en-tête (actions possibles seulement si le jeton autorise les modifications). Chaque jeton est limité en nombre de requêtes, et suspendu s'il est refusé trop souvent : vous êtes alors prévenu par e-mail.</p>
      {created && <div className="mb-3"><SecretOnce label={`Jeton « ${created.name} » — copiez-le maintenant`} value={created.token} /></div>}
      <form className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]" onSubmit={(e) => { e.preventDefault(); setCreated(null); create.mutate(); }}>
        <input className="input" placeholder="Nom du jeton (ex. Script de suivi)" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={60} required aria-label="Nom du jeton" />
        <select className="input" value={days} onChange={(e) => setDays(e.target.value)} aria-label="Durée de validité">
          <option value="30">30 jours</option><option value="90">90 jours</option><option value="365">1 an</option>{!write && <option value="never">Sans expiration</option>}
        </select>
        <button className="btn-primary" disabled={create.isPending}>Créer</button>
        <label className="flex items-center gap-2 text-sm sm:col-span-3"><input type="checkbox" checked={write} onChange={(e) => { setWrite(e.target.checked); if (e.target.checked && days === 'never') setDays('90'); }} /> Autoriser les modifications (sinon lecture seule ; un tel jeton expire toujours)</label>
      </form>
      <ErrorBox error={create.error ?? revoke.error ?? resume.error} />
      {q.data?.length ? (
        <ul className="divide-y divide-stone-100 text-sm">{q.data.map((t: any) => (
          <li key={t.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="font-medium">{t.name} <span className="font-mono text-xs font-normal text-stone-400">{t.prefix}…</span>
                <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${t.read_only ? 'bg-stone-100 text-stone-600' : 'bg-amber-50 text-amber-800'}`}>{t.read_only ? 'lecture seule' : 'lecture et écriture'}</span>
                {t.expired && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">expiré</span>}
                {t.suspended_at && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700" title={t.suspended_reason ?? undefined}>suspendu</span>}</div>
              <div className="text-xs text-stone-500">{t.expires_at ? `Expire le ${fmtDate(t.expires_at)}` : 'Sans expiration'} · {t.last_used_at ? `utilisé le ${fmtDate(t.last_used_at)}` : 'jamais utilisé'}</div>
            </div>
            <div className="flex shrink-0 gap-1">
            {t.suspended_at && <button className="btn-ghost" disabled={resume.isPending} onClick={() => { if (confirm(`Réactiver le jeton « ${t.name} » ? Il a été suspendu le ${fmtDate(t.suspended_at)} (${t.suspended_reason ?? 'trop de refus'}). Ne le réactivez que si vous reconnaissez cette activité.`)) resume.mutate(t.id); }}>Réactiver</button>}
            <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Révoquer le jeton « ${t.name} » ? Les scripts qui l'utilisent cesseront de fonctionner.`)) revoke.mutate(t.id); }}>Révoquer</button>
            </div>
          </li>
        ))}</ul>
      ) : <p className="text-sm text-stone-500">Aucun jeton.</p>}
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
    onSuccess: () => { toast('Clé d\'accès ajoutée'); setName(''); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/passkeys/${id}`),
    onSuccess: () => { toast('Clé d\'accès supprimée'); refresh(); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-1 font-semibold">Clés d'accès</h2>
      <p className="mb-3 text-sm text-stone-600">Connectez-vous sans mot de passe avec l'empreinte, le visage ou le code de votre appareil, ou avec une clé de sécurité. Une clé d'accès vaut aussi second facteur : dès qu'elle est enregistrée, la connexion par mot de passe ou par code e-mail la demande (ou le code de l'application).</p>
      {me.impersonatorId ? <p className="text-sm text-stone-500">Indisponible pendant une connexion « en tant que ».</p>
        : !supported ? <p className="text-sm text-stone-500">Ce navigateur ne prend pas en charge les clés d'accès.</p>
        : wrongOrigin ? <p className="text-sm text-stone-500">Les clés d'accès s'enregistrent et s'utilisent uniquement à l'adresse {methods.data.passkeyOrigin}.</p>
        : (
          <form className="mb-4 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
            <div className="min-w-0 flex-1"><label className="label" htmlFor="passkey-name">Nom de la clé</label>
              <input id="passkey-name" className="input" placeholder="ex. Ordinateur du bureau" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} /></div>
            <button className="btn-primary" disabled={add.isPending}>{add.isPending ? 'En attente de l\'appareil…' : 'Ajouter une clé d\'accès'}</button>
          </form>
        )}
      <ErrorBox error={add.error ?? remove.error} />
      {q.data?.length ? (
        <ul className="divide-y divide-stone-100 text-sm" aria-label="Clés d'accès enregistrées">{q.data.map((p: any) => (
          <li key={p.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="font-medium">{p.name}{p.backed_up && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-xs font-normal text-stone-600">synchronisée</span>}</div>
              <div className="text-xs text-stone-500">Ajoutée le {fmtDate(p.created_at)} · {p.last_used_at ? `utilisée le ${fmtDate(p.last_used_at)}` : 'jamais utilisée'}</div>
            </div>
            {!me.impersonatorId && <button className="btn-ghost text-red-700" aria-label={`Supprimer la clé « ${p.name} »`} disabled={remove.isPending}
              onClick={() => { if (confirm(`Supprimer la clé d'accès « ${p.name} » ? Pensez aussi à la retirer de l'appareil ou du gestionnaire de mots de passe.`)) remove.mutate(p.id); }}>Supprimer</button>}
          </li>
        ))}</ul>
      ) : <p className="text-sm text-stone-500">Aucune clé d'accès.</p>}
    </section>
  );
}

const MODE_CHOICES: [Mode, string, typeof Sun][] = [['light', 'Clair', Sun], ['dark', 'Sombre', Moon], ['system', 'Système', Monitor]];

/** Mode and theme, saved on the account: they follow the user from one device to another. */
function AppearanceSection() {
  const ap = useAppearance();
  const set = useSetAppearance();
  const themes = useQuery<ThemeView[]>({ queryKey: ['themes'], queryFn: () => get('/themes') });
  const mode = ap.data?.mode ?? storedMode();
  const dark = typeof document !== 'undefined' && document.documentElement.dataset.mode === 'dark';
  const selected = ap.data?.choice ?? themes.data?.find((t) => t.is_default)?.slug;
  return (
    <section className="card max-w-xl p-5" aria-labelledby="appearance">
      <h2 id="appearance" className="mb-3 font-semibold">Apparence</h2>
      <div role="radiogroup" aria-label="Mode" className="inline-flex rounded-md border border-line-strong/60 p-0.5">
        {MODE_CHOICES.map(([m, label, Icon]) => (
          <button key={m} role="radio" aria-checked={mode === m} onClick={() => set.mutate({ mode: m })}
            className={`inline-flex items-center gap-1.5 rounded-[7px] px-3 py-1 text-sm transition-colors duration-150 ${mode === m ? 'bg-inverse font-semibold text-on-inverse' : 'text-stone-600 hover:text-stone-900'}`}>
            <Icon className="h-3.5 w-3.5" />{label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-sm text-stone-500">« Système » suit le réglage clair ou sombre de votre appareil.</p>
      {themes.data && themes.data.length > 1 && (
        <>
          <h3 className="mb-2 mt-5 text-sm font-semibold text-stone-700">Thème</h3>
          <div role="radiogroup" aria-label="Thème" className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {themes.data.map((t) => (
              <button key={t.slug} role="radio" aria-checked={selected === t.slug} onClick={() => set.mutate({ theme: t.is_default ? null : t.slug })}
                className={`rounded-lg p-1.5 text-left ring-1 transition-shadow duration-150 ${selected === t.slug ? 'ring-2 ring-brand-600' : 'ring-stone-200 hover:ring-stone-400'}`}>
                <ThemePreview p={dark ? t.palettes.dark : t.palettes.light} label="" />
                <span className="mt-1.5 block truncate px-0.5 text-sm font-medium">{t.name}</span>
                <span className="block px-0.5 text-xs text-stone-500">{t.is_default ? 'Par défaut' : t.author ? `Par ${t.author}` : '\u00a0'}</span>
              </button>
            ))}
          </div>
        </>
      )}
      <ErrorBox error={set.error} />
    </section>
  );
}
