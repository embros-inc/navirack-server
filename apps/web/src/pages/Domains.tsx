import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleDashed, ExternalLink, Lock, Plus, Trash2 } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, Loading, useToast } from '../components/ui';

const DNS: Record<string, [string, string, typeof CheckCircle2]> = {
  ok: ['DNS correct', 'text-emerald-700', CheckCircle2],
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
    onSuccess: (r: any) => { toast(r.deploymentId ? 'Domaines enregistrés, redéploiement lancé' : 'Domaines enregistrés'); setDraft(''); queryClient.invalidateQueries({ queryKey: ['env', envId] }); },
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
                      {c?.status === 'ok' && <Lock className="h-3.5 w-3.5 text-emerald-600" aria-label="HTTPS" />}{d}<ExternalLink className="h-3 w-3 text-stone-400" />
                    </a>
                    <div className={`mt-0.5 flex items-center gap-1 text-xs ${tone}`}><Icon className="h-3.5 w-3.5" />{label}{c?.status === 'mismatch' && c.found.length > 0 && <span className="text-stone-500"> ({c.found.join(', ')})</span>}</div>
                  </div>
                  {can('settings') && domains.length > 1 && (
                    <button className="rounded-md p-1.5 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={`Retirer ${d}`} disabled={save.isPending}
                      onClick={() => { if (confirm(`Retirer ${d} ? Le site ne répondra plus à cette adresse après le redéploiement.`)) save.mutate(domains.filter((x) => x !== d)); }}>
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
