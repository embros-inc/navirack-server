import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, get, post, queryClient } from '../api';
import { fmtDate, useToast } from '../components/ui';
import { t } from '../i18n';

const lines = (s: string) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
const SOURCES: Record<string, string> = {
  panel: t('Panel sign-in'), sftp: 'SFTP', ssh: t('SSH (sites)'), 'host-ssh': t('SSH (server)'), wordpress: 'WordPress', manual: t('By hand'),
};
const RULES = ['panel', 'sftp', 'ssh', 'host-ssh', 'wordpress'] as const;

/** Addresses banned after repeated failed sign-ins (panel, SFTP/SSH, server SSH, WordPress), by hand, and the rules. */
export function IpBans({ owner }: { owner: boolean }) {
  const toast = useToast();
  const key = ['security', 'ip-bans'];
  const q = useQuery({ queryKey: key, queryFn: () => get('/security/ip-bans'), refetchInterval: 15_000 });
  const [ip, setIp] = useState('');
  const [minutes, setMinutes] = useState<string>('60');
  const [reason, setReason] = useState('');
  const [rules, setRules] = useState<any>(null);
  const [allow, setAllow] = useState('');
  useEffect(() => { if (q.data && !rules) { setRules(q.data.settings); setAllow(q.data.settings.allowlist.join('\n')); } }, [q.data, rules]);
  const done = (msg: string) => () => { toast(msg); queryClient.invalidateQueries({ queryKey: key }); };
  const fail = (e: any) => toast(e.message, 'error');
  const ban = useMutation({
    mutationFn: () => post('/security/ip-bans', { ip, minutes: minutes === 'forever' ? null : Number(minutes), ...(reason ? { reason } : {}) }),
    onSuccess: () => { setIp(''); setReason(''); done(t('Address banned'))(); }, onError: fail,
  });
  const lift = useMutation({ mutationFn: (id: number) => api('DELETE', `/security/ip-bans/${id}`), onSuccess: done(t('Ban lifted')), onError: fail });
  const save = useMutation({
    mutationFn: () => api('PUT', '/security/ip-bans/settings', { ...rules, allowlist: lines(allow) }),
    onSuccess: (r: any) => { setRules(r.settings); setAllow(r.settings.allowlist.join('\n')); done(t('Saved'))(); }, onError: fail,
  });
  const sync = useMutation({ mutationFn: () => post('/security/ip-bans/sync'), onSuccess: done(t('Bans sent to the servers')), onError: fail });
  if (!q.data || !rules) return null;
  const d = q.data;
  const rule = (k: string, f: 'failures' | 'windowMin', min: number, max: number) => (
    <input aria-label={`${SOURCES[k]} ${f === 'failures' ? t('failures') : t('minutes')}`} type="number" className="input w-20" min={min} max={max} disabled={!owner}
      value={rules[k][f]} onChange={(e) => setRules({ ...rules, [k]: { ...rules[k], [f]: Number(e.target.value) } })} />
  );
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="ip-bans">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="ip-bans" className="font-semibold">{t('Banned addresses')}</h3>
          <p className="mt-0.5 text-stone-600">{t('Too many failed sign-ins ban the address on the panel and on every server, for a while. Your address: {ip}.', { ip: d.yourIp ?? '?' })}</p>
        </div>
        {owner && <button type="button" className="btn-ghost" disabled={sync.isPending} onClick={() => sync.mutate()}>{t('Send to the servers now')}</button>}
      </div>
      {d.sync && (
        <p className="mt-2 text-xs text-stone-500">
          {t('Last sent {at}:', { at: fmtDate(d.sync.at) })} {Object.entries(d.sync.servers).map(([name, v]) => `${name} : ${/^\d+$/.test(String(v)) ? t('{count} applied', { count: v as string }) : v}`).join(' · ')}
        </p>
      )}

      {d.active.length === 0 ? <p className="mt-3 text-stone-500">{t('No address is banned right now.')}</p> : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left">
            <thead className="text-xs text-stone-500"><tr><th className="py-1 pr-3">{t('Address')}</th><th className="pr-3">{t('Reason')}</th><th className="pr-3">{t('Until')}</th><th /></tr></thead>
            <tbody className="divide-y divide-stone-100">
              {d.active.map((b: any) => (
                <tr key={b.id}>
                  <td className="py-1.5 pr-3 font-mono">{b.ip}</td>
                  <td className="pr-3">{SOURCES[b.source] ?? b.source}{b.reason ? ` · ${b.reason}` : ''}{b.created_by ? ` · ${b.created_by}` : ''}</td>
                  <td className="pr-3 tabular-nums">{b.until ? fmtDate(b.until) : t('until lifted')}</td>
                  <td className="text-right">{owner && <button type="button" className="btn-ghost" disabled={lift.isPending} onClick={() => lift.mutate(b.id)}>{t('Lift')}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {d.failures.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-stone-600">{t('Failed sign-ins in the last hour ({count})', { count: d.failures.length })}</summary>
          <ul className="mt-1 text-xs text-stone-600">
            {d.failures.map((f: any) => <li key={`${f.ip}-${f.source}`}><span className="font-mono">{f.ip}</span> · {SOURCES[f.source] ?? f.source} · {f.count}</li>)}
          </ul>
        </details>
      )}

      {owner && (
        <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); ban.mutate(); }}>
          <div><label className="label" htmlFor="ban-ip">{t('Ban an address')}</label><input id="ban-ip" className="input w-56 font-mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.7" required /></div>
          <div><label className="label" htmlFor="ban-for">{t('For')}</label>
            <select id="ban-for" className="input" value={minutes} onChange={(e) => setMinutes(e.target.value)}>
              <option value="60">{t('1 hour')}</option><option value="1440">{t('1 day')}</option><option value="10080">{t('1 week')}</option><option value="forever">{t('until lifted')}</option>
            </select></div>
          <div className="min-w-48 flex-1"><label className="label" htmlFor="ban-reason">{t('Reason (optional)')}</label><input id="ban-reason" className="input w-full" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></div>
          <button className="btn" disabled={!ip || ban.isPending}>{t('Ban')}</button>
        </form>
      )}

      <details className="mt-4">
        <summary className="cursor-pointer font-medium">{t('Rules')}</summary>
        <div className="mt-3 grid gap-6 lg:grid-cols-2">
          <div className="space-y-2">
            <label className="flex items-center gap-2"><input type="checkbox" disabled={!owner} checked={rules.enabled} onChange={(e) => setRules({ ...rules, enabled: e.target.checked })} />{t('Ban automatically')}</label>
            <table className="text-left">
              <thead className="text-xs text-stone-500"><tr><th className="pr-3">{t('Where')}</th><th className="pr-3">{t('Failures')}</th><th>{t('Within (min)')}</th></tr></thead>
              <tbody>{RULES.map((k) => <tr key={k}><td className="py-1 pr-3"><label className="flex items-center gap-2"><input type="checkbox" disabled={!owner || !rules.enabled} checked={rules[k].on} onChange={(e) => setRules({ ...rules, [k]: { ...rules[k], on: e.target.checked } })} />{SOURCES[k]}</label></td><td className="pr-3">{rule(k, 'failures', 3, 1000)}</td><td>{rule(k, 'windowMin', 1, 1440)}</td></tr>)}</tbody>
            </table>
            <div className="flex flex-wrap items-end gap-4">
              <div><label className="label" htmlFor="ban-min">{t('First ban (min)')}</label><input id="ban-min" type="number" className="input w-24" min={5} max={10080} disabled={!owner} value={rules.banMin} onChange={(e) => setRules({ ...rules, banMin: Number(e.target.value) })} /></div>
              <div><label className="label" htmlFor="ban-max">{t('Longest ban (min)')}</label><input id="ban-max" type="number" className="input w-28" min={60} max={525600} disabled={!owner} value={rules.maxBanMin} onChange={(e) => setRules({ ...rules, maxBanMin: Number(e.target.value) })} /></div>
            </div>
            <p className="text-xs text-stone-500">{t('An address banned for WordPress or the SSH of the server no longer reaches any site of the server. With a load balancer or a CDN other than Cloudflare in front of your sites, add its addresses on the right first.')}</p>
            <p className="text-xs text-stone-500">{t('Banned again within 7 days: four times longer each time, up to the longest ban.')}</p>
          </div>
          <div>
            <label className="label" htmlFor="ban-allow">{t('Never banned automatically (one address or network per line)')}</label>
            <textarea id="ban-allow" className="input h-28 w-full font-mono" disabled={!owner} value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="203.0.113.0/24" />
            <p className="mt-1 text-xs text-stone-500">{t("Your servers, Cloudflare's proxies and the addresses a team member signed in from in the last 24 hours are never banned automatically either.")}</p>
          </div>
        </div>
        {owner && <div className="mt-3 flex justify-end"><button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button></div>}
      </details>
    </section>
  );
}

