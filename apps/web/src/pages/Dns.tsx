import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, Loading, Modal, PageHeader, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';

const SETTING_LABEL: Record<string, [string, Record<string, string>]> = {
  ssl: ['Chiffrement jusqu\'au serveur', { full: 'Complet', strict: 'Complet (certificat vérifié)', flexible: 'Flexible', off: 'Désactivé' }],
  always_use_https: ['Toujours HTTPS', { on: 'Oui', off: 'Non' }],
  min_tls_version: ['Version TLS minimale', { '1.0': '1.0', '1.1': '1.1', '1.2': '1.2', '1.3': '1.3' }],
  security_level: ['Niveau de sécurité', { off: 'Désactivé', essentially_off: 'Quasi désactivé', low: 'Bas', medium: 'Moyen', high: 'Élevé', under_attack: 'Mode « sous attaque »' }],
  browser_check: ['Contrôle d\'intégrité du navigateur', { on: 'Oui', off: 'Non' }],
  automatic_https_rewrites: ['Réécriture automatique en HTTPS', { on: 'Oui', off: 'Non' }],
};

export function DnsPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['dns'], queryFn: () => get('/dns') });
  const [acc, setAcc] = useState({ label: '', token: '' });
  const [pick, setPick] = useState<number | null>(null);
  const [localName, setLocalName] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['dns'] });
  const connect = useMutation({ mutationFn: () => post('/dns/accounts', acc), onSuccess: (r: any) => { toast('Compte Cloudflare connecté'); setAcc({ label: '', token: '' }); setPick(r.id); refresh(); } });
  const removeAcc = useMutation({ mutationFn: (id: number) => api('DELETE', `/dns/accounts/${id}`), onSuccess: () => { toast('Compte retiré'); refresh(); } });
  const zones = useQuery({ queryKey: ['dns-account-zones', pick], queryFn: () => get(`/dns/accounts/${pick}/zones`), enabled: pick != null });
  const link = useMutation({ mutationFn: (ref: string) => post('/dns/zones', { provider: 'cloudflare', account_id: pick, ref }), onSuccess: () => { toast('Zone ajoutée'); refresh(); queryClient.invalidateQueries({ queryKey: ['dns-account-zones', pick] }); }, onError: (e: any) => toast(e.message, 'error') });
  const createLocal = useMutation({ mutationFn: () => post('/dns/zones', { provider: 'local', name: localName }), onSuccess: () => { toast('Zone créée sur le DNS du serveur'); setLocalName(''); refresh(); } });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  return (
    <>
      <PageHeader title="DNS" subtitle="Vos domaines chez Cloudflare (avec leurs options de sécurité) ou sur le DNS de ce serveur." />
      <h2 className="mb-2 text-sm font-semibold">Zones gérées</h2>
      {d.zones.length === 0 ? <Empty>Aucune zone pour l'instant : connectez Cloudflare ou créez une zone sur le DNS du serveur.</Empty> : (
        <div className="card mb-8 overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Domaine</th><th className="th">Hébergé chez</th>{isStaff(me) && <th className="th">Client</th>}</tr></thead>
          <tbody>{d.zones.map((z: any) => (
            <tr key={z.id} className="hover:bg-stone-50">
              <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/dns/${z.id}`}>{z.name}</Link></td>
              <td className="td">{z.provider === 'cloudflare' ? 'Cloudflare' : 'DNS du serveur'}</td>
              {isStaff(me) && <td className="td text-stone-600">{z.client_name ?? 'Plateforme'}</td>}
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="card space-y-3 p-4" aria-labelledby="cf-h">
          <h2 id="cf-h" className="text-sm font-semibold">Cloudflare</h2>
          <p className="text-sm text-stone-600">Chacun utilise son propre compte. Créez chez Cloudflare un <b>jeton d'API</b> limité aux zones voulues, avec les droits de modification DNS et des réglages de zone (pas votre clé globale). Il est vérifié, chiffré, et jamais réaffiché.</p>
          {d.accounts.map((a: any) => (
            <div key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 p-2 text-sm">
              <span className="font-medium">{a.label}</span>{isStaff(me) && <span className="text-xs text-stone-500">{a.client_name ?? 'Plateforme'}</span>}
              <span className="text-xs text-stone-500">{a.last_check_detail}</span>
              <span className="ml-auto flex gap-1"><button className="btn-ghost" onClick={() => setPick(a.id)}>Ajouter des zones</button>
                <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Déconnecter ${a.label} ? Ses zones quittent le panneau (rien n'est supprimé chez Cloudflare).`)) removeAcc.mutate(a.id); }}>Déconnecter</button></span>
            </div>
          ))}
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); connect.mutate(); }}>
            <div className="grid gap-2 sm:grid-cols-2">
              <div><label className="label" htmlFor="cf-label">Nom du compte</label><input id="cf-label" className="input" value={acc.label} onChange={(e) => setAcc({ ...acc, label: e.target.value })} required /></div>
              <div><label className="label" htmlFor="cf-token">Jeton d'API</label><input id="cf-token" type="password" autoComplete="off" className="input font-mono" value={acc.token} onChange={(e) => setAcc({ ...acc, token: e.target.value })} required /></div>
            </div>
            <ErrorBox error={connect.error} />
            <button className="btn-primary" disabled={connect.isPending}>{connect.isPending ? 'Vérification…' : 'Connecter'}</button>
          </form>
        </section>
        <section className="card space-y-3 p-4" aria-labelledby="loc-h">
          <h2 id="loc-h" className="text-sm font-semibold">DNS du serveur</h2>
          {!d.local.available ? <p className="text-sm text-stone-600">Non installé sur ce serveur. L'hébergeur peut l'ajouter (option <span className="font-mono">--with-dns</span> de l'installation).</p> : <>
            <p className="text-sm text-stone-600">Pour ceux qui ne veulent pas de Cloudflare. Créez la zone ici, puis, chez le registraire du domaine, remplacez les serveurs de noms par : <span className="font-mono">{d.local.nameServers.join(', ')}</span>.</p>
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); createLocal.mutate(); }}>
              <div className="flex-1"><label className="label" htmlFor="loc-name">Domaine</label><input id="loc-name" className="input" placeholder="mon-domaine.ci" value={localName} onChange={(e) => setLocalName(e.target.value)} required /></div>
              <button className="btn-primary" disabled={createLocal.isPending}>Créer la zone</button>
            </form>
            <ErrorBox error={createLocal.error} />
          </>}
        </section>
      </div>
      <Modal open={pick != null} onClose={() => setPick(null)} title="Zones du compte Cloudflare">
        {!zones.data ? <Loading error={zones.error} /> : zones.data.length === 0 ? <Empty>Aucune zone accessible avec ce jeton.</Empty> : (
          <ul className="divide-y divide-stone-100">{zones.data.map((z: any) => (
            <li key={z.ref} className="flex items-center gap-2 py-2 text-sm"><span className="flex-1 font-medium">{z.name}</span><span className="text-xs text-stone-500">{z.status}</span>
              {z.linked ? <span className="text-xs text-stone-500">déjà géré</span> : <button className="btn-ghost" onClick={() => link.mutate(z.ref)}>Ajouter</button>}</li>
          ))}</ul>
        )}
      </Modal>
    </>
  );
}

