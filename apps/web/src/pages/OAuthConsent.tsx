import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { get, post } from '../api';
import { ErrorBox, Loading } from '../components/ui';
import { BrandMark, isDefaultBrand, useBranding } from '../components/Brand';
import { t } from '../i18n';

interface Request {
  client: { name: string; client_id: string; redirect_host: string; verified_url: boolean };
  user: { name: string; email: string };
  staff: boolean;
  sites: { id: number; name: string; client_id: number; client_name?: string }[];
  maxDays: number;
}

const LEVELS = [
  { level: 3, label: t('Everything, sensitive actions approved by me'), hint: t('Also domains, variables and DNS: each of those actions waits until you approve it here with your passkey or two-factor code.') },
  { level: 2, label: t('Deploy and manage my sites'), hint: t('Recommended to let your assistant put your projects online by itself: deploy (production included), restart, change the configuration, roll back.') },
  { level: 1, label: t('Harmless actions only'), hint: t('Back up, restart, deploy outside production. Nothing that replaces what your visitors see.') },
  { level: 0, label: t('Read only'), hint: t('See the state of your sites, their logs and deploys. No action.') },
];

/**
 * Consent screen of an AI assistant connecting through OAuth (/oauth/authorize). The person sees who asks, chooses
 * what the assistant may do, and is sent back to the assistant with a code (or a refusal).
 */
export function OAuthConsentPage() {
  const brand = useBranding();
  const request = useMemo(() => Object.fromEntries(new URLSearchParams(window.location.search)), []);
  const q = useQuery<Request>({ queryKey: ['oauth-request', window.location.search], queryFn: () => get(`/oauth/request${window.location.search}`), retry: false });
  const [level, setLevel] = useState(2);
  const [allSites, setAllSites] = useState(true);
  const [siteIds, setSiteIds] = useState<number[]>([]);
  const [clientIds, setClientIds] = useState<number[]>([]);
  const [nonProd, setNonProd] = useState(false);
  const [days, setDays] = useState(30);
  const go = (r: { redirect: string }) => window.location.assign(r.redirect);
  const approve = useMutation({
    mutationFn: () => post<{ redirect: string }>('/oauth/approve', { request, consent: {
      level, non_production: nonProd, expires_days: days,
      site_ids: allSites ? [] : siteIds,
      client_ids: q.data?.staff ? clientIds : [],
    } }),
    onSuccess: go,
  });
  const deny = useMutation({ mutationFn: () => post<{ redirect: string }>('/oauth/deny', { request }), onSuccess: go });
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const frame = (children: React.ReactNode) => (
    <div className="flex min-h-screen items-center justify-center bg-stone-50 p-4">
      <div className="card w-full max-w-md space-y-5 p-7">
        {isDefaultBrand(brand)
          ? <img src="/brand/navirack-proue-logo-clair.svg" alt={brand.product_name} className="h-9 w-auto" />
          : <div className="flex items-center gap-3"><BrandMark b={brand} size="lg" /><span className="text-lg font-semibold">{brand.product_name}</span></div>}
        {children}
      </div>
    </div>
  );

  if (q.isLoading) return <Loading />;
  if (q.error || !q.data) return frame(<><h1 className="text-lg font-semibold">{t('This connection cannot go on')}</h1><ErrorBox error={q.error} /><p className="text-sm text-stone-600">{t('Go back to your assistant and start the connection again.')}</p></>);
  const r = q.data;
  const clients = r.staff ? [...new Map(r.sites.map((s) => [s.client_id, s.client_name ?? `#${s.client_id}`])).entries()] : [];
  const visibleSites = r.staff && clientIds.length ? r.sites.filter((s) => clientIds.includes(s.client_id)) : r.sites;
  const blocked = (!allSites && !siteIds.length) || (r.staff && level >= 1 && !clientIds.length);
  const pending = approve.isPending || deny.isPending;

  return frame(<>
    <div>
      <h1 className="text-lg font-semibold">{t('{app} wants to use your account', { app: r.client.name })}</h1>
      <p className="mt-1 text-sm text-stone-600">{t('Signed in as {name} ({email}). After your answer you go back to {host}.', { name: r.user.name, email: r.user.email, host: r.client.redirect_host })}</p>
      {!r.client.verified_url && <p className="mt-2 rounded-md bg-amber-50 p-2 text-xs text-amber-900">{t('The name “{app}” is given by the application itself. Only go on if you started this connection from your assistant just now.', { app: r.client.name })}</p>}
    </div>

    <fieldset className="space-y-1">
      <legend className="label">{t('What may it do?')}</legend>
      {LEVELS.map((l) => (
        <label key={l.level} className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm ${level === l.level ? 'border-brand-600 bg-brand-50/40' : 'border-stone-200'}`}>
          <input type="radio" name="level" className="mt-1" checked={level === l.level} onChange={() => setLevel(l.level)} />
          <span><span className="block font-medium">{l.label}</span><span className="text-stone-600">{l.hint}</span></span>
        </label>
      ))}
    </fieldset>

    {r.staff && (
      <fieldset>
        <legend className="label">{level >= 1 ? t('Clients (required to act)') : t('Clients (none: read the whole platform)')}</legend>
        <div className="flex max-h-28 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">{clients.map(([id, name]) => (
          <label key={id} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={clientIds.includes(id)} onChange={() => setClientIds(toggle(clientIds, id))} />{name}</label>
        ))}</div>
      </fieldset>
    )}

    <fieldset className="space-y-1">
      <legend className="label">{t('Which sites?')}</legend>
      <label className="flex items-center gap-2 text-sm"><input type="radio" name="sites" checked={allSites} onChange={() => setAllSites(true)} /> {r.staff ? t('Every site of the chosen clients') : t('All my sites, including the ones it will create')}</label>
      <label className="flex items-center gap-2 text-sm"><input type="radio" name="sites" checked={!allSites} onChange={() => setAllSites(false)} /> {t('Only some sites')}</label>
      {!allSites && <div className="ml-6 flex max-h-32 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">{visibleSites.map((s) => (
        <label key={s.id} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={siteIds.includes(s.id)} onChange={() => setSiteIds(toggle(siteIds, s.id))} />{s.name}</label>
      ))}{!visibleSites.length && <span className="text-sm text-stone-500">{t('No site.')}</span>}</div>}
    </fieldset>

    <div className="grid gap-3 sm:grid-cols-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={nonProd} onChange={(e) => setNonProd(e.target.checked)} /> {t('Never touch production')}</label>
      <label className="text-sm">{t('Valid for')}
        <select className="input mt-1" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {(r.staff ? [7, 30] : [30, 90]).map((d) => <option key={d} value={d}>{t('{n} days', { n: d })}</option>)}
        </select></label>
    </div>

    <p className="rounded-md bg-stone-50 p-3 text-xs text-stone-600">{t('Deleting a site, changing a domain, restoring a backup or touching secrets always stays with you. Every action is recorded on the “AI agents” page, where you can disconnect the assistant at any time.')}</p>

    <ErrorBox error={approve.error ?? deny.error} />
    <div className="flex gap-2">
      <button className="btn-primary flex-1 justify-center" disabled={pending || blocked} onClick={() => approve.mutate()}>{approve.isPending ? t('Connecting…') : t('Allow')}</button>
      <button className="btn-ghost flex-1 justify-center" disabled={pending} onClick={() => deny.mutate()}>{t('Refuse')}</button>
    </div>
  </>);
}
