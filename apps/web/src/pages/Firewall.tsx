import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, ShieldCheck, ShieldOff, Trash2 } from 'lucide-react';
import { api, post, queryClient } from '../api';
import { ErrorBox, useToast } from '../components/ui';
import { t } from '../i18n';

type Proto = 'tcp' | 'udp' | 'both';
type From = 'anyone' | 'internal' | 'list';
interface Rule { id: string; ports: string; proto: Proto; action: 'allow' | 'deny'; from: From; sources: string[]; comment: string }
interface Config { version: 1; enabled: boolean; ping: boolean; rules: Rule[]; blocked: string[]; trusted: string[]; internal: string[] }

const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
const lines = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
const PROTO: Record<Proto, string> = { tcp: 'TCP', udp: 'UDP', both: 'TCP + UDP' };

function covers(ports: string, port: number) {
  return ports.split(',').some((p) => { const [a, b] = p.trim().split('-').map(Number); return port >= a && port <= (b || a); });
}

/** What the rules do to a port, read the way the server applies them: the first matching rule decides. */
function verdict(c: Config, port: number, proto: string, protectedPorts: number[]): { open: boolean; label: string } {
  if (!c.enabled) return { open: true, label: t('open (firewall off)') };
  const r = c.rules.find((x) => (x.proto === 'both' || x.proto === proto) && covers(x.ports, port));
  if (r) {
    if (r.action === 'deny') return { open: false, label: r.from === 'anyone' ? t('closed') : t('closed to some addresses') };
    return { open: true, label: r.from === 'anyone' ? t('open to anyone') : r.from === 'internal' ? t('internal networks only') : t('chosen addresses only') };
  }
  if (proto === 'tcp' && protectedPorts.includes(port)) return { open: true, label: t('open (protected)') };
  return { open: false, label: t('closed') };
}

