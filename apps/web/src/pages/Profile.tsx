import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import { ApiError, api, get, post, queryClient } from '../api';
import { useQuery } from '@tanstack/react-query';
import { ErrorBox, fmtDate, PageHeader, SecretOnce, useToast } from '../components/ui';
import { hasFeature, useMe } from '../me';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { passkeyError } from './Login';
import { PERM_LABELS } from './Clients';
import { Monitor, Moon, Sun } from 'lucide-react';
import { ThemePreview } from '../components/ThemePreview';
import { useAppearance, useSetAppearance, storedMode, type Mode, type ThemeView } from '../theme';
import { t } from '../i18n';
import { useView, type UiMode } from '../view';

export function ProfilePage({ forced = false }: { forced?: boolean }) {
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
    <>
      <PageHeader title="Mon profil" subtitle={`${me.name} · ${me.email}`} />
      {forced && <p className="mb-4 rounded-md bg-amber-50 p-3 text-sm text-amber-900">Votre rôle donne accès à tous les clients : la double authentification (application d'authentification ou clé d'accès) est obligatoire avant de continuer.</p>}
      {!forced && <AppearanceSection />}
      {!forced && <ViewSection />}
      <section className={`card max-w-xl p-5 ${forced ? '' : 'mt-4'}`}>
        <h2 className="mb-1 font-semibold">Double authentification</h2>
        {me.totp ? <p className="text-sm text-emerald-700">Active. Un code (ou une clé d'accès) vous est demandé à chaque connexion par mot de passe ou par code e-mail.</p> : !setup ? (
          <>
            <p className="mb-3 text-sm text-stone-600">{t('Use an app such as Google Authenticator, Microsoft Authenticator or Aegis.')}</p>
            <button className="btn-primary" onClick={() => start.mutate()} disabled={start.isPending}>Configurer</button>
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
      <Passkeys />
      {!forced && !me.impersonatorId && <PasswordForm />}
      {!forced && <NotificationPrefs />}
      {!forced && hasFeature(me, 'api_tokens') && <ApiTokens />}
      {!forced && !me.impersonatorId && hasFeature(me, 'ai_agents') && <><AiAccesses /><AiJournal /></>}
      {!forced && me.role === 'client' && <SupportAccess />}
    </>
  );
}

/** Sessions the hosting team opened on this account (« sign in as »): when, who, why, and what they changed. */
function SupportAccess() {
  const q = useQuery({ queryKey: ['support-access'], queryFn: () => get('/me/support-access') });
  return (
    <section className="card mt-4 max-w-3xl p-5" aria-labelledby="support-h">
      <h2 id="support-h" className="mb-1 font-semibold">{t('Access by your host\'s team')}</h2>
      <p className="mb-3 text-sm text-stone-600">{t('Each time a member of the team signs in to your account to help you, it shows here with its reason. Their actions are in your activity log.')}</p>
      {!q.data ? null : q.data.length === 0 ? <p className="text-sm text-stone-500">{t('No access so far.')}</p> : (
        <div className="overflow-x-auto"><table className="w-full text-sm">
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

function PasswordForm() {
  const toast = useToast();
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const m = useMutation({
    mutationFn: () => { if (f.next !== f.confirm) throw new ApiError(422, t('The two new passwords do not match')); return post('/me/password', { current: f.current, next: f.next }); },
    onSuccess: () => { toast(t('Password changed. Your other sessions were closed.')); setF({ current: '', next: '', confirm: '' }); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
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

function NotificationPrefs() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['notification-prefs'], queryFn: () => get('/me/notification-prefs') });
  const m = useMutation({
    mutationFn: (p: { family: string; email: boolean }) => api('PUT', '/me/notification-prefs', p),
    onSuccess: () => { toast(t('Preference saved')); queryClient.invalidateQueries({ queryKey: ['notification-prefs'] }); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-1 font-semibold">{t('E-mail notifications')}</h2>
      <p className="mb-3 text-sm text-stone-600">{t('Every alert stays visible in the panel (bell). Security and account e-mails cannot be turned off.')}</p>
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
    onSuccess: () => { toast(t('Token reactivated')); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  const revoke = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/tokens/${id}`),
    onSuccess: () => { toast(t('Token revoked')); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-1 font-semibold">Jetons d'API</h2>
      <p className="mb-3 text-sm text-stone-600">{t('For your scripts and tools: header')}{' '}<code className="text-xs">Authorization: Bearer nvk_pat_…</code>{t('. A token has your rights, never more, and cannot change your account. For an MCP-compatible AI agent: server')}{' '}<code className="text-xs">{window.location.origin}/api/mcp</code> avec ce même en-tête (actions possibles seulement si le jeton autorise les modifications). Chaque jeton est limité en nombre de requêtes, et suspendu s'il est refusé trop souvent : vous êtes alors prévenu par e-mail.</p>
      {created && <div className="mb-3"><SecretOnce label={t('Token “{name}”: copy it now', { name: created.name })} value={created.token} /></div>}
      <form className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]" onSubmit={(e) => { e.preventDefault(); setCreated(null); create.mutate(); }}>
        <input className="input" placeholder={t('Token name (e.g. Monitoring script)')} value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={60} required aria-label={t('Token name')} />
        <select className="input" value={days} onChange={(e) => setDays(e.target.value)} aria-label={t('Validity')}>
          <option value="30">30 jours</option><option value="90">90 jours</option><option value="365">1 an</option>{!write && <option value="never">{t('No expiry')}</option>}
        </select>
        <button className="btn-primary" disabled={create.isPending}>{t('Create')}</button>
        <label className="flex items-center gap-2 text-sm sm:col-span-3"><input type="checkbox" checked={write} onChange={(e) => { setWrite(e.target.checked); if (e.target.checked && days === 'never') setDays('90'); }} />{' '}{t('Allow changes (otherwise read-only; such a token always expires)')}</label>
      </form>
      <ErrorBox error={create.error ?? revoke.error ?? resume.error} />
      {q.data?.length ? (
        <ul className="divide-y divide-stone-100 text-sm">{q.data.map((tok: any) => (
          <li key={tok.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="font-medium">{tok.name} <span className="font-mono text-xs font-normal text-stone-400">{tok.prefix}…</span>
                <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${tok.read_only ? 'bg-stone-100 text-stone-600' : 'bg-amber-50 text-amber-800'}`}>{tok.read_only ? 'lecture seule' : t('read and write')}</span>
                {tok.expired && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">{t('expired')}</span>}
                {tok.suspended_at && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700" title={tok.suspended_reason ?? undefined}>suspendu</span>}</div>
              <div className="text-xs text-stone-500">{tok.expires_at ? t('Expires on {value}', { value: fmtDate(tok.expires_at) }) : t('No expiry')} · {tok.last_used_at ? t('used on {value}', { value: fmtDate(tok.last_used_at) }) : t('never used')}</div>
            </div>
            <div className="flex shrink-0 gap-1">
            {tok.suspended_at && <button className="btn-ghost" disabled={resume.isPending} onClick={() => { if (confirm(t('Reactivate the token “{name}”? It was suspended on {value} ({value2}). Only reactivate it if you recognise this activity.', { name: tok.name, value: fmtDate(tok.suspended_at), value2: tok.suspended_reason ?? 'trop de refus' }))) resume.mutate(tok.id); }}>{t('Reactivate')}</button>}
            <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Revoke the token “{name}”? Scripts that use it will stop working.', { name: tok.name }))) revoke.mutate(tok.id); }}>{t('Revoke')}</button>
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
    onSuccess: () => { toast(t('Passkey added')); setName(''); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/passkeys/${id}`),
    onSuccess: () => { toast(t('Passkey deleted')); refresh(); },
  });
  return (
    <section className="card mt-4 max-w-xl p-5">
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

const MODE_CHOICES: [Mode, string, typeof Sun][] = [['light', 'Clair', Sun], ['dark', 'Sombre', Moon], ['system', t('System'), Monitor]];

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

const AI_LEVELS = [
  { level: 0, label: t('N0 · Read only'), hint: t('Read the state, logs and activity. No action.') },
  { level: 1, label: t('N1 · Harmless actions'), hint: t('Back up, restart, run a cron job or a scan, deploy outside production.') },
  { level: 2, label: t('N2 · Reversible actions'), hint: t('Deploy to production, roll back, change the configuration, stop.') },
  { level: 3, label: t('N3 · Sensitive actions, each approved by you'), hint: t('Domains, variables, cron jobs, DNS… Each action waits until you approve it in the panel with your passkey or two-factor code.') },
];

/** AI accesses: tokens for an AI agent, narrowed to a level, sites, permissions, IPs and a daily budget. */
function AiAccesses() {
  const toast = useToast();
  const q = useQuery<any>({ queryKey: ['ai-access'], queryFn: () => get('/me/ai-access') });
  const sites = useQuery<any[]>({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const staff = !!q.data?.staff;
  const clients = useQuery<any[]>({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: staff });
  const [name, setName] = useState('');
  const [level, setLevel] = useState(0);
  const [perms, setPerms] = useState<string[]>(['view', 'logs']);
  const [siteIds, setSiteIds] = useState<number[]>([]);
  const [clientIds, setClientIds] = useState<number[]>([]);
  const [nonProd, setNonProd] = useState(true);
  const [days, setDays] = useState('30');
  const [ips, setIps] = useState('');
  const [budget, setBudget] = useState('20');
  const [created, setCreated] = useState<any>(null);
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const create = useMutation<any>({
    mutationFn: () => post('/me/ai-access', {
      name, max_level: level, permissions: perms, site_ids: siteIds, client_ids: clientIds, non_production: nonProd,
      expires_days: Number(days), daily_budget: Number(budget), allowed_ips: ips.split(/[\s,]+/).filter(Boolean),
    }),
    onSuccess: (res) => { setCreated(res); setName(''); queryClient.invalidateQueries({ queryKey: ['ai-access'] }); },
  });
  const revoke = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/ai-access/${id}`),
    onSuccess: () => { toast(t('AI access revoked')); queryClient.invalidateQueries({ queryKey: ['ai-access'] }); },
  });
  const siteName = (id: number) => sites.data?.find((s) => s.id === id)?.name ?? `#${id}`;
  const clientName = (id: number) => clients.data?.find((c) => c.id === id)?.name ?? `#${id}`;
  const visibleSites = (sites.data ?? []).filter((s) => !staff || !clientIds.length || clientIds.includes(s.client_id));
  const connections = (q.data?.accesses ?? []).filter((x: any) => x.oauth_client);
  const manual = (q.data?.accesses ?? []).filter((x: any) => !x.oauth_client);
  const row = (x: any) => (
    <li key={x.id} className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="font-medium">{x.oauth_client ?? x.name} {!x.oauth_client && <span className="font-mono text-xs font-normal text-stone-400">{x.prefix}…</span>}
          <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${x.max_level === 0 ? 'bg-stone-100 text-stone-600' : 'bg-amber-50 text-amber-800'}`}>N{x.max_level}</span>
          {x.non_production && <span className="ml-1 rounded bg-stone-100 px-1.5 py-0.5 text-xs text-stone-600">{t('outside production')}</span>}
          {x.expired && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">{t('expired')}</span>}
          {x.suspended_at && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700" title={x.suspended_reason ?? undefined}>{t('suspended')}</span>}</div>
        <div className="text-xs text-stone-500">
          {x.site_ids?.length ? x.site_ids.map(siteName).join(', ') : x.client_ids?.length ? t('Clients: {list}', { list: x.client_ids.map(clientName).join(', ') }) : t('All sites you can reach')}
          {' · '}{x.permissions?.map((p: string) => PERM_LABELS[p] ?? p).join(', ')}
          {' · '}{t('{n} actions/day', { n: x.daily_budget })}{x.allowed_ips?.length ? ` · IP : ${x.allowed_ips.join(', ')}` : ''}
        </div>
        <div className="text-xs text-stone-500">{t('Expires on {date}', { date: fmtDate(x.expires_at) })} · {x.last_used_at ? (x.last_used_ip ? t('used on {date} from {ip}', { date: fmtDate(x.last_used_at), ip: x.last_used_ip }) : t('used on {date}', { date: fmtDate(x.last_used_at) })) : t('never used')}</div>
      </div>
      <button className="btn-ghost shrink-0 text-red-700" onClick={() => { if (confirm(t('Revoke the AI access “{name}”? The agent using it loses access at once.', { name: x.oauth_client ?? x.name }))) revoke.mutate(x.id); }}>{t('Revoke')}</button>
    </li>
  );
  return (
    <section className="card mt-4 max-w-xl p-5">
      <h2 className="mb-1 font-semibold">{t('AI accesses')}</h2>
      <p className="mb-3 text-sm text-stone-600">{t('Connected assistants (Claude, ChatGPT…) appear here once you approve them. You can also create an access by hand for an agent that takes a token, with the header Authorization: Bearer nvk_ai_… on the MCP server:')} <code className="text-xs">{window.location.origin}/api/mcp</code>. {t('An agent can only do what you allow here, never more than you. Sensitive actions (N3: restore, variables, domains, DNS, files) stay with humans for now, and some (N4: deletion, SSH, accounts, billing) always will. Any new IP address is reported to you by e-mail.')}</p>
      {connections.length > 0 && <>
        <h3 className="label mb-1">{t('Connected assistants')}</h3>
        <ul className="mb-4 divide-y divide-stone-100 text-sm">{connections.map(row)}</ul>
      </>}
      {created && <div className="mb-3"><SecretOnce label={t('AI access “{name}”: copy it now', { name: created.name })} value={created.token} /></div>}
      <form className="mb-4 grid gap-3" onSubmit={(e) => { e.preventDefault(); setCreated(null); create.mutate(); }}>
        <input className="input" placeholder={t('Name (e.g. Claude Code, Marie\'s computer)')} value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={60} required aria-label={t('Name of the AI access')} />
        <fieldset>
          <legend className="label">{t('Highest level')}</legend>
          {AI_LEVELS.filter((l) => l.level <= (q.data?.maxLevel ?? 0)).map((l) => (
            <label key={l.level} className="flex items-start gap-2 py-0.5 text-sm"><input type="radio" name="ai-level" className="mt-1" checked={level === l.level} onChange={() => setLevel(l.level)} />
              <span><span className="font-medium">{l.label}</span> <span className="text-stone-500">{l.hint}</span></span></label>
          ))}
        </fieldset>
        <fieldset>
          <legend className="label">{t('Permissions')}</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">{(q.data?.permissions ?? []).map((p: string) => (
            <label key={p} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={perms.includes(p)} onChange={() => setPerms(toggle(perms, p))} />{PERM_LABELS[p] ?? p}</label>
          ))}</div>
        </fieldset>
        {staff && (
          <fieldset>
            <legend className="label">{level >= 1 ? t('Clients (required to act)') : t('Clients (none: read the whole platform)')}</legend>
            <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">{(clients.data ?? []).map((c) => (
              <label key={c.id} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={clientIds.includes(c.id)} onChange={() => setClientIds(toggle(clientIds, c.id))} />{c.name}</label>
            ))}{clients.data?.length === 0 && <span className="text-sm text-stone-500">{t('No client.')}</span>}</div>
          </fieldset>
        )}
        <fieldset>
          <legend className="label">{staff ? t('Sites (none: every site of the chosen clients)') : t('Sites (at least one)')}</legend>
          <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">{visibleSites.map((s) => (
            <label key={s.id} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={siteIds.includes(s.id)} onChange={() => setSiteIds(toggle(siteIds, s.id))} />{s.name}{staff && <span className="text-xs text-stone-400">{s.client_name}</span>}</label>
          ))}{sites.data && !visibleSites.length && <span className="text-sm text-stone-500">{t('No site.')}</span>}</div>
        </fieldset>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={nonProd} onChange={(e) => setNonProd(e.target.checked)} /> {t('Outside production only (recommended)')}</label>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="text-sm">{t('Lifetime')}
            <select className="input mt-1" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">{t('{n} days', { n: 7 })}</option><option value="30">{t('{n} days', { n: 30 })}</option>{!staff && <option value="90">{t('{n} days', { n: 90 })}</option>}
            </select></label>
          <label className="text-sm">{t('Actions per day')}
            <input className="input mt-1" type="number" min={1} max={200} value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
        </div>
        <label className="text-sm">{t('Allowed IP addresses (optional, comma-separated; IPv4 ranges accepted)')}
          <input className="input mt-1 font-mono" placeholder="203.0.113.7, 198.51.100.0/24" value={ips} onChange={(e) => setIps(e.target.value)} /></label>
        <button className="btn-primary justify-self-start" disabled={create.isPending}>{t('Create the AI access')}</button>
      </form>
      <ErrorBox error={create.error ?? revoke.error} />
      {manual.length ? <ul className="divide-y divide-stone-100 text-sm">{manual.map(row)}</ul>
        : <p className="text-sm text-stone-500">{t('No AI access created by hand.')}</p>}
    </section>
  );
}

/** Link to the AI activity page: journal, actions waiting for approval, emergency stop. */
function AiJournal() {
  return (
    <section className="card mt-4 flex max-w-xl items-center justify-between gap-3 p-5">
      <div className="min-w-0">
        <h2 className="font-semibold">{t('AI activity')}</h2>
        <p className="text-sm text-stone-600">{t('What your agents did, actions waiting for your approval, emergency stop.')}</p>
      </div>
      <Link className="btn-ghost shrink-0" to="/ai-activity">{t('Open')}</Link>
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
    <section className="card mt-4 max-w-xl p-5" aria-labelledby="view-h">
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
