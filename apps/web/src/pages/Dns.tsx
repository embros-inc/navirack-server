import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, Loading, Modal, PageHeader, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { t } from '../i18n';

const SETTING_LABEL: Record<string, [string, Record<string, string>]> = {
  ssl: [t('Encryption up to the server'), { full: 'Complet', strict: t('Full (certificate verified)'), flexible: 'Flexible', off: t('Off') }],
  always_use_https: ['Toujours HTTPS', { on: t('Yes'), off: t('No') }],
  min_tls_version: ['Version TLS minimale', { '1.0': '1.0', '1.1': '1.1', '1.2': '1.2', '1.3': '1.3' }],
  security_level: [t('Security level'), { off: t('Off'), essentially_off: t('Almost off'), low: 'Bas', medium: 'Moyen', high: t('High'), under_attack: 'Mode « sous attaque »' }],
  browser_check: [t('Browser integrity check'), { on: t('Yes'), off: t('No') }],
  automatic_https_rewrites: [t('Automatic HTTPS rewrites'), { on: t('Yes'), off: t('No') }],
};

export function DnsPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['dns'], queryFn: () => get('/dns') });
  const [acc, setAcc] = useState({ label: '', token: '' });
  const [pick, setPick] = useState<number | null>(null);
  const [localName, setLocalName] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['dns'] });
  const connect = useMutation({ mutationFn: () => post('/dns/accounts', acc), onSuccess: (r: any) => { toast(t('Cloudflare account connected')); setAcc({ label: '', token: '' }); setPick(r.id); refresh(); } });
  const removeAcc = useMutation({ mutationFn: (id: number) => api('DELETE', `/dns/accounts/${id}`), onSuccess: () => { toast(t('Account removed')); refresh(); } });
  const zones = useQuery({ queryKey: ['dns-account-zones', pick], queryFn: () => get(`/dns/accounts/${pick}/zones`), enabled: pick != null });
  const link = useMutation({ mutationFn: (ref: string) => post('/dns/zones', { provider: 'cloudflare', account_id: pick, ref }), onSuccess: () => { toast(t('Zone added')); refresh(); queryClient.invalidateQueries({ queryKey: ['dns-account-zones', pick] }); }, onError: (e: any) => toast(e.message, 'error') });
  const createLocal = useMutation({ mutationFn: () => post('/dns/zones', { provider: 'local', name: localName }), onSuccess: () => { toast(t('Zone created on the server DNS')); setLocalName(''); refresh(); } });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  return (
    <>
      <PageHeader title="DNS" subtitle={t('Your domains at Cloudflare (with their security options) or on this server\'s DNS.')} />
      <h2 className="mb-2 text-sm font-semibold">{t('Managed zones')}</h2>
      {d.zones.length === 0 ? <Empty>Aucune zone pour l'instant : connectez Cloudflare ou créez une zone sur le DNS du serveur.</Empty> : (
        <div className="card mb-8 overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Domaine</th><th className="th">{t('Hosted at')}</th>{isStaff(me) && <th className="th">{t('Customer')}</th>}</tr></thead>
          <tbody>{d.zones.map((z: any) => (
            <tr key={z.id} className="hover:bg-stone-50">
              <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/dns/${z.id}`}>{z.name}</Link></td>
              <td className="td">{z.provider === 'cloudflare' ? 'Cloudflare' : t('Server DNS')}</td>
              {isStaff(me) && <td className="td text-stone-600">{z.client_name ?? 'Plateforme'}</td>}
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="card space-y-3 p-4" aria-labelledby="cf-h">
          <h2 id="cf-h" className="text-sm font-semibold">Cloudflare</h2>
          <p className="text-sm text-stone-600">{t('Each one uses their own account. At Cloudflare, create an')}{' '}<b>jeton d'API</b>{' '}{t('limited to the zones you want, with DNS edit and zone settings rights (not your global key). It is checked, encrypted and never shown again.')}</p>
          {d.accounts.map((a: any) => (
            <div key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 p-2 text-sm">
              <span className="font-medium">{a.label}</span>{isStaff(me) && <span className="text-xs text-stone-500">{a.client_name ?? 'Plateforme'}</span>}
              <span className="text-xs text-stone-500">{a.last_check_detail}</span>
              <span className="ml-auto flex gap-1"><button className="btn-ghost" onClick={() => setPick(a.id)}>{t('Add zones')}</button>
                <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Disconnect {label}? Its zones leave the panel (nothing is deleted at Cloudflare).', { label: a.label }))) removeAcc.mutate(a.id); }}>{t('Disconnect')}</button></span>
            </div>
          ))}
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); connect.mutate(); }}>
            <div className="grid gap-2 sm:grid-cols-2">
              <div><label className="label" htmlFor="cf-label">{t('Account name')}</label><input id="cf-label" className="input" value={acc.label} onChange={(e) => setAcc({ ...acc, label: e.target.value })} required /></div>
              <div><label className="label" htmlFor="cf-token">Jeton d'API</label><input id="cf-token" type="password" autoComplete="off" className="input font-mono" value={acc.token} onChange={(e) => setAcc({ ...acc, token: e.target.value })} required /></div>
            </div>
            <ErrorBox error={connect.error} />
            <button className="btn-primary" disabled={connect.isPending}>{connect.isPending ? t('Checking…') : 'Connecter'}</button>
          </form>
        </section>
        <section className="card space-y-3 p-4" aria-labelledby="loc-h">
          <h2 id="loc-h" className="text-sm font-semibold">{t('Server DNS')}</h2>
          {!d.local.available ? <p className="text-sm text-stone-600">Non installé sur ce serveur. L'hébergeur peut l'ajouter (option <span className="font-mono">--with-dns</span> de l'installation).</p> : <>
            <p className="text-sm text-stone-600">{t('For those who do not want Cloudflare. Create the zone here, then, at the domain registrar, replace the name servers with:')}{' '}<span className="font-mono">{d.local.nameServers.join(', ')}</span>.</p>
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); createLocal.mutate(); }}>
              <div className="flex-1"><label className="label" htmlFor="loc-name">Domaine</label><input id="loc-name" className="input" placeholder="mon-domaine.ci" value={localName} onChange={(e) => setLocalName(e.target.value)} required /></div>
              <button className="btn-primary" disabled={createLocal.isPending}>{t('Create the zone')}</button>
            </form>
            <ErrorBox error={createLocal.error} />
          </>}
        </section>
      </div>
      <Modal open={pick != null} onClose={() => setPick(null)} title={t('Cloudflare account zones')}>
        {!zones.data ? <Loading error={zones.error} /> : zones.data.length === 0 ? <Empty>{t('No zone reachable with this token.')}</Empty> : (
          <ul className="divide-y divide-stone-100">{zones.data.map((z: any) => (
            <li key={z.ref} className="flex items-center gap-2 py-2 text-sm"><span className="flex-1 font-medium">{z.name}</span><span className="text-xs text-stone-500">{z.status}</span>
              {z.linked ? <span className="text-xs text-stone-500">{t('already managed')}</span> : <button className="btn-ghost" onClick={() => link.mutate(z.ref)}>{t('Add')}</button>}</li>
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
  const sites = useQuery({ queryKey: ['sites', 'names'], queryFn: () => get('/sites?fields=name') });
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
    onSuccess: () => { toast(editing ? t('Record changed') : t('Record added')); setR(empty); setEditing(null); refresh(); },
  });
  const del = useMutation({ mutationFn: (rid: string) => api('DELETE', `/dns/zones/${zid}/records/${encodeURIComponent(rid)}`), onSuccess: () => { toast(t('Record deleted')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const point = useMutation({ mutationFn: () => post(`/dns/zones/${zid}/point`, { environment_id: Number(envId), proxied: false }), onSuccess: (x: any) => { toast(`${x.names.join(', ')} → ${x.target}`); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const setSec = useMutation({ mutationFn: (b: { setting: string; value: string }) => api('PUT', `/dns/zones/${zid}/security`, b), onSuccess: () => { toast(t('Setting applied')); queryClient.invalidateQueries({ queryKey: ['dns-sec', zid] }); }, onError: (e: any) => toast(e.message, 'error') });
  const purge = useMutation({ mutationFn: () => post(`/dns/zones/${zid}/purge`), onSuccess: () => toast(t('Cache purged')), onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const envs = (sites.data ?? []).flatMap((s: any) => (s.environments ?? []).map((e: any) => ({ id: e.id, label: `${s.name} — ${e.name}` })));
  return (
    <>
      <div className="mb-1 text-xs text-stone-500"><Link to="/dns" className="hover:underline">DNS</Link> /</div>
      <PageHeader title={q.data.zone.name} subtitle={isCf ? 'Zone Cloudflare' : t('Zone on the server DNS')} actions={isCf && <button className="btn-ghost" onClick={() => purge.mutate()}>{t('Purge the Cloudflare cache')}</button>} />
      <h2 className="mb-2 text-sm font-semibold">Enregistrements</h2>
      <div className="card mb-4 overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">Type</th><th className="th">{t('Name')}</th><th className="th">Valeur</th><th className="th">TTL</th>{isCf && <th className="th">Proxy</th>}<th className="th" /></tr></thead>
        <tbody>{q.data.records.map((x: any) => (
          <tr key={x.id} className="hover:bg-stone-50">
            <td className="td font-mono text-xs">{x.type}</td><td className="td break-all">{x.name}</td>
            <td className="td break-all font-mono text-xs">{x.priority != null ? `${x.priority} ` : ''}{x.content}</td><td className="td tabular-nums">{x.ttl === 1 ? 'auto' : x.ttl}</td>
            {isCf && <td className="td">{x.proxied ? 'oui' : '—'}</td>}
            <td className="td whitespace-nowrap text-right"><button className="btn-ghost" onClick={() => { setEditing(x.id); setR({ ...x, name: x.name, priority: x.priority ?? 10, proxied: !!x.proxied }); }}>{t('Edit')}</button>
              <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Supprimer ${x.type} ${x.name} ?`)) del.mutate(x.id); }}>{t('Delete')}</button></td>
          </tr>
        ))}</tbody>
      </table></div>
      <form className="card mb-8 grid gap-2 p-4 sm:grid-cols-6" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div><label className="label" htmlFor="r-type">Type</label><select id="r-type" className="input" value={r.type} onChange={(e) => setR({ ...r, type: e.target.value })}>{['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS'].map((t) => <option key={t}>{t}</option>)}</select></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="r-name">{t('Name (@ for the root)')}</label><input id="r-name" className="input" value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} required /></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="r-content">Valeur</label><input id="r-content" className="input font-mono" value={r.content} onChange={(e) => setR({ ...r, content: e.target.value })} required /></div>
        <div><label className="label" htmlFor="r-ttl">TTL (s)</label><input id="r-ttl" type="number" className="input" value={r.ttl} onChange={(e) => setR({ ...r, ttl: e.target.value })} /></div>
        {['MX', 'SRV'].includes(r.type) && <div><label className="label" htmlFor="r-prio">{t('Priority')}</label><input id="r-prio" type="number" className="input" value={r.priority} onChange={(e) => setR({ ...r, priority: e.target.value })} /></div>}
        {isCf && ['A', 'AAAA', 'CNAME'].includes(r.type) && <label className="flex items-end gap-2 pb-2 text-sm"><input type="checkbox" checked={r.proxied} onChange={(e) => setR({ ...r, proxied: e.target.checked })} />{t('Go through Cloudflare')}</label>}
        <div className="flex items-end gap-2 sm:col-span-6"><button className="btn-primary" disabled={save.isPending}>{editing ? t('Save') : t('Add')}</button>{editing && <button type="button" className="btn-ghost" onClick={() => { setEditing(null); setR(empty); }}>{t('Cancel')}</button>}</div>
        <div className="sm:col-span-6"><ErrorBox error={save.error} /></div>
      </form>
      <section className="card mb-8 space-y-2 p-4" aria-labelledby="pt-h">
        <h2 id="pt-h" className="text-sm font-semibold">{t('Point a site to this server')}</h2>
        <p className="text-sm text-stone-600">Crée l'enregistrement A des domaines de l'environnement qui appartiennent à {q.data.zone.name} (et retire leurs anciens A, AAAA ou CNAME).</p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex-1"><label className="label" htmlFor="pt-env">Environnement</label><select id="pt-env" className="input" value={envId} onChange={(e) => setEnvId(e.target.value)}><option value="">Choisir…</option>{envs.map((e: any) => <option key={e.id} value={e.id}>{e.label}</option>)}</select></div>
          <button className="btn-primary" disabled={!envId || point.isPending} onClick={() => point.mutate()}>Pointer</button>
        </div>
      </section>
      {isCf && (
        <section aria-labelledby="sec-h">
          <h2 id="sec-h" className="mb-2 text-sm font-semibold">{t('Cloudflare security')}</h2>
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
