/**
 * Infrastructure > Software: what is installed on the servers, for the whole server, one client or one application,
 * with who uses it. Software outside the catalogue is described by a navirack-software.yaml definition, checked
 * (typed contract) before it is declared. Declaring installs nothing yet: the installer comes in a later release.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';
import { useMe } from '../me';
import { SoftwareTabs } from '../components/SoftwareTabs';
import { t } from '../i18n';

const FAMILIES: [string, string][] = [
  ['all', t('All')], ['language', t('Languages')], ['database', t('Databases')], ['cache', t('Caches')], ['tool', t('Tools')],
  ['system_package', t('System packages')], ['service', t('Services')],
];
const SCOPE: Record<string, string> = { server: t('Whole server'), client: t('One client'), app: t('One application') };
const SOURCE: Record<string, string> = { catalog: t('Catalogue'), service: t('Service'), declared: t('Outside the catalogue') };

const EXAMPLE = `navirack: 1
kind: software
name: gotenberg
label: Gotenberg
version: 8.20.1
family: service
scope: server
source: { type: docker, image: "gotenberg/gotenberg:8.20.1" }
provides:
  pdf: { type: http, port: 3000 }
  GOTENBERG_URL: { type: url, value: "http://gotenberg.svc.internal:3000" }
health: { path: /health }
limits: { memory: 512M }
`;

export function SoftwarePage() {
  const me = useMe();
  const admin = me.role === 'superadmin';
  const servers = useQuery({ queryKey: ['servers'], queryFn: () => get('/servers') });
  const [server, setServer] = useState<string>('');
  const [family, setFamily] = useState('all');
  const [adding, setAdding] = useState(false);
  const q = useQuery({ queryKey: ['software', server], queryFn: () => get(`/software${server ? `?server_id=${server}` : ''}`) });
  const rows: any[] = q.data ?? [];
  const counts = useMemo(() => Object.fromEntries(FAMILIES.map(([k]) => [k, k === 'all' ? rows.length : rows.filter((r) => r.family === k).length])), [rows]);
  if (!q.data) return <Loading error={q.error} />;
  const shown = family === 'all' ? rows : rows.filter((r) => r.family === family);
  return (
    <>
      <PageHeader title={t('Software')} subtitle={t('What is installed on your servers. Each piece of software serves the whole server, one client or one application, and declares what it provides.')}
        actions={admin && <button className="btn-primary" onClick={() => setAdding(true)}>{t('Add outside the catalogue')}</button>} />
      <SoftwareTabs active="installed" />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {(servers.data ?? []).length > 1 && (
          <select aria-label={t('Server')} className="input w-auto" value={server} onChange={(e) => setServer(e.target.value)}>
            <option value="">{t('All servers')}</option>
            {(servers.data ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        )}
        <div role="tablist" aria-label={t('Family')} className="flex flex-wrap gap-1">
          {FAMILIES.filter(([k]) => k === 'all' || counts[k]).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={family === k} className={family === k ? 'btn-primary' : 'btn-ghost'} onClick={() => setFamily(k)}>{label} ({counts[k]})</button>
          ))}
        </div>
      </div>
      <section className="card overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">{t('Name')}</th><th className="th">{t('Version')}</th><th className="th">{t('Scope')}</th><th className="th">{t('Used by')}</th><th className="th">{t('Status')}</th><th className="th" /></tr></thead>
          <tbody>{shown.map((r) => <Row key={r.key} r={r} admin={admin} multi={(servers.data ?? []).length > 1} />)}</tbody>
        </table>
        {!shown.length && <p className="p-4 text-sm text-stone-500">{t('Nothing installed in this family yet.')}</p>}
      </section>
      <section className="card mt-4 space-y-1 p-4 text-sm text-stone-600">
        <h2 className="mb-1 font-semibold text-stone-800">{t('Server rules')}</h2>
        <p>✓ {t('A version used by a site or an application is never removed.')}</p>
        <p>✓ {t('The last 3 major versions and several minor ones are kept.')}</p>
        <p>i {t('Software outside the catalogue is allowed: it runs isolated by default and must declare what it provides.')}</p>
      </section>
      {admin && <Modal open={adding} onClose={() => setAdding(false)} title={t('Add software outside the catalogue')}>
        <AddCustom servers={servers.data ?? []} onDone={() => setAdding(false)} />
      </Modal>}
    </>
  );
}

function Row({ r, admin, multi }: { r: any; admin: boolean; multi: boolean }) {
  const toast = useToast();
  const remove = useMutation({ mutationFn: () => api('DELETE', `/software/${r.id}`), onSuccess: () => { toast(t('Software removed')); queryClient.invalidateQueries({ queryKey: ['software'] }); }, onError: (e: any) => toast(e.message, 'error') });
  const users: any[] = r.used_by ?? [];
  const usersText = users.length
    ? users.slice(0, 3).map((u) => `${u.site} (${u.environment})`).join(', ') + (users.length > 3 ? ` +${users.length - 3}` : '')
    : r.hidden_users ? t('{n} private application(s)', { n: r.hidden_users }) : '—';
  return (
    <tr>
      <td className="td"><div className="font-medium">{r.label}</div><div className="text-xs text-stone-500">{SOURCE[r.source]}{multi ? ` · ${r.server_name}` : ''}</div></td>
      <td className="td font-mono text-xs">{r.version}</td>
      <td className="td text-sm">{SCOPE[r.scope] ?? r.scope}</td>
      <td className="td text-sm text-stone-600">{usersText}</td>
      <td className="td"><Status value={r.status} /></td>
      <td className="td text-right">{admin && r.source === 'declared' && r.removable && (
        <button className="btn-ghost text-red-700" disabled={remove.isPending} onClick={() => { if (confirm(t('Remove {name} {version}?', { name: r.label, version: r.version }))) remove.mutate(); }}>{t('Remove')}</button>
      )}</td>
    </tr>
  );
}

/** Paste or write a definition, check it (every problem with its place), then declare it on a server. */
function AddCustom({ servers, onDone }: { servers: any[]; onDone: () => void }) {
  const toast = useToast();
  const [yaml, setYaml] = useState(EXAMPLE);
  const [server, setServer] = useState<string>(String(servers.find((s) => s.is_local)?.id ?? servers[0]?.id ?? ''));
  const check = useMutation({ mutationFn: () => post('/software/validate', { yaml }) });
  const save = useMutation({
    mutationFn: () => post('/software', { server_id: Number(server), yaml }),
    onSuccess: () => { toast(t('Software declared')); queryClient.invalidateQueries({ queryKey: ['software'] }); onDone(); },
  });
  const result: any = check.data;
  const saveErrors: any[] = Array.isArray((save.error as any)?.details) ? (save.error as any).details : [];
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <p className="text-sm text-stone-600">{t('Describe what it provides: the panel checks each value against its type before anything is declared. Navirack has not tested it: you are responsible for it.')}</p>
      <div><label className="label" htmlFor="sw-server">{t('Server')}</label>
        <select id="sw-server" className="input" value={server} onChange={(e) => setServer(e.target.value)}>
          {servers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></div>
      <div><label className="label" htmlFor="sw-yaml">navirack-software.yaml</label>
        <textarea id="sw-yaml" className="input font-mono text-xs" rows={16} spellCheck={false} value={yaml} onChange={(e) => { setYaml(e.target.value); check.reset(); save.reset(); }} /></div>
      {result?.ok === true && <p className="rounded bg-emerald-50 p-2 text-sm text-emerald-800">✓ {t('Valid definition: {name} {version}, {scope}.', { name: result.definition.label ?? result.definition.name, version: result.definition.version, scope: SCOPE[result.definition.scope] })}</p>}
      {[...(result?.ok === false ? result.errors : []), ...saveErrors].length > 0 && (
        <ul className="space-y-1 rounded bg-red-50 p-2 text-sm text-red-800">
          {[...(result?.ok === false ? result.errors : []), ...saveErrors].map((e: any, i: number) => <li key={i}><span className="font-mono text-xs">{e.path || '—'}</span> : {e.message}</li>)}
        </ul>
      )}
      <ErrorBox error={check.error ?? (saveErrors.length ? null : save.error)} />
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onDone}>{t('Cancel')}</button>
        <button type="button" className="btn-ghost" disabled={check.isPending} onClick={() => check.mutate()}>{t('Check')}</button>
        <button className="btn-primary" disabled={save.isPending || !server}>{t('Check and declare')}</button>
      </div>
    </form>
  );
}
