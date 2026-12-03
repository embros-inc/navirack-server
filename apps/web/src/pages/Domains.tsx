import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleDashed, ExternalLink, Lock, Plus, Trash2 } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, Loading, useToast } from '../components/ui';
import { CloudflareCard } from '../components/CloudflareCard';

const DNS: Record<string, [string, string, typeof CheckCircle2]> = {
  ok: ['DNS correct', 'text-emerald-700', CheckCircle2],
  cloudflare: ['Via le proxy Cloudflare', 'text-emerald-700', CheckCircle2],
  mismatch: ['Pointe ailleurs', 'text-amber-700', CircleAlert],
  unresolved: ['Aucun enregistrement DNS', 'text-red-700', CircleAlert],
  preview: ['Adresse de prévisualisation', 'text-stone-500', CircleDashed],
};

export function DomainsTab({ envId }: { envId: number }) {
  const can = useCan();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'domains'], queryFn: () => get(`/environments/${envId}/domains`) });
  const [draft, setDraft] = useState('');
  const save = useMutation({
    mutationFn: (domains: string[]) => api('PUT', `/environments/${envId}/domains`, { domains, redeploy: true }),
    onSuccess: (r: any) => { toast(r.live ? 'Domaines en ligne, sans redémarrage du site' : r.deploymentId ? 'Domaines enregistrés, redéploiement lancé' : 'Domaines enregistrés'); setDraft(''); queryClient.invalidateQueries({ queryKey: ['env', envId] }); },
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
                      onClick={() => { if (confirm(`Retirer ${d} ? Le site ne répondra plus à cette adresse.`)) save.mutate(domains.filter((x) => x !== d)); }}>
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
            <div className="min-w-0 flex-1 basis-56"><label className="label" htmlFor="new-domain">Ajouter un domaine</label>
              <input id="new-domain" className="input" placeholder="www.exemple.ci" value={draft} onChange={(e) => setDraft(e.target.value)} autoComplete="off" /></div>
            <button className="btn-primary" disabled={save.isPending || !draft.trim()}><Plus className="h-4 w-4" />Ajouter</button>
            <div className="w-full"><ErrorBox error={save.error} /></div>
          </form>
        )}
        <button className="text-sm text-brand-700 hover:underline" onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? 'Vérification…' : 'Revérifier le DNS'}</button>
        {can('settings') && <CloudflareCard envId={envId} />}
        <WebRulesSection envId={envId} />
      </div>
      <aside className="card h-fit p-4 text-sm">
        <h3 className="mb-2 font-semibold">Faire pointer un domaine</h3>
        {q.data.target ? (
          <>
            <p className="mb-3 text-stone-600">Chez le registraire du domaine, créez :</p>
            <table className="w-full text-xs"><thead><tr className="text-left text-stone-500"><th className="pb-1">Type</th><th className="pb-1">Nom</th><th className="pb-1">Valeur</th></tr></thead>
              <tbody className="font-mono">
                <tr><td className="py-1">A</td><td>@</td><td className="break-all">{q.data.target}</td></tr>
                <tr><td className="py-1">A</td><td>www</td><td className="break-all">{q.data.target}</td></tr>
              </tbody></table>
            <p className="mt-3 text-xs text-stone-500">Le certificat HTTPS est obtenu automatiquement dès que le DNS est correct. La propagation peut prendre de quelques minutes à quelques heures.</p>
          </>
        ) : <p className="text-stone-600">L'adresse IP du serveur n'est pas encore configurée (variable <code>DNS_TARGET</code>). Contactez l'équipe d'hébergement.</p>}
        <p className="mt-3 text-xs text-stone-500">Un domaine ne peut être rattaché qu'à un seul site.</p>
      </aside>
    </div>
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
    onSuccess: (r: any) => { if (r.deploymentId) { toast('Redéploiement lancé'); setPendingRedeploy(false); } else { toast('Variable enregistrée'); setPendingRedeploy(true); } setK(''); setV(''); setEditing(null); inv(); },
  });
  const [sleep, setSleep] = useState<string>(env.sleep_after_min ? String(env.sleep_after_min) : '');
  const sleepM = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/sleep`, { minutes: sleep ? Number(sleep) : null }),
    onSuccess: () => { toast(sleep ? `Mise en veille après ${sleep} min sans visite` : 'Mise en veille désactivée'); inv(); },
  });
  if (!can('settings')) return <div className="card p-6 text-sm text-stone-600">Vous n'avez pas le droit de modifier la configuration de cet environnement.</div>;
  if (!q.data) return <Loading error={q.error} />;
  const user = q.data.filter((x: any) => !x.system);
  const sys = q.data.filter((x: any) => x.system);
  return (
    <div className="space-y-6">
      <section className="card p-4">
        <h3 className="text-sm font-semibold">Mise en veille automatique</h3>
        <p className="mb-3 text-sm text-stone-600">Le site s'arrête après une période sans visite et redémarre à la visite suivante (quelques secondes d'attente). Idéal pour les préproductions.</p>
        {env.allow_sleep === false ? <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm text-stone-600">Non incluse dans le forfait de ce client : le site reste toujours en ligne.</p> : (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); sleepM.mutate(); }}>
          <div><label className="label" htmlFor="sleep">Après</label>
            <select id="sleep" className="input w-48" value={sleep} onChange={(e) => setSleep(e.target.value)}>
              <option value="">Jamais (toujours en ligne)</option>
              {[15, 30, 60, 120, 360, 1440].map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : `${m / 60} heure${m > 60 ? 's' : ''}`}</option>)}
            </select></div>
          <button className="btn-ghost" disabled={sleepM.isPending || sleep === (env.sleep_after_min ? String(env.sleep_after_min) : '')}>Enregistrer</button>
          <div className="w-full"><ErrorBox error={sleepM.error} /></div>
        </form>)}
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Variables d'environnement</h3>
          {pendingRedeploy && <button className="btn-primary" onClick={() => save.mutate({ redeploy: true })}>Redéployer pour appliquer</button>}
        </div>
        <p className="mb-3 text-sm text-stone-600">Lues par l'application au démarrage (clés d'API, réglages). Les valeurs ne sont jamais réaffichées : pour en changer une, saisissez la nouvelle.</p>
        <div className="card divide-y divide-stone-100">
          {user.length === 0 && <div className="p-4 text-sm text-stone-500">Aucune variable personnalisée.</div>}
          {user.map((x: any) => (
            <div key={x.key} className="flex flex-wrap items-center gap-3 p-3">
              <code className="min-w-0 flex-1 break-all font-mono text-sm">{x.key}</code>
              {editing === x.key ? (
                <form className="flex flex-1 basis-64 gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate({ set: { [x.key]: v } }); }}>
                  <input className="input font-mono" autoFocus placeholder="Nouvelle valeur" value={v} onChange={(e) => setV(e.target.value)} aria-label={`Nouvelle valeur de ${x.key}`} />
                  <button className="btn-primary" disabled={save.isPending}>OK</button><button type="button" className="btn-ghost" onClick={() => setEditing(null)}>Annuler</button>
                </form>
              ) : (
                <>
                  <span className="font-mono text-xs text-stone-400">{'•'.repeat(Math.min(12, Math.max(4, x.length)))}</span>
                  <button className="text-xs text-brand-700 hover:underline" onClick={() => { setEditing(x.key); setV(''); }}>Modifier</button>
                  <button className="text-xs text-red-700 hover:underline" onClick={() => { if (confirm(`Supprimer ${x.key} ?`)) save.mutate({ remove: [x.key] }); }}>Supprimer</button>
                </>
              )}
            </div>
          ))}
          <form className="flex flex-wrap items-end gap-2 bg-stone-50/60 p-3" onSubmit={(e) => { e.preventDefault(); save.mutate({ set: { [k.trim()]: v } }); }}>
            <div className="basis-48"><label className="label" htmlFor="var-key">Nom</label><input id="var-key" className="input font-mono uppercase" placeholder="API_KEY" value={k} onChange={(e) => setK(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} /></div>
            <div className="min-w-0 flex-1 basis-56"><label className="label" htmlFor="var-val">Valeur</label><input id="var-val" className="input font-mono" value={editing ? '' : v} disabled={!!editing} onChange={(e) => setV(e.target.value)} /></div>
            <button className="btn-ghost" disabled={save.isPending || !k.trim() || !!editing}><Plus className="h-4 w-4" />Ajouter</button>
          </form>
        </div>
        <ErrorBox error={save.error} />
        {sys.length > 0 && (
          <div className="mt-3 text-xs text-stone-500">Gérées par la plateforme (non modifiables) :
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
    onSuccess: (r: any) => { toast(r.live ? 'Règles appliquées, sans redémarrage du site' : r.deploymentId ? 'Règles enregistrées, redéploiement lancé' : 'Règles enregistrées'); queryClient.invalidateQueries({ queryKey: ['env', envId] }); },
  });
  if (!f) return <Loading error={q.error} />;
  const ro = !can('settings');
  const setR = (i: number, patch: Partial<Redirect>) => setF({ ...f, redirects: f.redirects.map((r: Redirect, j: number) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <section className="card space-y-3 p-4">
        <h3 className="text-sm font-semibold">HTTPS et redirections</h3>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={ro} checked={f.force_https} onChange={(e) => setF({ ...f, force_https: e.target.checked })} />Forcer HTTPS (http:// redirigé vers https://)</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={ro} checked={f.hsts} onChange={(e) => setF({ ...f, hsts: e.target.checked })} />HSTS : les navigateurs n'utiliseront plus que HTTPS pendant un an <span className="text-xs text-stone-500">(à n'activer qu'une fois HTTPS fiable)</span></label>
        <div><label className="label" htmlFor="canonical">Adresse principale</label>
          <select id="canonical" className="input max-w-md" disabled={ro} value={f.canonical} onChange={(e) => setF({ ...f, canonical: e.target.value })}>
            <option value="none">Aucune redirection entre www et sans www</option>
            <option value="apex">Sans www (www.exemple.ci → exemple.ci)</option>
            <option value="www">Avec www (exemple.ci → www.exemple.ci)</option>
          </select></div>
        <div><label className="label" htmlFor="noindex">Moteurs de recherche</label>
          <select id="noindex" className="input max-w-md" disabled={ro} value={f.noindex ?? 'auto'} onChange={(e) => setF({ ...f, noindex: e.target.value })}>
            <option value="auto">{q.data.env_name === 'production' ? 'Automatique : indexation autorisée en production' : `Automatique : non indexé (environnement « ${q.data.env_name} »)`}</option>
            <option value="on">Ne jamais indexer (en-tête X-Robots-Tag: noindex)</option>
            <option value="off">Toujours autoriser l'indexation</option>
          </select>
          {q.data.env_name !== 'production' && f.noindex === 'off' && <p className="mt-1 text-xs text-amber-700">Une copie indexée de votre site peut concurrencer la production dans les résultats de recherche.</p>}
        </div>
        <div><label className="label" htmlFor="waf">Pare-feu applicatif (WAF)</label>
          <select id="waf" className="input max-w-md" disabled={ro} value={f.waf ?? 'auto'} onChange={(e) => setF({ ...f, waf: e.target.value })}>
            <option value="auto">{q.data.waf?.wordpress ? 'Automatique : actif (WordPress détecté)' : 'Automatique : inactif (actif d\'office pour WordPress)'}</option>
            <option value="on">Toujours actif</option>
            <option value="off">Désactivé</option>
          </select>
          <p className="mt-1 text-xs text-stone-500">{q.data.waf?.available
            ? 'Bloque dans le proxy les attaques connues (failles publiées, injections) avant qu\'elles atteignent le site, sans processus en plus. Si le pare-feu ne répond pas, le site reste accessible.'
            : 'Pas encore installé sur ce serveur (commande « gsm waf-setup » de l\'hébergeur) : le réglage sera appliqué dès son installation.'}</p>
        </div>
        <div>
          <div className="label">Redirections de pages</div>
          {f.redirects.length === 0 && <p className="text-xs text-stone-500">Aucune. Utile après une refonte pour conserver le référencement des anciennes adresses.</p>}
          <div className="space-y-2">
            {f.redirects.map((r: Redirect, i: number) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <input aria-label="Ancienne adresse" className="input basis-48 flex-1 font-mono text-xs" placeholder="/ancienne-page" disabled={ro} value={r.from} onChange={(e) => setR(i, { from: e.target.value })} />
                <span className="text-stone-400">→</span>
                <input aria-label="Nouvelle adresse" className="input basis-56 flex-1 font-mono text-xs" placeholder="/nouvelle-page ou https://…" disabled={ro} value={r.to} onChange={(e) => setR(i, { to: e.target.value })} />
                <select aria-label="Type de redirection" className="input w-36" disabled={ro} value={r.code} onChange={(e) => setR(i, { code: Number(e.target.value) as 301 | 302 })}>
                  <option value={301}>301 définitive</option><option value={302}>302 temporaire</option>
                </select>
                {!ro && <button type="button" className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label="Retirer la redirection" onClick={() => setF({ ...f, redirects: f.redirects.filter((_: unknown, j: number) => j !== i) })}><Trash2 className="h-4 w-4" /></button>}
              </div>
            ))}
          </div>
          {!ro && <button type="button" className="btn-ghost mt-2" onClick={() => setF({ ...f, redirects: [...f.redirects, { from: '', to: '', code: 301 }] })}><Plus className="h-4 w-4" />Ajouter une redirection</button>}
        </div>
      </section>
      <section className="card space-y-3 p-4">
        <h3 className="text-sm font-semibold">Protection de l'accès</h3>
        <div><label className="label" htmlFor="ip-allow">N'autoriser que ces adresses IP <span className="font-normal text-stone-500">(vide = tout le monde ; une par ligne, plages CIDR acceptées)</span></label>
          <textarea id="ip-allow" rows={2} className="input font-mono text-xs" placeholder="203.0.113.10&#10;198.51.100.0/24" disabled={ro} value={ips} onChange={(e) => setIps(e.target.value)} /></div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={ro} checked={f.basic_auth.enabled} onChange={(e) => { setF({ ...f, basic_auth: { ...f.basic_auth, enabled: e.target.checked } }); if (e.target.checked && !users.length) setUsers([{ user: '', password: '', existing: false }]); }} />Protéger le site par un mot de passe (pratique pour une préproduction)</label>
        {f.basic_auth.enabled && (
          <div className="space-y-2">
            {users.map((u, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <input aria-label="Identifiant" className="input basis-40 flex-1" placeholder="identifiant" disabled={ro || u.existing} value={u.user} onChange={(e) => setUsers(users.map((x, j) => (j === i ? { ...x, user: e.target.value } : x)))} />
                <input aria-label="Mot de passe" className="input basis-48 flex-1" type="password" autoComplete="new-password" placeholder={u.existing ? 'inchangé' : 'mot de passe (8 car. min.)'} disabled={ro} value={u.password} onChange={(e) => setUsers(users.map((x, j) => (j === i ? { ...x, password: e.target.value } : x)))} />
                {!ro && <button type="button" className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label="Retirer l'utilisateur" onClick={() => setUsers(users.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>}
              </div>
            ))}
            {!ro && <button type="button" className="btn-ghost" onClick={() => setUsers([...users, { user: '', password: '', existing: false }])}><Plus className="h-4 w-4" />Ajouter un utilisateur</button>}
          </div>
        )}
      </section>
      <ErrorBox error={save.error} />
      {!ro && <div className="flex justify-end"><button className="btn-primary" disabled={save.isPending}>{save.isPending ? 'Enregistrement…' : 'Enregistrer et appliquer'}</button></div>}
    </form>
  );
}
