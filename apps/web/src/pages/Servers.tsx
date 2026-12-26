import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

export const STATUS: Record<string, string> = { active: 'Actif', draining: t('Withdrawn (no more new sites)'), disabled: t('Off') };

export function Bar({ label, used, max, unit }: { label: string; used: number; max: number | null; unit: string }) {
  const pct = max ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <div className="text-xs"><div className="flex justify-between text-stone-600"><span>{label}</span><span className="tabular-nums">{used}{unit} / {max ? `${max}${unit}` : t('no limit')}</span></div>
      {max != null && <div className="mt-1 h-1.5 rounded-full bg-stone-100" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={max}><div className={`h-1.5 rounded-full ${pct >= 90 ? 'bg-amber-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} /></div>}</div>
  );
}

export function ServersPage() {
  const me = useMe();
  const admin = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['servers'], queryFn: () => get('/servers'), refetchInterval: (query) => ((query.state.data as any[] | undefined)?.some((s) => s.install_status === 'running') ? 5_000 : 30_000) });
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
      <PageHeader title={t('Servers')} subtitle={t('The main server (the panel one) and the secondary servers. Click a server to see its state. New sites go to the active server with the most free memory; all the environments of a site stay on the same server.')}
        actions={admin && <button className="btn-primary" onClick={() => setOpen(true)}>{t('Add a server')}</button>} />
      {join && <JoinCommand join={join} />}
      <ul className="grid gap-3 md:grid-cols-2">{q.data.map((s: any) => (
        <li key={s.id} className="card space-y-3 p-4">
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-medium"><Link to={`/servers/${s.id}`} className="hover:underline">{s.name}</Link>{s.is_local && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-[11px] text-stone-600">principal</span>}</div>
              <div className="text-xs text-stone-500">{STATUS[s.status]}{s.orchestrator_ref ? ` · Coolify ${s.orchestrator_ref}` : ''}</div>
              {(s.region || s.zone || s.provider) && <div className="text-xs text-stone-500">{[s.region, s.zone, s.provider].filter(Boolean).join(' · ')}</div>}
            </div>
            <span className={`rounded-full px-2 py-0.5 text-xs ${s.agent_ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>{s.is_local ? 'agent local' : s.agent_ok ? t('connected') : t('disconnected')}</span>
          </div>
          <Bar label="Environnements" used={s.sites} max={s.capacity_sites} unit="" />
          <Bar label={t('Memory reserved by plans')} used={s.memory_mb} max={s.capacity_memory_mb} unit=" Mo" />
          {!s.is_local && s.install_status && <InstallState s={s} />}
          {!s.is_local && <div className="text-xs text-stone-500">Agent {s.agent_version ?? '—'} · dernier contact {fmtDate(s.agent_seen_at)}{s.agent_ip ? ` depuis ${s.agent_ip}` : ''}</div>}
          <div className="flex flex-wrap items-center gap-1">
            <Link to={`/servers/${s.id}`} className="btn-ghost">Voir l'état</Link>
            {admin && <ServerAdmin s={s} onJoin={setJoin} />}
          </div>
        </li>
      ))}</ul>
      <Modal open={open} onClose={() => setOpen(false)} title={t('Add a server')}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <div><label className="label" htmlFor="srv-name">{t('Name')}</label><input id="srv-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></div>
          {/* Only the Coolify connector lists engine-side servers; the native engine runs on each server's own agent. */}
          {(engine.data ?? []).length > 0 && (
            <div><label className="label" htmlFor="srv-ref">Serveur Coolify correspondant (connecteur Coolify)</label>
              <select id="srv-ref" className="input" value={f.orchestrator_ref} onChange={(e) => setF({ ...f, orchestrator_ref: e.target.value })}>
                <option value="">{t('None (the engine chooses)')}</option>
                {(engine.data ?? []).filter((x: any) => !x.linked).map((x: any) => <option key={x.ref} value={x.ref}>{x.name}{x.ip ? ` (${x.ip})` : ''}</option>)}
              </select></div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label" htmlFor="srv-sites">{t('Environments at most')}</label><input id="srv-sites" type="number" min={1} className="input" value={f.capacity_sites} onChange={(e) => setF({ ...f, capacity_sites: e.target.value })} /></div>
            <div><label className="label" htmlFor="srv-mem">{t('Reservable memory (MB)')}</label><input id="srv-mem" type="number" min={256} className="input" value={f.capacity_memory_mb} onChange={(e) => setF({ ...f, capacity_memory_mb: e.target.value })} /></div>
          </div>
          <ErrorBox error={create.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button><button className="btn-primary" disabled={create.isPending}>{t('Create')}</button></div>
        </form>
      </Modal>
    </>
  );
}

/** Join command for a secondary server, shown once after creation or a new token. */
export function JoinCommand({ join }: { join: { name: string; command: string } }) {
  return (
    <div className="card mb-4 space-y-2 p-4 text-sm">
      <div>{t('To link')}{' '}<b>{join.name}</b> : {t('use “Install over SSH” on its card, or run the command below as root on that server. The server only needs outbound HTTPS to this panel.')}</div>
      <SecretOnce label={t('Command (holds the server token)')} value={join.command} />
    </div>
  );
}

const INSTALL: Record<string, [string, string]> = {
  running: [t('Installing over SSH…'), 'bg-amber-50 text-amber-800'],
  succeeded: [t('Installed over SSH'), 'bg-emerald-50 text-emerald-800'],
  failed: [t('SSH installation failed'), 'bg-red-50 text-red-800'],
};

/** Outcome of the last installation over SSH, with its output on demand. */
export function InstallState({ s }: { s: any }) {
  const [label, cls] = INSTALL[s.install_status] ?? [s.install_status, 'bg-stone-100 text-stone-700'];
  return (
    <details className="text-xs">
      <summary className="cursor-pointer"><span className={`rounded-full px-2 py-0.5 ${cls}`}>{label}</span> <span className="text-stone-500">{fmtDate(s.install_at)}{s.install_host_key ? ` · ${t('server key')} ${s.install_host_key}` : ''}</span></summary>
      {s.install_log && <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-stone-900 p-2 font-mono text-[11px] text-stone-100">{s.install_log}</pre>}
    </details>
  );
}

/** Installs a secondary server from the panel: address and SSH key, used once and never kept. */
export function SshInstall({ s, onDone }: { s: any; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ host: s.agent_ip ?? '', port: '22', username: 'root', private_key: '', passphrase: '', host_key_sha256: '', install_docker: true });
  const go = useMutation({
    mutationFn: () => post(`/servers/${s.id}/install`, { host: f.host.trim(), port: Number(f.port) || 22, username: f.username.trim(), private_key: f.private_key,
      ...(f.passphrase ? { passphrase: f.passphrase } : {}), ...(f.host_key_sha256.trim() ? { host_key_sha256: f.host_key_sha256.trim() } : {}), install_docker: f.install_docker }),
    onSuccess: () => { toast(t('Installation started: follow it on the server card')); setF({ ...f, private_key: '', passphrase: '' }); queryClient.invalidateQueries({ queryKey: ['servers'] }); onDone(); },
  });
  return (
    <form className="space-y-3" autoComplete="off" onSubmit={(e) => { e.preventDefault(); go.mutate(); }}>
      <p className="text-sm text-stone-600">{t('The panel connects once to install Docker and the agent, then forgets the key. The agent then keeps the link by itself over outbound HTTPS; nothing stays open on the server.')}</p>
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2"><label className="label" htmlFor="ssh-host">{t('IP address or name')}</label><input id="ssh-host" className="input" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} required /></div>
        <div><label className="label" htmlFor="ssh-port">Port</label><input id="ssh-port" type="number" min={1} max={65535} className="input" value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></div>
      </div>
      <div><label className="label" htmlFor="ssh-user">{t('User (root, or a user with sudo without password)')}</label><input id="ssh-user" className="input" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} required /></div>
      <div><label className="label" htmlFor="ssh-key">{t('Private SSH key')}</label><textarea id="ssh-key" className="input font-mono text-xs" rows={6} spellCheck={false} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" value={f.private_key} onChange={(e) => setF({ ...f, private_key: e.target.value })} required /></div>
      <div><label className="label" htmlFor="ssh-pass">{t('Key passphrase (if any)')}</label><input id="ssh-pass" type="password" className="input" value={f.passphrase} onChange={(e) => setF({ ...f, passphrase: e.target.value })} /></div>
      <div><label className="label" htmlFor="ssh-fp">{t('Expected server key (optional, SHA256:…)')}</label><input id="ssh-fp" className="input font-mono text-xs" value={f.host_key_sha256} onChange={(e) => setF({ ...f, host_key_sha256: e.target.value })} /></div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.install_docker} onChange={(e) => setF({ ...f, install_docker: e.target.checked })} />{t('Install Docker if missing')}</label>
      <ErrorBox error={go.error} />
      <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onDone}>{t('Cancel')}</button><button className="btn-primary" disabled={go.isPending}>{t('Install')}</button></div>
    </form>
  );
}

