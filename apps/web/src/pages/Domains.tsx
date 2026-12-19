import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleDashed, ExternalLink, Lock, Plus, Trash2 } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, Loading, useToast } from '../components/ui';
import { CloudflareCard } from '../components/CloudflareCard';
import { MaintenanceCard } from '../components/MaintenanceCard';
import { t } from '../i18n';
import { isStaff, useMe } from '../me';

const DNS: Record<string, [string, string, typeof CheckCircle2]> = {
  ok: ['DNS correct', 'text-emerald-700', CheckCircle2],
  cloudflare: [t('Through the Cloudflare proxy'), 'text-emerald-700', CheckCircle2],
  mismatch: ['Pointe ailleurs', 'text-amber-700', CircleAlert],
  unresolved: [t('No DNS record yet'), 'text-red-700', CircleAlert],
  unknown: [t('DNS check failed (resolver unreachable)'), 'text-amber-700', CircleAlert],
  preview: [t('Preview address'), 'text-stone-500', CircleDashed],
};

export function DomainsTab({ envId }: { envId: number }) {
  const can = useCan();
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'domains'], queryFn: () => get(`/environments/${envId}/domains`) });
  const [draft, setDraft] = useState('');
  const save = useMutation({
    mutationFn: (domains: string[]) => api('PUT', `/environments/${envId}/domains`, { domains, redeploy: true }),
    onSuccess: (r: any) => { toast(r.live ? t('Domains live, without restarting the site') : r.deploymentId ? t('Domains saved, redeploy started') : t('Domains saved')); setDraft(''); queryClient.invalidateQueries({ queryKey: ['env', envId] }); },
  });
  if (!q.data) return <Loading error={q.error} />;
  const domains: string[] = q.data.domains;
  const checks = Object.fromEntries(q.data.checks.map((c: any) => [c.domain, c]));
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
      <div className="space-y-4">
        {domains.length === 0 ? <Empty>Aucun domaine.</Empty> : (
          <div className="card divide-y divide-stone-100">
            {domains.map((d) => {
              const c = checks[d]; const [label, tone, Icon] = DNS[c?.status ?? 'preview'];
              return (
                <div key={d} className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="min-w-0">
                    <a href={`https://${d}`} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 break-all font-medium text-stone-900 hover:text-brand-700">
                      {(c?.status === 'ok' || c?.status === 'cloudflare') && <Lock className="h-3.5 w-3.5 text-emerald-600" aria-label="HTTPS" />}{d}<ExternalLink className="h-3 w-3 text-stone-400" />
                    </a>
                    <div className={`mt-0.5 flex items-center gap-1 text-xs ${tone}`}><Icon className="h-3.5 w-3.5" />{label}{c?.status === 'mismatch' && c.found.length > 0 && <span className="text-stone-500"> ({c.found.join(', ')})</span>}</div>
                  </div>
                  {can('settings') && domains.length > 1 && (
                    <button className="rounded-md p-1.5 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={`Retirer ${d}`} disabled={save.isPending}
                      onClick={() => { if (confirm(t('Remove {d}? The site will no longer answer at this address.', { d }))) save.mutate(domains.filter((x) => x !== d)); }}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {can('settings') && (
          <form className="card flex flex-wrap items-end gap-2 p-4" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) save.mutate([...domains, draft]); }}>
            <div className="min-w-0 flex-1 basis-56"><label className="label" htmlFor="new-domain">{t('Add a domain')}</label>
              <input id="new-domain" className="input" placeholder="www.exemple.ci" value={draft} onChange={(e) => setDraft(e.target.value)} autoComplete="off" /></div>
            <button className="btn-primary" disabled={save.isPending || !draft.trim()}><Plus className="h-4 w-4" />{t('Add')}</button>
            <div className="w-full"><ErrorBox error={save.error} /></div>
          </form>
        )}
        <button className="text-sm text-brand-700 hover:underline" onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? t('Checking…') : t('Check the DNS again')}</button>
        {can('settings') && <CloudflareCard envId={envId} />}
        <MaintenanceCard envId={envId} canEdit={can('settings')} />
        <WebRulesSection envId={envId} />
      </div>
      <aside className="card h-fit p-4 text-sm">
        <h3 className="mb-2 font-semibold">{t('Point a domain')}</h3>
        {q.data.target ? (
          <>
            <p className="mb-3 text-stone-600">{t('In the DNS zone of each domain (registrar or Cloudflare), create:')}</p>
            <table className="w-full text-xs"><thead><tr className="text-left text-stone-500"><th className="pb-1">Type</th><th className="pb-1">{t('Name')}</th><th className="pb-1">{t('Value')}</th></tr></thead>
              <tbody className="font-mono">
                {(domains.length ? domains : ['exemple.ci', 'www.exemple.ci']).filter((d) => !d.endsWith('.localhost')).map((d) => (
                  <tr key={d}><td className="py-1 pr-2 align-top">A</td><td className="break-all pr-2 align-top">{d}</td><td className="break-all align-top">{q.data.target}</td></tr>
                ))}
              </tbody></table>
            <p className="mt-3 text-xs text-stone-500">{t('The HTTPS certificate is obtained automatically as soon as the DNS is correct. Propagation can take from a few minutes to a few hours.')}</p>
            <p className="mt-2 text-xs text-stone-500">{t('Cloudflare: the record can be proxied (orange cloud). Set SSL/TLS to "Full", or to "Full (strict)" with the Cloudflare card below.')}</p>
          </>
        ) : isStaff(me) ? (
          <p className="text-stone-600">{t('The public IP address of this server could not be detected. Set it with DNS_TARGET=<address> in /opt/navirack/navirack.env, then run "navirack restart".')}</p>
        ) : <p className="text-stone-600">{t('The server address is not available yet: contact your host.')}</p>}
        <p className="mt-3 text-xs text-stone-500">Un domaine ne peut être rattaché qu'à un seul site.</p>
      </aside>
    </div>
  );
}

/**
 * Values asked by an AI agent (?request=…): the owner types them here; the agent only learns which names are filled.
 */
function SecretRequest({ envId, onSaved }: { envId: number; onSaved: () => void }) {
  const requestId = Number(new URLSearchParams(location.search).get('request')) || 0;
  const toast = useToast();
  const q = useQuery({ queryKey: ['secret-request', requestId], queryFn: () => get(`/secret-requests/${requestId}`), enabled: requestId > 0 });
  const [values, setValues] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => api('PATCH', `/environments/${envId}/variables`, { set: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '')) }),
    onSuccess: () => { toast(t('Saved: your agent sees that these values are filled, never the values')); setValues({}); q.refetch(); onSaved(); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!requestId || !q.data || q.data.environment_id !== envId) return null;
  const r = q.data;
  if (!r.missing.length) return <section className="card border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">{t('Every value asked by your AI agent is filled in.')}</section>;
  return (
    <section className="card border-amber-200 p-4">
      <h3 className="text-sm font-semibold">{t('Your AI agent asks for these values')}</h3>
      {r.note && <p className="mt-1 text-sm text-stone-600">{r.note}</p>}
      <p className="mb-3 mt-1 text-xs text-stone-500">{t('Type them here, never in the conversation with the agent. It will only see which ones are filled.')}</p>
      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        {r.missing.map((name: string) => (
          <div key={name} className="grid gap-1 sm:grid-cols-[14rem_1fr] sm:items-center">
            <label className="font-mono text-xs" htmlFor={`secret-${name}`}>{name}</label>
            <input id={`secret-${name}`} className="input" type="password" autoComplete="off" value={values[name] ?? ''} onChange={(e) => setValues({ ...values, [name]: e.target.value })} />
          </div>
        ))}
        <button className="btn-primary" disabled={save.isPending || !Object.values(values).some((v) => v)}>{t('Save')}</button>
      </form>
    </section>
  );
}