/** Which addresses the panel's outgoing requests (webhooks, notification channels, uptime checks…) may reach. */
export function EgressPolicy({ owner }: { owner: boolean }) {
  const toast = useToast();
  const key = ['settings', 'egress'];
  const q = useQuery({ queryKey: key, queryFn: () => get('/settings/egress') });
  const [f, setF] = useState<any>(null);
  const [test, setTest] = useState({ url: '', scope: 'customer' });
  const [verdict, setVerdict] = useState<any>(null);
  useEffect(() => {
    if (q.data && !f) setF({ ...q.data.policy, allowNetworks: q.data.policy.allowNetworks.join('\n'), denyHosts: q.data.policy.denyHosts.join('\n'), allowHosts: q.data.policy.allowHosts.join('\n') });
  }, [q.data, f]);
  const save = useMutation({
    mutationFn: () => api('PUT', '/settings/egress', { ...f, allowNetworks: lines(f.allowNetworks), denyHosts: lines(f.denyHosts), allowHosts: lines(f.allowHosts) }),
    onSuccess: () => { toast(t('Saved')); queryClient.invalidateQueries({ queryKey: key }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const check = useMutation({ mutationFn: () => post('/settings/egress/test', test), onSuccess: setVerdict, onError: (e: any) => toast(e.message, 'error') });
  if (!f) return null;
  const area = (k: string, label: string, placeholder: string) => (
    <div><label className="label" htmlFor={`egress-${k}`}>{label}</label>
      <textarea id={`egress-${k}`} className="input h-24 w-full font-mono" disabled={!owner} value={f[k]} placeholder={placeholder} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>
  );
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="egress">
      <h3 id="egress" className="font-semibold">{t('Outgoing requests')}</h3>
      <p className="mb-3 mt-0.5 text-stone-600">{t('Webhooks, notification channels, uptime checks and Git forges never reach private or local addresses (this server, your internal network, cloud metadata), unless you allow a network here.')}</p>
      <div className="grid gap-4 lg:grid-cols-3">
        {area('allowNetworks', t('Private networks allowed (one per line)'), '10.20.0.0/16')}
        {area('denyHosts', t('Hosts always refused'), '*.example.org')}
        <div>
          {area('allowHosts', t('Only these hosts for customers'), 'hooks.slack.com')}
          <label className="mt-1 flex items-center gap-2"><input type="checkbox" disabled={!owner} checked={f.allowHostsOnly} onChange={(e) => setF({ ...f, allowHostsOnly: e.target.checked })} />{t('Customers may only target these hosts')}</label>
        </div>
      </div>
      <label className="mt-3 flex items-center gap-2"><input type="checkbox" disabled={!owner} checked={f.teamPrivate} onChange={(e) => setF({ ...f, teamPrivate: e.target.checked })} />
        {t("The team's own webhooks and channels may target private networks")}</label>
      {owner && <div className="mt-3 flex justify-end"><button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate()}>{t('Save')}</button></div>}
      <form className="mt-4 flex flex-wrap items-end gap-3 border-t border-stone-100 pt-3" onSubmit={(e) => { e.preventDefault(); check.mutate(); }}>
        <div className="min-w-64 flex-1"><label className="label" htmlFor="egress-test">{t('Test an address (nothing is sent)')}</label>
          <input id="egress-test" className="input w-full font-mono" value={test.url} onChange={(e) => { setTest({ ...test, url: e.target.value }); setVerdict(null); }} placeholder="https://hooks.example.com/…" /></div>
        <select aria-label={t('Chosen by')} className="input" value={test.scope} onChange={(e) => { setTest({ ...test, scope: e.target.value }); setVerdict(null); }}>
          <option value="customer">{t('a customer')}</option><option value="team">{t('the team')}</option>
        </select>
        <button className="btn-ghost" disabled={!test.url || check.isPending}>{t('Test')}</button>
      </form>
      {verdict && (
        <p role="status" className={`mt-2 ${verdict.allowed ? 'text-emerald-700' : 'text-red-700'}`}>
          {verdict.allowed ? t('Allowed, through {address}.', { address: verdict.address }) : t('Refused: {reason}', { reason: verdict.reason })}
        </p>
      )}
    </section>
  );
}

const ADVICE_TONE: Record<string, string> = { ok: 'text-emerald-700', warn: 'text-amber-700', fail: 'text-red-700' };

/** Short checks of the platform's security settings, each with where to act. */
export function SecurityAdvisor() {
  const q = useQuery({ queryKey: ['security', 'advisor'], queryFn: () => get('/security/advisor'), refetchInterval: 60_000 });
  if (!q.data) return null;
  const todo = q.data.checks.filter((c: any) => c.status !== 'ok');
  const done = q.data.checks.filter((c: any) => c.status === 'ok');
  const label = (s: string) => ({ ok: t('OK'), warn: t('To improve'), fail: t('To fix') } as Record<string, string>)[s];
  const row = (c: any) => (
    <li key={c.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
      <div className="min-w-0 flex-1">
        <span className={`mr-2 text-xs font-semibold uppercase ${ADVICE_TONE[c.status]}`}>{label(c.status)}</span>
        <span className="font-medium">{c.title}</span>
        <div className="text-stone-600">{c.detail}</div>
      </div>
      {c.to && c.status !== 'ok' && <Link className="text-brand-700 hover:underline" to={c.to}>{t('Go there')}</Link>}
    </li>
  );
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="advisor">
      <div className="flex items-baseline justify-between gap-3">
        <h3 id="advisor" className="font-semibold">{t('Security advisor')}</h3>
        <span className="text-2xl font-semibold tabular-nums" aria-label={t('Score {score} out of 100', { score: q.data.score })}>{q.data.score}<span className="text-sm text-stone-500">/100</span></span>
      </div>
      {todo.length === 0 ? <p className="mt-1 text-stone-600">{t('Nothing to do: every check passes.')}</p> : <ul className="mt-1 divide-y divide-stone-100">{todo.map(row)}</ul>}
      {done.length > 0 && (
        <details className="mt-2"><summary className="cursor-pointer text-stone-600">{t('Checks that pass ({count})', { count: done.length })}</summary>
          <ul className="divide-y divide-stone-100">{done.map(row)}</ul></details>
      )}
    </section>
  );
}