export function DnsZonePage() {
  const zid = Number(useParams().id);
  const toast = useToast();
  const q = useQuery({ queryKey: ['dns-zone', zid], queryFn: () => get(`/dns/zones/${zid}/records`) });
  const sites = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const isCf = q.data?.zone.provider === 'cloudflare';
  const sec = useQuery({ queryKey: ['dns-sec', zid], queryFn: () => get(`/dns/zones/${zid}/security`), enabled: isCf });
  const empty = { type: 'A', name: '', content: '', ttl: 3600, priority: 10, proxied: false };
  const [r, setR] = useState<any>(empty);
  const [editing, setEditing] = useState<string | null>(null);
  const [envId, setEnvId] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['dns-zone', zid] });
  const save = useMutation({
    mutationFn: () => { const body = { ...r, ttl: Number(r.ttl), priority: ['MX', 'SRV'].includes(r.type) ? Number(r.priority) : null, proxied: isCf && ['A', 'AAAA', 'CNAME'].includes(r.type) ? r.proxied : null };
      return editing ? api('PUT', `/dns/zones/${zid}/records/${encodeURIComponent(editing)}`, body) : post(`/dns/zones/${zid}/records`, body); },
    onSuccess: () => { toast(editing ? 'Enregistrement modifié' : 'Enregistrement ajouté'); setR(empty); setEditing(null); refresh(); },
  });
  const del = useMutation({ mutationFn: (rid: string) => api('DELETE', `/dns/zones/${zid}/records/${encodeURIComponent(rid)}`), onSuccess: () => { toast('Enregistrement supprimé'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const point = useMutation({ mutationFn: () => post(`/dns/zones/${zid}/point`, { environment_id: Number(envId), proxied: false }), onSuccess: (x: any) => { toast(`${x.names.join(', ')} → ${x.target}`); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const setSec = useMutation({ mutationFn: (b: { setting: string; value: string }) => api('PUT', `/dns/zones/${zid}/security`, b), onSuccess: () => { toast('Réglage appliqué'); queryClient.invalidateQueries({ queryKey: ['dns-sec', zid] }); }, onError: (e: any) => toast(e.message, 'error') });
  const purge = useMutation({ mutationFn: () => post(`/dns/zones/${zid}/purge`), onSuccess: () => toast('Cache vidé'), onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const envs = (sites.data ?? []).flatMap((s: any) => (s.environments ?? []).map((e: any) => ({ id: e.id, label: `${s.name} — ${e.name}` })));
  return (
    <>
      <div className="mb-1 text-xs text-stone-500"><Link to="/dns" className="hover:underline">DNS</Link> /</div>
      <PageHeader title={q.data.zone.name} subtitle={isCf ? 'Zone Cloudflare' : 'Zone sur le DNS du serveur'} actions={isCf && <button className="btn-ghost" onClick={() => purge.mutate()}>Vider le cache Cloudflare</button>} />
      <h2 className="mb-2 text-sm font-semibold">Enregistrements</h2>
      <div className="card mb-4 overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">Type</th><th className="th">Nom</th><th className="th">Valeur</th><th className="th">TTL</th>{isCf && <th className="th">Proxy</th>}<th className="th" /></tr></thead>
        <tbody>{q.data.records.map((x: any) => (
          <tr key={x.id} className="hover:bg-stone-50">
            <td className="td font-mono text-xs">{x.type}</td><td className="td break-all">{x.name}</td>
            <td className="td break-all font-mono text-xs">{x.priority != null ? `${x.priority} ` : ''}{x.content}</td><td className="td tabular-nums">{x.ttl === 1 ? 'auto' : x.ttl}</td>
            {isCf && <td className="td">{x.proxied ? 'oui' : '—'}</td>}
            <td className="td whitespace-nowrap text-right"><button className="btn-ghost" onClick={() => { setEditing(x.id); setR({ ...x, name: x.name, priority: x.priority ?? 10, proxied: !!x.proxied }); }}>Modifier</button>
              <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Supprimer ${x.type} ${x.name} ?`)) del.mutate(x.id); }}>Supprimer</button></td>
          </tr>
        ))}</tbody>
      </table></div>
      <form className="card mb-8 grid gap-2 p-4 sm:grid-cols-6" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div><label className="label" htmlFor="r-type">Type</label><select id="r-type" className="input" value={r.type} onChange={(e) => setR({ ...r, type: e.target.value })}>{['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS'].map((t) => <option key={t}>{t}</option>)}</select></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="r-name">Nom (@ pour la racine)</label><input id="r-name" className="input" value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} required /></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="r-content">Valeur</label><input id="r-content" className="input font-mono" value={r.content} onChange={(e) => setR({ ...r, content: e.target.value })} required /></div>
        <div><label className="label" htmlFor="r-ttl">TTL (s)</label><input id="r-ttl" type="number" className="input" value={r.ttl} onChange={(e) => setR({ ...r, ttl: e.target.value })} /></div>
        {['MX', 'SRV'].includes(r.type) && <div><label className="label" htmlFor="r-prio">Priorité</label><input id="r-prio" type="number" className="input" value={r.priority} onChange={(e) => setR({ ...r, priority: e.target.value })} /></div>}
        {isCf && ['A', 'AAAA', 'CNAME'].includes(r.type) && <label className="flex items-end gap-2 pb-2 text-sm"><input type="checkbox" checked={r.proxied} onChange={(e) => setR({ ...r, proxied: e.target.checked })} />Passer par Cloudflare</label>}
        <div className="flex items-end gap-2 sm:col-span-6"><button className="btn-primary" disabled={save.isPending}>{editing ? 'Enregistrer' : 'Ajouter'}</button>{editing && <button type="button" className="btn-ghost" onClick={() => { setEditing(null); setR(empty); }}>Annuler</button>}</div>
        <div className="sm:col-span-6"><ErrorBox error={save.error} /></div>
      </form>
      <section className="card mb-8 space-y-2 p-4" aria-labelledby="pt-h">
        <h2 id="pt-h" className="text-sm font-semibold">Pointer un site vers ce serveur</h2>
        <p className="text-sm text-stone-600">Crée l'enregistrement A des domaines de l'environnement qui appartiennent à {q.data.zone.name} (et retire leurs anciens A, AAAA ou CNAME).</p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex-1"><label className="label" htmlFor="pt-env">Environnement</label><select id="pt-env" className="input" value={envId} onChange={(e) => setEnvId(e.target.value)}><option value="">Choisir…</option>{envs.map((e: any) => <option key={e.id} value={e.id}>{e.label}</option>)}</select></div>
          <button className="btn-primary" disabled={!envId || point.isPending} onClick={() => point.mutate()}>Pointer</button>
        </div>
      </section>
      {isCf && (
        <section aria-labelledby="sec-h">
          <h2 id="sec-h" className="mb-2 text-sm font-semibold">Sécurité Cloudflare</h2>
          {!sec.data ? <Loading error={sec.error} /> : (
            <div className="card divide-y divide-stone-100">{Object.entries(SETTING_LABEL).map(([k, [label, values]]) => (
              <div key={k} className="flex flex-wrap items-center gap-2 p-3 text-sm"><span className="flex-1">{label}</span>
                <select aria-label={label} className="rounded-md border border-stone-200 bg-surface px-2 py-1" value={sec.data.settings[k] ?? ''} onChange={(e) => setSec.mutate({ setting: k, value: e.target.value })}>
                  {sec.data.allowed[k].filter((v: string) => !(k === 'ssl' && (v === 'flexible' || v === 'off'))).map((v: string) => <option key={v} value={v}>{values[v] ?? v}</option>)}
                </select></div>
            ))}</div>
          )}
        </section>
      )}
    </>
  );
}