export function VariablesTab({ envId, env }: { envId: number; env: any }) {
  const can = useCan();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'variables'], queryFn: () => get(`/environments/${envId}/variables`), enabled: can('settings') });
  const [k, setK] = useState(''); const [v, setV] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [pendingRedeploy, setPendingRedeploy] = useState(false);
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId] });
  const save = useMutation({
    mutationFn: (body: any) => api('PATCH', `/environments/${envId}/variables`, body),
    onSuccess: (r: any) => { if (r.deploymentId) { toast(t('Redeploy started')); setPendingRedeploy(false); } else { toast(t('Variable saved')); setPendingRedeploy(true); } setK(''); setV(''); setEditing(null); inv(); },
  });
  const [sleep, setSleep] = useState<string>(env.sleep_after_min ? String(env.sleep_after_min) : '');
  const sleepM = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/sleep`, { minutes: sleep ? Number(sleep) : null }),
    onSuccess: () => { toast(sleep ? t('Sleeps after {sleep} min without a visit', { sleep }) : t('Sleep turned off')); inv(); },
  });
  if (!can('settings')) return <div className="card p-6 text-sm text-stone-600">Vous n'avez pas le droit de modifier la configuration de cet environnement.</div>;
  if (!q.data) return <Loading error={q.error} />;
  const user = q.data.filter((x: any) => !x.system);
  const sys = q.data.filter((x: any) => x.system);
  return (
    <div className="space-y-6">
      <SecretRequest envId={envId} onSaved={inv} />
      <section className="card p-4">
        <h3 className="text-sm font-semibold">Mise en veille automatique</h3>
        <p className="mb-3 text-sm text-stone-600">Le site s'arrête après une période sans visite et redémarre à la visite suivante (quelques secondes d'attente). Idéal pour les préproductions.</p>
        {env.allow_sleep === false ? <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm text-stone-600">{t('Not included in this customer\'s plan: the site always stays online.')}</p> : (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); sleepM.mutate(); }}>
          <div><label className="label" htmlFor="sleep">{t('After')}</label>
            <select id="sleep" className="input w-48" value={sleep} onChange={(e) => setSleep(e.target.value)}>
              <option value="">Jamais (toujours en ligne)</option>
              {[15, 30, 60, 120, 360, 1440].map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : `${m / 60} heure${m > 60 ? 's' : ''}`}</option>)}
            </select></div>
          <button className="btn-ghost" disabled={sleepM.isPending || sleep === (env.sleep_after_min ? String(env.sleep_after_min) : '')}>{t('Save')}</button>
          <div className="w-full"><ErrorBox error={sleepM.error} /></div>
        </form>)}
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Variables d'environnement</h3>
          {pendingRedeploy && <button className="btn-primary" onClick={() => save.mutate({ redeploy: true })}>{t('Redeploy to apply')}</button>}
        </div>
        <p className="mb-3 text-sm text-stone-600">Lues par l'application au démarrage (clés d'API, réglages). Les valeurs ne sont jamais réaffichées : pour en changer une, saisissez la nouvelle.</p>
        <div className="card divide-y divide-stone-100">
          {user.length === 0 && <div className="p-4 text-sm text-stone-500">{t('No custom variable.')}</div>}
          {user.map((x: any) => (
            <div key={x.key} className="flex flex-wrap items-center gap-3 p-3">
              <code className="min-w-0 flex-1 break-all font-mono text-sm">{x.key}</code>
              {editing === x.key ? (
                <form className="flex flex-1 basis-64 gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate({ set: { [x.key]: v } }); }}>
                  <input className="input font-mono" autoFocus placeholder="Nouvelle valeur" value={v} onChange={(e) => setV(e.target.value)} aria-label={t('New value of {key}', { key: x.key })} />
                  <button className="btn-primary" disabled={save.isPending}>OK</button><button type="button" className="btn-ghost" onClick={() => setEditing(null)}>{t('Cancel')}</button>
                </form>
              ) : (
                <>
                  <span className="font-mono text-xs text-stone-400">{'•'.repeat(Math.min(12, Math.max(4, x.length)))}</span>
                  <button className="text-xs text-brand-700 hover:underline" onClick={() => { setEditing(x.key); setV(''); }}>{t('Edit')}</button>
                  <button className="text-xs text-red-700 hover:underline" onClick={() => { if (confirm(`Supprimer ${x.key} ?`)) save.mutate({ remove: [x.key] }); }}>{t('Delete')}</button>
                </>
              )}
            </div>
          ))}
          <form className="flex flex-wrap items-end gap-2 bg-stone-50/60 p-3" onSubmit={(e) => { e.preventDefault(); save.mutate({ set: { [k.trim()]: v } }); }}>
            <div className="basis-48"><label className="label" htmlFor="var-key">{t('Name')}</label><input id="var-key" className="input font-mono uppercase" placeholder="API_KEY" value={k} onChange={(e) => setK(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} /></div>
            <div className="min-w-0 flex-1 basis-56"><label className="label" htmlFor="var-val">Valeur</label><input id="var-val" className="input font-mono" value={editing ? '' : v} disabled={!!editing} onChange={(e) => setV(e.target.value)} /></div>
            <button className="btn-ghost" disabled={save.isPending || !k.trim() || !!editing}><Plus className="h-4 w-4" />{t('Add')}</button>
          </form>
        </div>
        <ErrorBox error={save.error} />
        {sys.length > 0 && (
          <div className="mt-3 text-xs text-stone-500">{t('Managed by the platform (read-only):')}
            <div className="mt-1 flex flex-wrap gap-1.5">{sys.map((x: any) => <code key={x.key} className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[11px] text-stone-600">{x.key}</code>)}</div></div>
        )}
      </section>
    </div>
  );
}

type Redirect = { from: string; to: string; code: 301 | 302 };
export function WebRulesSection({ envId }: { envId: number }) {
  const can = useCan();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'web-rules'], queryFn: () => get(`/environments/${envId}/web-rules`) });
  const [f, setF] = useState<any>(null);
  const [ips, setIps] = useState('');
  const [users, setUsers] = useState<{ user: string; password: string; existing: boolean }[]>([]);
  useEffect(() => {
    if (!q.data) return;
    setF(q.data.rules); setIps(q.data.rules.ip_allow.join('\n'));
    setUsers(q.data.rules.basic_auth.users.map((u: any) => ({ user: u.user, password: '', existing: true })));
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/web-rules`, {
      rules: { ...f, ip_allow: ips.split(/[\s,]+/).filter(Boolean) },
      users: users.filter((u) => u.user.trim()).map((u) => ({ user: u.user.trim(), ...(u.password ? { password: u.password } : {}) })),
    }),
    onSuccess: (r: any) => { toast(r.live ? t('Rules applied, without restarting the site') : r.deploymentId ? t('Rules saved, redeploy started') : t('Rules saved')); queryClient.invalidateQueries({ queryKey: ['env', envId] }); },
  });
  if (!f) return <Loading error={q.error} />;
  const ro = !can('settings');
  const setR = (i: number, patch: Partial<Redirect>) => setF({ ...f, redirects: f.redirects.map((r: Redirect, j: number) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <section className="card space-y-3 p-4">
        <h3 className="text-sm font-semibold">{t('HTTPS and redirects')}</h3>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={ro} checked={f.force_https} onChange={(e) => setF({ ...f, force_https: e.target.checked })} />{t('Force HTTPS (http:// redirected to https://)')}</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={ro} checked={f.hsts} onChange={(e) => setF({ ...f, hsts: e.target.checked })} />HSTS : les navigateurs n'utiliseront plus que HTTPS pendant un an <span className="text-xs text-stone-500">(à n'activer qu'une fois HTTPS fiable)</span></label>
        <div><label className="label" htmlFor="canonical">Adresse principale</label>
          <select id="canonical" className="input max-w-md" disabled={ro} value={f.canonical} onChange={(e) => setF({ ...f, canonical: e.target.value })}>
            <option value="none">{t('No redirect between www and without www')}</option>
            <option value="apex">{t('Without www (www.exemple.ci → exemple.ci)')}</option>
            <option value="www">{t('With www (exemple.ci → www.exemple.ci)')}</option>
          </select></div>
        <div><label className="label" htmlFor="noindex">{t('Search engines')}</label>
          <select id="noindex" className="input max-w-md" disabled={ro} value={f.noindex ?? 'auto'} onChange={(e) => setF({ ...f, noindex: e.target.value })}>
            <option value="auto">{q.data.env_name === 'production' ? t('Automatic: indexing allowed in production') : t('Automatic: not indexed (environment “{env_name}”)', { env_name: q.data.env_name })}</option>
            <option value="on">{t('Never index (X-Robots-Tag: noindex header)')}</option>
            <option value="off">Toujours autoriser l'indexation</option>
          </select>
          {q.data.env_name !== 'production' && f.noindex === 'off' && <p className="mt-1 text-xs text-amber-700">{t('An indexed copy of your site can compete with production in search results.')}</p>}
        </div>
        <div><label className="label" htmlFor="waf">Pare-feu applicatif (WAF)</label>
          <select id="waf" className="input max-w-md" disabled={ro} value={f.waf ?? 'auto'} onChange={(e) => setF({ ...f, waf: e.target.value })}>
            <option value="auto">{q.data.waf?.wordpress ? t('Automatic: on (WordPress detected)') : t('Automatic: off (always on for WordPress)')}</option>
            <option value="on">Toujours actif</option>
            <option value="off">{t('Off')}</option>
          </select>
          <p className="mt-1 text-xs text-stone-500">{q.data.waf?.available
            ? t('Blocks known attacks (published flaws, injections) in the proxy before they reach the site, with no extra process. If the firewall does not answer, the site stays reachable.')
            : t('Not installed on this server yet (host\'s “navirack waf-setup” command): the setting will apply as soon as it is installed.')}</p>
        </div>
        <RateLimitField value={f.rate_limit ?? { enabled: false, average: 20, burst: 100, source: 'ip' }} disabled={ro} onChange={(rate_limit) => setF({ ...f, rate_limit })} />
        <div>
          <div className="label">{t('Page redirects')}</div>
          {f.redirects.length === 0 && <p className="text-xs text-stone-500">{t('None. Useful after a redesign to keep the ranking of old addresses.')}</p>}
          <div className="space-y-2">
            {f.redirects.map((r: Redirect, i: number) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <input aria-label="Ancienne adresse" className="input basis-48 flex-1 font-mono text-xs" placeholder="/ancienne-page" disabled={ro} value={r.from} onChange={(e) => setR(i, { from: e.target.value })} />
                <span className="text-stone-400">→</span>
                <input aria-label="Nouvelle adresse" className="input basis-56 flex-1 font-mono text-xs" placeholder={t('/new-page or https://…')} disabled={ro} value={r.to} onChange={(e) => setR(i, { to: e.target.value })} />
                <select aria-label={t('Redirect type')} className="input w-36" disabled={ro} value={r.code} onChange={(e) => setR(i, { code: Number(e.target.value) as 301 | 302 })}>
                  <option value={301}>{t('301 permanent')}</option><option value={302}>302 temporaire</option>
                </select>
                {!ro && <button type="button" className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={t('Remove the redirect')} onClick={() => setF({ ...f, redirects: f.redirects.filter((_: unknown, j: number) => j !== i) })}><Trash2 className="h-4 w-4" /></button>}
              </div>
            ))}
          </div>
          {!ro && <button type="button" className="btn-ghost mt-2" onClick={() => setF({ ...f, redirects: [...f.redirects, { from: '', to: '', code: 301 }] })}><Plus className="h-4 w-4" />{t('Add a redirect')}</button>}
        </div>
      </section>
      <section className="card space-y-3 p-4">
        <h3 className="text-sm font-semibold">Protection de l'accès</h3>
        <div><label className="label" htmlFor="ip-allow">N'autoriser que ces adresses IP <span className="font-normal text-stone-500">{t('(empty = everyone; one per line, CIDR ranges accepted)')}</span></label>
          <textarea id="ip-allow" rows={2} className="input font-mono text-xs" placeholder="203.0.113.10&#10;198.51.100.0/24" disabled={ro} value={ips} onChange={(e) => setIps(e.target.value)} /></div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={ro} checked={f.basic_auth.enabled} onChange={(e) => { setF({ ...f, basic_auth: { ...f.basic_auth, enabled: e.target.checked } }); if (e.target.checked && !users.length) setUsers([{ user: '', password: '', existing: false }]); }} />{t('Protect the site with a password (handy for staging)')}</label>
        {f.basic_auth.enabled && (
          <div className="space-y-2">
            {users.map((u, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <input aria-label="Identifiant" className="input basis-40 flex-1" placeholder="identifiant" disabled={ro || u.existing} value={u.user} onChange={(e) => setUsers(users.map((x, j) => (j === i ? { ...x, user: e.target.value } : x)))} />
                <input aria-label={t('Password')} className="input basis-48 flex-1" type="password" autoComplete="new-password" placeholder={u.existing ? t('unchanged') : t('password (8 chars min.)')} disabled={ro} value={u.password} onChange={(e) => setUsers(users.map((x, j) => (j === i ? { ...x, password: e.target.value } : x)))} />
                {!ro && <button type="button" className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label="Retirer l'utilisateur" onClick={() => setUsers(users.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>}
              </div>
            ))}
            {!ro && <button type="button" className="btn-ghost" onClick={() => setUsers([...users, { user: '', password: '', existing: false }])}><Plus className="h-4 w-4" />{t('Add a user')}</button>}
          </div>
        )}
      </section>
      <ErrorBox error={save.error} />
      {!ro && <div className="flex justify-end"><button className="btn-primary" disabled={save.isPending}>{save.isPending ? 'Enregistrement…' : t('Save and apply')}</button></div>}
    </form>
  );
}

type RateLimit = { enabled: boolean; average: number; burst: number; source: 'ip' | 'cloudflare' };
/** Presets for people who do not count requests; the numbers stay editable for those who do. */
const RATE_PRESETS: Array<{ id: string; label: string; average: number; burst: number }> = [
  { id: 'relaxed', label: 'Relaxed (50 requests/s per visitor)', average: 50, burst: 200 },
  { id: 'normal', label: 'Normal (20 requests/s per visitor)', average: 20, burst: 100 },
  { id: 'strict', label: 'Strict (5 requests/s per visitor)', average: 5, burst: 30 },
];

function RateLimitField({ value: v, disabled, onChange }: { value: RateLimit; disabled: boolean; onChange: (v: RateLimit) => void }) {
  const preset = RATE_PRESETS.find((p) => p.average === v.average && p.burst === v.burst)?.id ?? 'custom';
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={disabled} checked={v.enabled} onChange={(e) => onChange({ ...v, enabled: e.target.checked })} />{t('Limit the requests of each visitor (against floods and brute force)')}</label>
      {v.enabled && (
        <div className="space-y-2 pl-6">
          <select aria-label={t('Limit level')} className="input max-w-md" disabled={disabled} value={preset}
            onChange={(e) => { const p = RATE_PRESETS.find((x) => x.id === e.target.value); if (p) onChange({ ...v, average: p.average, burst: p.burst }); }}>
            {RATE_PRESETS.map((p) => <option key={p.id} value={p.id}>{t(p.label)}</option>)}
            {preset === 'custom' && <option value="custom">{t('Custom')}</option>}
          </select>
          <div className="flex flex-wrap gap-3">
            <label className="text-xs text-stone-600">{t('Requests per second')}
              <input type="number" min={1} max={10000} className="input mt-1 w-32" disabled={disabled} value={v.average} onChange={(e) => onChange({ ...v, average: Number(e.target.value) })} /></label>
            <label className="text-xs text-stone-600">{t('Allowed at once')}
              <input type="number" min={1} max={20000} className="input mt-1 w-32" disabled={disabled} value={v.burst} onChange={(e) => onChange({ ...v, burst: Number(e.target.value) })} /></label>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={disabled} checked={v.source === 'cloudflare'} onChange={(e) => onChange({ ...v, source: e.target.checked ? 'cloudflare' : 'ip' })} />{t('The site is behind Cloudflare\'s proxy (orange cloud)')}</label>
          <p className="text-xs text-stone-500">{t('Beyond the limit the visitor gets a “429 Too many requests” answer for a moment; the site itself never sees those requests. Behind Cloudflare, tick the box, otherwise all visitors would share the limit of Cloudflare\'s addresses.')}</p>
        </div>
      )}
    </div>
  );
}
