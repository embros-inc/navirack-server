import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { SectionTabs } from '../components/SectionTabs';
import { ErrorBox, fmtDate, PageHeader, SecretOnce, useToast } from '../components/ui';
import { hasFeature, useMe } from '../me';
import { t } from '../i18n';
import { PERM_LABELS } from './Clients';

const AI_TABS = [{ key: 'accesses', label: t('Accesses'), to: '/ai-access' }, { key: 'activity', label: t('Activity'), to: '/ai-activity' }];

/** The two pages about AI agents, who has access and what they did: same title and tabs, same conditions. */
function AiPage({ active, children }: { active: 'accesses' | 'activity'; children: ReactNode }) {
  const me = useMe();
  return (
    <div className="max-w-3xl">
      <PageHeader title={t('AI agents (MCP)')} subtitle={t('Let an assistant work on your sites, within the limits you set.')} />
      <SectionTabs tabs={AI_TABS} active={active} />
      {me.impersonatorId ? <p className="card p-5 text-sm text-stone-600">{t('Not available while signed in “as” someone else.')}</p>
        : hasFeature(me, 'ai_agents') ? children : <p className="card p-5 text-sm text-stone-600">{t('Your plan does not include AI agents.')}</p>}
    </div>
  );
}
export const AiAccessPage = () => <AiPage active="accesses"><AiAccesses /></AiPage>;
export const AiActivityPage = () => <AiPage active="activity"><AiJournal /></AiPage>;

const AI_LEVELS = [
  { level: 0, label: t('N0 · Read only'), hint: t('Read the state, logs and activity. No action.') },
  { level: 1, label: t('N1 · Harmless actions'), hint: t('Back up, restart, run a cron job or a scan, deploy outside production.') },
  { level: 2, label: t('N2 · Reversible actions'), hint: t('Deploy to production, roll back, change the configuration, stop.') },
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
    <section className="card p-5">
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

/** Readable line of a journal entry. Third-party words (tool arguments) are shown as text, never as markup. */
function journalLine(e: any): string {
  const d = e.details ?? {};
  switch (e.action) {
    case 'mcp.tool_called': return d.decision === 'allowed' || d.decision === 'ok' ? t('Tool {tool}', { tool: d.tool }) : t('Tool {tool}: {decision}', { tool: d.tool, decision: d.decision });
    case 'ai.action': return t('Action {method} {route} (N{level}): {status}', { method: d.method, route: d.route, level: d.level, status: d.status });
    case 'ai.refused': return t('Refused {method} {route} (N{level}): {reason}', { method: d.method, route: d.route, level: d.level, reason: d.reason });
    case 'ai.oauth_connected': return t('Assistant connected: {client}', { client: d.client });
    case 'ai.access_created': return d.oauth_client ? t('Connection approved: {name}', { name: d.name }) : t('AI access created: {name}', { name: d.name });
    case 'ai.access_revoked': return t('AI access revoked: {name}', { name: d.name });
    case 'ai.new_ip': return t('New address for {access}', { access: d.access });
    case 'ai.ip_refused': return t('Address refused for {access}', { access: d.access });
    default: return e.action;
  }
}

/** Chained journal of the user's AI activity, with the result of the integrity check of the whole chain. */
function AiJournal() {
  const q = useQuery<any>({ queryKey: ['ai-journal'], queryFn: () => get('/me/ai-journal?limit=50') });
  const integrity = q.data?.integrity;
  return (
    <section className="card p-5">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="font-semibold">{t('AI activity')}</h2>
        {integrity?.entries > 0 && (integrity.ok
          ? <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800" title={t('Each entry seals the previous one: a removed or altered entry would show.')}>{t('Journal intact ({n} entries)', { n: integrity.entries })}</span>
          : <span className="rounded bg-red-50 px-2 py-0.5 text-xs text-red-700">{t('Journal altered from entry #{id}', { id: integrity.brokenAt })}</span>)}
      </div>
      <ErrorBox error={q.error} />
      {q.data?.entries?.length ? (
        <ul className="divide-y divide-stone-100 text-sm">{q.data.entries.map((e: any) => (
          <li key={e.id} className="flex items-baseline justify-between gap-3 py-1.5">
            <span className="min-w-0 truncate">{journalLine(e)}{e.site ? <span className="text-stone-500"> · {e.site}{e.environment ? ` (${e.environment})` : ''}</span> : null}</span>
            <span className="shrink-0 text-xs text-stone-500">{fmtDate(e.at)}</span>
          </li>
        ))}</ul>
      ) : q.data && <p className="text-sm text-stone-500">{t('No AI activity yet.')}</p>}
    </section>
  );
}