/** Firewall of one server: ports, who may reach them (IPv4 and IPv6), blocked and trusted addresses. */
export function FirewallSection({ serverId, canEdit }: { serverId: number; canEdit: boolean }) {
  const toast = useToast();
  const key = ['servers', String(serverId), 'firewall'];
  const q = useQuery({ queryKey: key, queryFn: () => api('GET', `/servers/${serverId}/firewall`), refetchInterval: (query) => ((query.state.data as any)?.pending ? 5_000 : 60_000) });
  const [draft, setDraft] = useState<Config | null>(null);
  const [text, setText] = useState({ blocked: '', trusted: '', internal: '' });
  const [delay, setDelay] = useState(120);
  const [takeOver, setTakeOver] = useState(false);
  const [now, setNow] = useState(Date.now());
  const s = q.data;
  const pending = s?.pending ?? null;

  const reset = (c: Config) => { setDraft(structuredClone(c)); setText({ blocked: c.blocked.join('\n'), trusted: c.trusted.join('\n'), internal: c.internal.join('\n') }); };
  useEffect(() => { if (s && !draft) reset(s.pending?.config ?? s.config); }, [s]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!pending) return; const i = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(i); }, [pending]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const apply = useMutation({
    mutationFn: (c: Config) => api('PUT', `/servers/${serverId}/firewall`, { config: c, timeout_s: delay, take_over: takeOver }),
    onSuccess: (r: any) => { r.warnings?.forEach((w: string) => toast(w)); if (r.applied) toast(t('Firewall turned off')); refresh(); },
  });
  const confirm = useMutation({ mutationFn: () => post(`/servers/${serverId}/firewall/confirm`, { token: pending?.token }), onSuccess: () => { toast(t('Rules kept')); setDraft(null); refresh(); } });
  const rollback = useMutation({ mutationFn: () => post(`/servers/${serverId}/firewall/rollback`), onSuccess: () => { toast(t('Previous rules restored')); setDraft(null); refresh(); } });

  const ports = useMemo(() => {
    if (!s) return [];
    const m = new Map<string, { port: number; proto: string; what: string }>();
    for (const l of s.listening) if (l.public) m.set(`${l.proto}/${l.port}`, { port: l.port, proto: l.proto, what: [...new Set([m.get(`${l.proto}/${l.port}`)?.what, l.process].filter(Boolean))].join(', ') });
    for (const p of s.published) if (!/^127\.|^::1$/.test(p.address)) m.set(`${p.proto}/${p.port}`, { port: p.port, proto: p.proto, what: `${p.container} (Docker)` });
    return [...m.values()].filter((p) => p.proto === 'tcp' || p.proto === 'udp').sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
  }, [s]);

  if (!s || !draft) return <section className="card mb-6 p-4" aria-label={t('Firewall')}><h3 className="text-sm font-semibold">{t('Firewall')}</h3>{q.error ? <ErrorBox error={q.error} /> : <p className="text-sm text-stone-500">{t('Loading…')}</p>}</section>;

  const set = (patch: Partial<Config>) => setDraft({ ...draft, ...patch });
  const setRule = (i: number, patch: Partial<Rule>) => set({ rules: draft.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const move = (i: number, d: number) => { const r = [...draft.rules]; [r[i], r[i + d]] = [r[i + d], r[i]]; set({ rules: r }); };
  const full = (): Config => ({ ...draft, blocked: lines(text.blocked), trusted: lines(text.trusted), internal: lines(text.internal) });
  const keepUsed = () => {
    const add = ports.filter((p) => !verdict({ ...draft, enabled: true }, p.port, p.proto, s.protected).open)
      .map((p) => ({ id: newId(), ports: String(p.port), proto: p.proto as Proto, action: 'allow' as const, from: 'anyone' as From, sources: [], comment: p.what.slice(0, 80).replace(/["\\]/g, '') }));
    set({ rules: [...draft.rules, ...add] });
  };
  const left = pending ? Math.max(0, Math.round((new Date(pending.deadline).getTime() - now) / 1000)) : 0;
  const locked = !canEdit || !!pending;
  const dirty = JSON.stringify(full()) !== JSON.stringify(s.config);

  return (
    <section className="card mb-6 space-y-4 p-4" aria-label={t('Firewall')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            {s.active ? <ShieldCheck className="h-4 w-4 text-emerald-700" aria-hidden /> : <ShieldOff className="h-4 w-4 text-stone-500" aria-hidden />}
            {t('Firewall')}
            <span className={`rounded px-1.5 py-0.5 text-xs font-normal ${pending ? 'bg-amber-50 text-amber-800' : s.active ? 'bg-emerald-50 text-emerald-800' : 'bg-stone-100 text-stone-600'}`}>
              {pending ? t('waiting for confirmation') : s.active ? t('firewall on') : t('firewall off')}
            </span>
          </h3>
          <p className="text-sm text-stone-600">{t('Choose which ports of this server can be reached, and from where. Applies to IPv4 and IPv6, and to the ports Docker publishes, which bypass ufw.')}</p>
          <p className="mt-1 text-xs text-stone-500">
            {t('Always reachable: SSH ({ssh}) and the panel ({panel}) for the addresses connected now ({keep}). A change is undone by the server itself if you do not confirm it.', {
              ssh: s.env.sshPorts.join(', '), panel: s.env.panelPorts.join(', '), keep: (s.env.keep ?? []).join(', ') || t('none') })}
          </p>
        </div>
        {s.active && <div className="text-right text-xs text-stone-500">{t('{value} packets refused since the rules were loaded', { value: s.dropped.toLocaleString('fr-FR') })}</div>}
      </div>

      {pending && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="font-semibold">{t('New rules applied: check that everything still works, then keep them.')}</p>
          <p className="mt-0.5">{t('Open a new SSH connection and reload a site. Without confirmation, the previous rules come back in {value} s.', { value: left })}</p>
          {canEdit && <div className="mt-2 flex flex-wrap gap-2">
            <button className="btn-primary" disabled={confirm.isPending} onClick={() => confirm.mutate()}>{t('Everything works: keep these rules')}</button>
            <button className="btn-ghost" disabled={rollback.isPending} onClick={() => rollback.mutate()}>{t('Undo now')}</button>
          </div>}
          {(confirm.error || rollback.error) && <ErrorBox error={confirm.error || rollback.error} />}
        </div>
      )}

      {!s.available && <p className="text-sm text-amber-800">{t('nftables is not installed on this server: it will be installed when the rules are first applied.')}</p>}
      {s.conflicts.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3 text-sm text-amber-900">
          {t('{value} is active on this server and can still block the ports you open here.', { value: s.conflicts.join(', ') })}
          {canEdit && <label className="mt-1 flex items-center gap-2"><input type="checkbox" checked={takeOver} onChange={(e) => setTakeOver(e.target.checked)} /> {t('Turn it off when applying (turned back on if the change is undone)')}</label>}
        </div>
      )}
      {s.others.some((o: string) => o === 'crowdsec' || o === 'fail2ban') && (
        <p className="text-xs text-stone-500">{t('{value} also runs on this server: the addresses it bans are refused on top of these rules.', { value: s.others.filter((o: string) => o === 'crowdsec' || o === 'fail2ban').map((o: string) => (o === 'crowdsec' ? 'CrowdSec' : 'fail2ban')).join(t(' and ')) })}</p>
      )}

      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" disabled={locked} checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        {t('Turn on the firewall: ports not listed below are closed')}
      </label>

      <div>
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
          <h4 className="text-[13px] font-semibold text-stone-700">{t('Port rules')}</h4>
          <span className="text-xs text-stone-500">{t('In order: the first rule that matches decides.')}</span>
        </div>
        <div className="relative overflow-x-auto rounded-lg border border-stone-200">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-stone-50"><tr>
              <th className="th">{t('Ports')}</th><th className="th">{t('Protocol')}</th><th className="th">{t('Action')}</th><th className="th">{t('From')}</th><th className="th">{t('Note')}</th><th className="th"><span className="sr-only">{t('Order')}</span></th>
            </tr></thead>
            <tbody>
              {draft.rules.length === 0 && <tr><td className="td text-stone-500" colSpan={6}>{t('No rule: only SSH and the panel stay open once the firewall is on.')}</td></tr>}
              {draft.rules.map((r, i) => (
                <tr key={r.id} className="align-top">
                  <td className="td"><input className="input w-28 font-mono" aria-label={t('Ports')} disabled={locked} value={r.ports} placeholder="80,443 · 8000-8100" onChange={(e) => setRule(i, { ports: e.target.value })} /></td>
                  <td className="td"><select className="input w-28" aria-label={t('Protocol')} disabled={locked} value={r.proto} onChange={(e) => setRule(i, { proto: e.target.value as Proto })}>
                    {(Object.keys(PROTO) as Proto[]).map((p) => <option key={p} value={p}>{PROTO[p]}</option>)}</select></td>
                  <td className="td"><select className="input w-28" aria-label={t('Action')} disabled={locked} value={r.action} onChange={(e) => setRule(i, { action: e.target.value as Rule['action'] })}>
                    <option value="allow">{t('Allow')}</option><option value="deny">{t('Refuse')}</option></select></td>
                  <td className="td space-y-1">
                    <select className="input w-56" aria-label={t('From')} disabled={locked} value={r.from} onChange={(e) => setRule(i, { from: e.target.value as From })}>
                      <option value="anyone">{t('Anyone (internet)')}</option><option value="internal">{t('Internal networks only')}</option><option value="list">{t('Chosen addresses')}</option></select>
                    {r.from === 'list' && <textarea className="input h-16 w-56 font-mono text-xs" aria-label={t('Addresses')} disabled={locked} placeholder={'203.0.113.4\n2001:db8::/32'}
                      defaultValue={r.sources.join('\n')} onBlur={(e) => setRule(i, { sources: lines(e.target.value) })} />}
                  </td>
                  <td className="td"><input className="input w-36" aria-label={t('Note')} disabled={locked} maxLength={80} value={r.comment} onChange={(e) => setRule(i, { comment: e.target.value.replace(/["\\]/g, '') })} /></td>
                  <td className="td whitespace-nowrap">
                    <button className="btn-ghost px-1.5" disabled={locked || i === 0} onClick={() => move(i, -1)} aria-label={t('Move up')}><ArrowUp className="h-3.5 w-3.5" /></button>
                    <button className="btn-ghost ml-1 px-1.5" disabled={locked || i === draft.rules.length - 1} onClick={() => move(i, 1)} aria-label={t('Move down')}><ArrowDown className="h-3.5 w-3.5" /></button>
                    <button className="btn-ghost ml-1 px-1.5" disabled={locked} onClick={() => set({ rules: draft.rules.filter((_, j) => j !== i) })} aria-label={t('Remove the rule')}><Trash2 className="h-3.5 w-3.5" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!locked && <div className="mt-2 flex flex-wrap gap-2">
          <button className="btn-ghost" onClick={() => set({ rules: [...draft.rules, { id: newId(), ports: '', proto: 'tcp', action: 'allow', from: 'anyone', sources: [], comment: '' }] })}><Plus className="h-4 w-4" />{t('Add a rule')}</button>
          <button className="btn-ghost" onClick={keepUsed}>{t('Keep open the ports in use today')}</button>
        </div>}
      </div>

      <div>
        <h4 className="mb-1 text-[13px] font-semibold text-stone-700">{t('Ports in use on this server')}</h4>
        {ports.length === 0 ? <p className="text-sm text-stone-500">{t('No port listening on a public address.')}</p> : (
          <ul className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {ports.map((p) => { const v = verdict({ ...full(), enabled: draft.enabled }, p.port, p.proto, s.protected); return (
              <li key={`${p.proto}/${p.port}`} className="flex items-baseline gap-2">
                <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${v.open ? 'bg-emerald-600' : 'bg-red-600'}`} aria-hidden />
                <span className="font-mono">{p.port}/{p.proto}</span>
                <span className="truncate text-stone-500" title={p.what}>{p.what || '—'}</span>
                <span className={`ml-auto shrink-0 text-xs ${v.open ? 'text-stone-600' : 'text-red-700'}`}>{v.label}</span>
              </li>); })}
          </ul>
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <div><label className="label" htmlFor={`fw-blocked-${serverId}`}>{t('Blocked addresses')}</label>
          <textarea id={`fw-blocked-${serverId}`} className="input h-24 font-mono text-xs" disabled={locked} placeholder={'192.0.2.66\n2001:db8:bad::/48'} value={text.blocked} onChange={(e) => setText({ ...text, blocked: e.target.value })} />
          <p className="mt-1 text-xs text-stone-500">{t('Refused on every port. One IPv4 or IPv6 address or network per line.')}</p></div>
        <div><label className="label" htmlFor={`fw-trusted-${serverId}`}>{t('Trusted addresses')}</label>
          <textarea id={`fw-trusted-${serverId}`} className="input h-24 font-mono text-xs" disabled={locked} placeholder="198.51.100.7" value={text.trusted} onChange={(e) => setText({ ...text, trusted: e.target.value })} />
          <p className="mt-1 text-xs text-stone-500">{t('Allowed on every port: your office, your other servers.')}</p></div>
        <div><label className="label" htmlFor={`fw-internal-${serverId}`}>{t('Extra internal networks')}</label>
          <textarea id={`fw-internal-${serverId}`} className="input h-24 font-mono text-xs" disabled={locked} placeholder="203.0.113.0/24" value={text.internal} onChange={(e) => setText({ ...text, internal: e.target.value })} />
          <p className="mt-1 text-xs text-stone-500">{t('Already internal: {value} and WireGuard.', { value: s.defaultInternal.join(', ') })}</p></div>
      </div>

      <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={locked} checked={draft.ping} onChange={(e) => set({ ping: e.target.checked })} />{t('Answer ping (IPv4 and IPv6, rate limited)')}</label>

      {canEdit && !pending && (
        <div className="flex flex-wrap items-center gap-3 border-t border-stone-100 pt-3">
          <button className="btn-primary" disabled={!dirty || apply.isPending} onClick={() => apply.mutate(full())}>{apply.isPending ? t('Applying…') : t('Apply')}</button>
          <label className="flex items-center gap-2 text-sm text-stone-600">{t('Undo unless confirmed within')}
            <select className="input w-28" value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
              {[60, 120, 300, 600].map((d) => <option key={d} value={d}>{d < 120 ? `${d} s` : `${d / 60} min`}</option>)}</select></label>
          {dirty && <button className="btn-ghost" onClick={() => reset(s.config)}>{t('Discard changes')}</button>}
        </div>
      )}
      {apply.error && <ErrorBox error={apply.error} />}
    </section>
  );
}
