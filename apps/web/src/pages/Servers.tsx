import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, useToast } from '../components/ui';
import { useMe } from '../me';

export const STATUS: Record<string, string> = { active: 'Actif', draining: 'En retrait (plus de nouveaux sites)', disabled: 'Désactivé' };

export function Bar({ label, used, max, unit }: { label: string; used: number; max: number | null; unit: string }) {
  const pct = max ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <div className="text-xs"><div className="flex justify-between text-stone-600"><span>{label}</span><span className="tabular-nums">{used}{unit} / {max ? `${max}${unit}` : 'sans limite'}</span></div>
      {max != null && <div className="mt-1 h-1.5 rounded-full bg-stone-100" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={max}><div className={`h-1.5 rounded-full ${pct >= 90 ? 'bg-amber-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} /></div>}</div>
  );
}

export function ServersPage() {
  const me = useMe();
  const admin = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['servers'], queryFn: () => get('/servers'), refetchInterval: 30_000 });
  const engine = useQuery({ queryKey: ['servers-engine'], queryFn: () => get('/servers/engine'), enabled: admin });
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ name: '', orchestrator_ref: '', capacity_sites: '', capacity_memory_mb: '' });
  const [join, setJoin] = useState<any>(null);
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['servers'] }); queryClient.invalidateQueries({ queryKey: ['servers-engine'] }); };
  const num = (v: string) => (v ? Number(v) : null);
  const create = useMutation({
    mutationFn: () => post('/servers', { name: f.name, orchestrator_ref: f.orchestrator_ref || null, capacity_sites: num(f.capacity_sites), capacity_memory_mb: num(f.capacity_memory_mb) }),
    onSuccess: (r: any) => { setJoin({ name: r.server.name, ...r.join }); setOpen(false); setF({ name: '', orchestrator_ref: '', capacity_sites: '', capacity_memory_mb: '' }); refresh(); },
  });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title="Serveurs" subtitle="Le serveur principal (celui du panneau) et les serveurs secondaires. Cliquez sur un serveur pour voir son état. Les nouveaux sites vont sur le serveur actif qui a le plus de mémoire libre ; tous les environnements d'un site restent sur le même serveur."
        actions={admin && <button className="btn-primary" onClick={() => setOpen(true)}>Ajouter un serveur</button>} />
      {join && <JoinCommand join={join} />}
      <ul className="grid gap-3 md:grid-cols-2">{q.data.map((s: any) => (
        <li key={s.id} className="card space-y-3 p-4">
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-medium"><Link to={`/servers/${s.id}`} className="hover:underline">{s.name}</Link>{s.is_local && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] text-stone-600">principal</span>}</div>
              <div className="text-xs text-stone-500">{STATUS[s.status]}{s.orchestrator_ref ? ` · Coolify ${s.orchestrator_ref}` : ''}</div>
            </div>
            <span className={`rounded-full px-2 py-0.5 text-xs ${s.agent_ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>{s.is_local ? 'agent local' : s.agent_ok ? 'connecté' : 'déconnecté'}</span>
          </div>
          <Bar label="Environnements" used={s.sites} max={s.capacity_sites} unit="" />
          <Bar label="Mémoire réservée par les forfaits" used={s.memory_mb} max={s.capacity_memory_mb} unit=" Mo" />
          {!s.is_local && <div className="text-xs text-stone-500">Agent {s.agent_version ?? '—'} · dernier contact {fmtDate(s.agent_seen_at)}{s.agent_ip ? ` depuis ${s.agent_ip}` : ''}</div>}
          <div className="flex flex-wrap items-center gap-1">
            <Link to={`/servers/${s.id}`} className="btn-ghost">Voir l'état</Link>
            {admin && <ServerAdmin s={s} onJoin={setJoin} />}
          </div>
        </li>
      ))}</ul>
      <Modal open={open} onClose={() => setOpen(false)} title="Ajouter un serveur">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <div><label className="label" htmlFor="srv-name">Nom</label><input id="srv-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></div>
          {/* Only the Coolify connector lists engine-side servers; the native engine runs on each server's own agent. */}
          {(engine.data ?? []).length > 0 && (
            <div><label className="label" htmlFor="srv-ref">Serveur Coolify correspondant (connecteur Coolify)</label>
              <select id="srv-ref" className="input" value={f.orchestrator_ref} onChange={(e) => setF({ ...f, orchestrator_ref: e.target.value })}>
                <option value="">Aucun (le moteur choisit)</option>
                {(engine.data ?? []).filter((x: any) => !x.linked).map((x: any) => <option key={x.ref} value={x.ref}>{x.name}{x.ip ? ` (${x.ip})` : ''}</option>)}
              </select></div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label" htmlFor="srv-sites">Environnements au plus</label><input id="srv-sites" type="number" min={1} className="input" value={f.capacity_sites} onChange={(e) => setF({ ...f, capacity_sites: e.target.value })} /></div>
            <div><label className="label" htmlFor="srv-mem">Mémoire réservable (Mo)</label><input id="srv-mem" type="number" min={256} className="input" value={f.capacity_memory_mb} onChange={(e) => setF({ ...f, capacity_memory_mb: e.target.value })} /></div>
          </div>
          <ErrorBox error={create.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Annuler</button><button className="btn-primary" disabled={create.isPending}>Créer</button></div>
        </form>
      </Modal>
    </>
  );
}

/** Join command for a secondary server, shown once after creation or a new token. */
export function JoinCommand({ join }: { join: { name: string; command: string } }) {
  return (
    <div className="card mb-4 space-y-2 p-4 text-sm">
      <div>Pour relier <b>{join.name}</b> : sur ce serveur, en root, depuis une copie du dépôt gsm-server, lancez la commande ci-dessous. Le serveur n'a besoin que d'un accès sortant HTTPS vers ce panneau.</div>
      <SecretOnce label="Commande (contient le jeton du serveur)" value={join.command} />
    </div>
  );
}

/** Superadmin actions on one server: state, capacity, token, removal. */
export function ServerAdmin({ s, onJoin }: { s: any; onJoin: (j: any) => void }) {
  const toast = useToast();
  const navigate = useNavigate();
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['servers'] }); queryClient.invalidateQueries({ queryKey: ['servers-engine'] }); };
  const patch = useMutation({ mutationFn: ({ id, ...b }: any) => api('PATCH', `/servers/${id}`, b), onSuccess: () => { toast('Serveur mis à jour'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const rotate = useMutation({ mutationFn: (x: any) => post(`/servers/${x.id}/token`).then((r: any) => ({ name: x.name, ...r })), onSuccess: (r) => { onJoin(r); toast('Nouveau jeton : l\'ancien ne fonctionne plus'); } });
  const remove = useMutation({ mutationFn: (id: number) => api('DELETE', `/servers/${id}`), onSuccess: () => { toast('Serveur retiré'); refresh(); navigate('/servers'); }, onError: (e: any) => toast(e.message, 'error') });
  return (
    <>
      <select aria-label={`État de ${s.name}`} className="w-auto rounded-md border border-stone-200 bg-surface px-1.5 py-0.5 text-sm" value={s.status} onChange={(e) => patch.mutate({ id: s.id, status: e.target.value })}>
        {Object.entries(STATUS).filter(([k]) => !(s.is_local && k === 'disabled')).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      <button className="btn-ghost" onClick={() => { const v = prompt('Mémoire maximale réservée (Mo, vide = sans limite) :', s.capacity_memory_mb ?? ''); if (v !== null) patch.mutate({ id: s.id, capacity_memory_mb: v ? Number(v) : null }); }}>Capacité</button>
      {!s.is_local && <button className="btn-ghost" onClick={() => { if (confirm('Générer un nouveau jeton ? L\'agent devra être relancé avec le nouveau.')) rotate.mutate(s); }}>Nouveau jeton</button>}
      {!s.is_local && <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Retirer ${s.name} ?`)) remove.mutate(s.id); }}>Retirer</button>}
    </>
  );
}