/** Superadmin actions on one server: state, capacity, token, removal. */
export function ServerAdmin({ s, onJoin }: { s: any; onJoin: (j: any) => void }) {
  const toast = useToast();
  const navigate = useNavigate();
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['servers'] }); queryClient.invalidateQueries({ queryKey: ['servers-engine'] }); };
  const patch = useMutation({ mutationFn: ({ id, ...b }: any) => api('PATCH', `/servers/${id}`, b), onSuccess: () => { toast(t('Server updated')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const rotate = useMutation({ mutationFn: (x: any) => post(`/servers/${x.id}/token`).then((r: any) => ({ name: x.name, ...r })), onSuccess: (r) => { onJoin(r); toast(t('New token: the old one no longer works')); } });
  const remove = useMutation({ mutationFn: (id: number) => api('DELETE', `/servers/${id}`), onSuccess: () => { toast(t('Server removed')); refresh(); navigate('/servers'); }, onError: (e: any) => toast(e.message, 'error') });
  const [ssh, setSsh] = useState(false);
  const [where, setWhere] = useState(false);
  return (
    <>
      <Modal open={where} onClose={() => setWhere(false)} title={t('Location of {name}', { name: s.name })}>
        <LocationForm s={s} pending={patch.isPending} onSave={(b) => patch.mutate({ id: s.id, ...b }, { onSuccess: () => setWhere(false) })} onCancel={() => setWhere(false)} />
      </Modal>
      {!s.is_local && <Modal open={ssh} onClose={() => setSsh(false)} title={t('Install {name} over SSH', { name: s.name })}><SshInstall s={s} onDone={() => setSsh(false)} /></Modal>}
      {!s.is_local && <button className="btn-ghost" disabled={s.install_status === 'running'} onClick={() => setSsh(true)}>{t('Install over SSH')}</button>}
      <select aria-label={t('State of {name}', { name: s.name })} className="w-auto rounded-md border border-stone-200 bg-surface px-1.5 py-0.5 text-sm" value={s.status} onChange={(e) => patch.mutate({ id: s.id, status: e.target.value })}>
        {Object.entries(STATUS).filter(([k]) => !(s.is_local && k === 'disabled')).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      <button className="btn-ghost" onClick={() => { const v = prompt(t('Maximum reserved memory (MB, empty = no limit):'), s.capacity_memory_mb ?? ''); if (v !== null) patch.mutate({ id: s.id, capacity_memory_mb: v ? Number(v) : null }); }}>{t('Capacity')}</button>
      <button className="btn-ghost" onClick={() => setWhere(true)}>{t('Location')}</button>
      {!s.is_local && <button className="btn-ghost" onClick={() => { if (confirm(t('Generate a new token? The agent will have to be restarted with the new one.'))) rotate.mutate(s); }}>Nouveau jeton</button>}
      {!s.is_local && <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Retirer ${s.name} ?`)) remove.mutate(s.id); }}>{t('Remove')}</button>}
    </>
  );
}

/** Where a server is: optional, used later to spread a site over regions (high availability). */
function LocationForm({ s, pending, onSave, onCancel }: { s: any; pending: boolean; onSave: (b: { region: string | null; zone: string | null; provider: string | null }) => void; onCancel: () => void }) {
  const [f, setF] = useState({ region: s.region ?? '', zone: s.zone ?? '', provider: s.provider ?? '' });
  const val = (v: string) => v.trim() || null;
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); onSave({ region: val(f.region), zone: val(f.zone), provider: val(f.provider) }); }}>
      <p className="text-sm text-stone-600">{t('Optional. Tells where the server is, to spread a site over several regions later.')}</p>
      <div><label className="label" htmlFor="srv-region">{t('Region')}</label><input id="srv-region" className="input" placeholder="eu-central" maxLength={60} value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} /></div>
      <div className="grid grid-cols-2 gap-3">
        <div><label className="label" htmlFor="srv-zone">{t('Zone')}</label><input id="srv-zone" className="input" placeholder="fsn1-dc14" maxLength={60} value={f.zone} onChange={(e) => setF({ ...f, zone: e.target.value })} /></div>
        <div><label className="label" htmlFor="srv-provider">{t('Provider')}</label><input id="srv-provider" className="input" placeholder="hetzner" maxLength={60} value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })} /></div>
      </div>
      <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onCancel}>{t('Cancel')}</button><button className="btn-primary" disabled={pending}>{t('Save')}</button></div>
    </form>
  );
}
