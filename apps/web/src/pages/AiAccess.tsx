import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, PageHeader, SecretOnce, useToast } from '../components/ui';
import { SectionTabs } from '../components/SectionTabs';
import { hasFeature, useMe } from '../me';
import { t } from '../i18n';
import { PERM_LABELS } from './Clients';

const AI_TABS = [{ key: 'accesses', label: t('Accesses'), to: '/ai-access' }, { key: 'activity', label: t('Activity and approvals'), to: '/ai-activity' }];

/** Title and tabs shared by the two pages about AI agents: who has access, and what they did. */
export function AiHeader({ active }: { active: 'accesses' | 'activity' }) {
  return (
    <>
      <PageHeader title={t('AI agents (MCP)')} subtitle={t('Let an assistant work on your sites, within the limits you set.')} />
      <SectionTabs tabs={AI_TABS} active={active} />
    </>
  );
}

export function AiAccessPage() {
  const me = useMe();
  return (
    <div className="max-w-3xl">
      <AiHeader active="accesses" />
      {me.impersonatorId ? <p className="card p-5 text-sm text-stone-600">{t('Not available while signed in “as” someone else.')}</p>
        : hasFeature(me, 'ai_agents') ? <AiAccesses /> : <p className="card p-5 text-sm text-stone-600">{t('Your plan does not include AI agents.')}</p>}
    </div>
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
  const sites = useQuery<any[]>({ queryKey: ['sites', 'names'], queryFn: () => get('/sites?fields=name') });
  const staff = !!q.data?.staff;
  const clients = useQuery<any[]>({ queryKey: ['clients', 'names'], queryFn: () => get('/clients?fields=name'), enabled: staff });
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
    <section className="card p-5">
      <p className="mb-3 text-sm text-stone-600">{t('Connected assistants (Claude, ChatGPT…) appear here once you approve them. You can also create an access by hand for an agent that takes a token, with the header Authorization: Bearer nvk_ai_… on the MCP server:')} <code className="text-xs">{window.location.origin}/api/mcp</code>. {t('An agent can only do what you allow here, never more than you. Each sensitive action (N3: restore, variables, domains, DNS, files) waits for your approval, and some (N4: deletion, SSH, accounts, billing) always stay with humans. Any new IP address is reported to you by e-mail.')}</p>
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
