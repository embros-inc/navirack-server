import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Loading, Status, Switch, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

type ToolId = 'adminer' | 'phpmyadmin';
type Scope = 'site' | 'client' | 'server';
type State = 'not_installed' | 'installing' | 'installed' | 'failed';
type Grant = {
  id: number; tool: ToolId; scope: Scope; client_access: boolean; running: boolean;
  site_id: number | null; site_name: string | null; client_id: number | null; client_name: string | null;
};
type Tool = { id: ToolId; label: string; description: string; engines: string[]; sizeMb: number; state: State; error: string | null; grants: Grant[] };
type Settings = { idleMinutes: number; serverClients: number[] };
type GrantBody = { tool: ToolId; scope: Scope; siteId?: number; clientId?: number; clientAccess?: boolean };

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: ['db-tools'] });
  void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[2] === 'db-manager' });
};

/** Adding a tool somewhere, changing who may open it there, and removing it. */
function useGrants() {
  const toast = useToast();
  const onError = (e: any) => toast(e.message, 'error');
  const save = useMutation({ mutationFn: (b: GrantBody) => post('/db-tools/grants', b), onSuccess: refresh, onError });
  const remove = useMutation({ mutationFn: (id: number) => api('DELETE', `/db-tools/grants/${id}`), onSuccess: () => { refresh(); toast(t('Removed: the data is untouched')); }, onError });
  return { save, remove, busy: save.isPending || remove.isPending };
}

function RemoveButton({ onConfirm, busy }: { onConfirm: () => void; busy: boolean }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button className="btn-ghost" disabled={busy} onClick={() => setAsking(true)}>{t('Remove')}</button>;
  return (
    <span className="flex flex-wrap gap-2">
      <button className="btn-danger" disabled={busy} onClick={() => { setAsking(false); onConfirm(); }}>{t('Confirm the removal')}</button>
      <button className="btn-ghost" onClick={() => setAsking(false)}>{t('Cancel')}</button>
    </span>
  );
}

/**
 * Server page: where each database manager is offered. A manager is added from the Database page of a site, for that
 * site or for its customer; here the hosting team sees all of them, and may add one to the whole server, which then
 * shows only the accounts chosen below.
 */
export function DbToolsSection() {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const { save, remove, busy } = useGrants();
  const q = useQuery({
    queryKey: ['db-tools'], queryFn: () => get('/db-tools'),
    // Follows a download in progress, then stops polling.
    refetchInterval: (query) => (query.state.data?.tools as Tool[] | undefined)?.some((x) => x.state === 'installing') ? 2000 : false,
  });
  const settings = useMutation({
    mutationFn: (body: Partial<Settings>) => api('PUT', '/db-tools', body),
    onSuccess: () => { refresh(); toast(t('Database managers saved')); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const [idle, setIdle] = useState<number | null>(null);
  useEffect(() => { if (q.data && idle == null) setIdle(q.data.settings.idleMinutes); }, [q.data, idle]);
  if (!q.data || idle == null) return <Loading error={q.error} />;
  const tools: Tool[] = q.data.tools;
  const s: Settings = q.data.settings;
  const placed = tools.flatMap((x) => x.grants.filter((g) => g.scope !== 'server').map((g) => ({ ...g, label: x.label })));
  const server = tools.map((x) => ({ tool: x, grant: x.grants.find((g) => g.scope === 'server') }));

  return (
    <div className="max-w-3xl space-y-6">
      <section className="card p-4" aria-labelledby="db-tools-title">
        <h3 id="db-tools-title" className="text-sm font-semibold">{t('Database managers')}</h3>
        <p className="mb-4 max-w-prose text-sm text-stone-500">{t('phpMyAdmin and Adminer are added from the Database page of a site, for that site or for its customer. Adding one somewhere never shows it elsewhere, and it only runs while someone uses it.')}</p>
        {tools.filter((x) => x.state === 'installing' || x.state === 'failed').map((x) => (
          <p key={x.id} className="mb-3 flex flex-wrap items-center gap-2 text-sm"><span className="font-semibold">{x.label}</span><Status value={x.state} />{x.error && <span className="text-xs text-red-700" role="alert">{x.error}</span>}
            {editable && x.state === 'failed' && x.grants[0] && <button className="btn-ghost" disabled={busy} onClick={() => { const g = x.grants[0]; save.mutate({ tool: x.id, scope: g.scope, siteId: g.site_id ?? undefined, clientId: g.scope === 'client' ? g.client_id! : undefined, clientAccess: g.client_access }); }}>{t('Try again')}</button>}</p>
        ))}
        {!placed.length ? <p className="text-sm text-stone-500">{t('No site and no customer has one yet.')}</p> : (
          <ul className="divide-y divide-stone-200 rounded-md border border-stone-200">
            {placed.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
                <div className="min-w-0 flex-1 basis-64 text-sm">
                  <p className="font-semibold">{g.label}{g.running && <span className="ml-2 text-xs font-normal text-stone-500">{t('in use')}</span>}</p>
                  <p className="text-stone-500">{g.scope === 'site'
                    ? <>{g.client_name} › <Link className="text-brand-700 hover:underline" to={`/sites/${g.site_id}`}>{g.site_name}</Link></>
                    : t('All the sites of {client}', { client: g.client_name ?? '' })}</p>
                </div>
                {editable ? <>
                  <span className="flex items-center gap-2 text-xs text-stone-600">
                    <Switch checked={g.client_access} disabled={busy} label={t('The customer can open it too')}
                      onChange={(on) => save.mutate({ tool: g.tool, scope: g.scope, siteId: g.site_id ?? undefined, clientId: g.scope === 'client' ? g.client_id! : undefined, clientAccess: on })} />
                    {t('The customer can open it too')}
                  </span>
                  <RemoveButton busy={busy} onConfirm={() => remove.mutate(g.id)} />
                </> : <span className="text-xs text-stone-500">{g.client_access ? t('Team and customer') : t('Team only')}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card p-4" aria-labelledby="db-tools-server-title">
        <h3 id="db-tools-server-title" className="text-sm font-semibold">{t('For the whole server')}</h3>
        <p className="mt-1 max-w-prose text-sm text-stone-500">{t('Not recommended: prefer adding a tool to one site. A tool added here only shows the databases of the accounts you choose below, never the others.')}</p>
        <ul className="mt-3 divide-y divide-stone-200 rounded-md border border-stone-200">
          {server.map(({ tool, grant }) => (
            <li key={tool.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
              <span className="min-w-0 flex-1 basis-40 text-sm font-semibold">{tool.label}</span>
              {grant && editable && (
                <span className="flex items-center gap-2 text-xs text-stone-600">
                  <Switch checked={grant.client_access} disabled={busy} label={t('These accounts can open it too')} onChange={(on) => save.mutate({ tool: tool.id, scope: 'server', clientAccess: on })} />
                  {t('These accounts can open it too')}
                </span>
              )}
              {!editable ? <span className="text-xs text-stone-500">{grant ? t('Added') : t('Not added')}</span>
                : grant ? <RemoveButton busy={busy} onConfirm={() => remove.mutate(grant.id)} />
                  : <button className="btn-ghost" disabled={busy} onClick={() => save.mutate({ tool: tool.id, scope: 'server' })}>{t('Add to the whole server')}</button>}
            </li>
          ))}
        </ul>
        {server.some((x) => x.grant) && <ServerAccounts key={s.serverClients.join()} chosen={s.serverClients} editable={editable} busy={settings.isPending} onSave={(serverClients) => settings.mutate({ serverClients })} />}
      </section>

      {editable ? (
        <form className="card flex flex-wrap items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); settings.mutate({ idleMinutes: idle }); }}>
          <label className="block text-sm">
            <span className="text-stone-700">{t('Stop after (minutes idle)')}</span>
            <input type="number" min={5} max={120} className="input mt-1 block w-32" value={idle} onChange={(e) => setIdle(Number(e.target.value) || 15)} />
          </label>
          <button className="btn-ghost" disabled={idle === s.idleMinutes || settings.isPending}>{t('Save')}</button>
        </form>
      ) : <p className="text-xs text-stone-500">{t('Only a super administrator can change these settings.')}</p>}
    </div>
  );
}

/** The accounts of what is open to the whole server (a database tool, a service): none until they are ticked. */
export function ServerAccounts({ chosen, editable, busy, onSave, title, none }: { title?: string; none?: string; chosen: number[]; editable: boolean; busy: boolean; onSave: (ids: number[]) => void }) {
  const clients = useQuery({ queryKey: ['clients', 'names'], queryFn: () => get('/clients?fields=name') });
  const [ids, setIds] = useState(chosen);
  const [find, setFind] = useState('');
  if (!clients.data) return <Loading error={clients.error} />;
  const list = (clients.data as { id: number; name: string }[]).filter((c) => c.name.toLowerCase().includes(find.trim().toLowerCase()));
  return (
    <fieldset className="mt-4" disabled={!editable || busy}>
      <legend className="text-sm font-semibold">{title ?? t('Accounts it shows')}</legend>
      <p className="mt-1 text-sm text-stone-500">{ids.length ? t('{n} account(s) chosen', { n: ids.length }) : none ?? t('None: no database is shown until you choose an account.')}</p>
      <input className="input mt-2 w-full max-w-sm" type="search" placeholder={t('Find an account')} aria-label={t('Find an account')} value={find} onChange={(e) => setFind(e.target.value)} />
      <div className="mt-2 max-h-64 divide-y divide-stone-200 overflow-y-auto rounded-md border border-stone-200">
        {list.map((c) => (
          <label key={c.id} className="flex items-center gap-2 px-3 py-2 text-sm">
            <input type="checkbox" checked={ids.includes(c.id)} onChange={(e) => setIds(e.target.checked ? [...ids, c.id] : ids.filter((x) => x !== c.id))} />{c.name}
          </label>
        ))}
        {!list.length && <p className="px-3 py-2 text-sm text-stone-500">{t('No account found.')}</p>}
      </div>
      {editable && <button className="btn-primary mt-3" disabled={busy || [...ids].sort().join() === [...chosen].sort().join()} onClick={() => onSave(ids)}>{t('Save the accounts')}</button>}
    </fieldset>
  );
}

type CatalogTool = { id: ToolId; label: string; description: string; sizeMb: number; state: State; error: string | null; grants: { id: number; scope: Scope; clientAccess: boolean }[] };

/**
 * First card of an environment's Database page: opens a database manager in a new tab, already signed in to this
 * environment's database only. The hosting team, and the owner in their own account, add one from here: to this
 * application, or to all those of the customer.
 */
export function DbManagerCard({ env }: { env: { id: number; site_id: number; client_id: number; client_name?: string } }) {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({
    queryKey: ['env', env.id, 'db-manager'], queryFn: () => get(`/environments/${env.id}/database/manager`),
    refetchInterval: (query) => (query.state.data?.catalog as CatalogTool[] | undefined)?.some((x) => x.state === 'installing') ? 2000 : false,
  });
  const open = useMutation({
    mutationFn: (tool: string) => api('POST', `/environments/${env.id}/database/manager`, { tool }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return q.error ? <Loading error={q.error} /> : null;
  const { reason } = q.data;
  const tools: { id: string; label: string }[] = q.data.available ? q.data.tools : [];
  const catalog: CatalogTool[] = reason === 'remote_server' ? [] : q.data.catalog;
  const go = (tool: string) => {
    // The tab is opened right away (popup blockers), then sent to the session once the panel has made it.
    const w = window.open('about:blank', '_blank');
    open.mutate(tool, {
      onSuccess: (r: any) => { if (w) { w.opener = null; w.location.href = r.url; } else window.location.assign(r.url); },
      onError: () => w?.close(),
    });
  };
  return (
    <section className="card p-4" aria-labelledby="db-manager-title">
      <h3 id="db-manager-title" className="text-sm font-semibold">{t('See and edit the data')}</h3>
      {tools.length > 0 && <>
        <p className="mt-1 text-sm text-stone-500">{t('Opens in a new tab, already signed in to the database of this site only.')}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {tools.map((x, i) => (
            <button key={x.id} className={i === 0 ? 'btn-primary' : 'btn-ghost'} onClick={() => go(x.id)} disabled={open.isPending}>{t('Open {tool}', { tool: x.label })}</button>
          ))}
        </div>
      </>}
      {reason === 'remote_server' && <p className="mt-1 text-sm text-stone-500">{t('The database manager is only available for sites on the main server for now.')}</p>}
      {reason === 'disabled' && <p className="mt-1 text-sm text-stone-500">{catalog.length
        ? t('Choose a tool. It is added where you say and nowhere else, with no port and no domain opened.')
        : me.role !== 'client' ? t('No database tool was added to this site. A super administrator can add one.')
          : t('No database tool is available on this site. Ask the owner of the account or your host.')}</p>}
      {catalog.length > 0 && (
        <ul className={`divide-y divide-stone-200 ${tools.length > 0 ? 'mt-4 border-t border-stone-200' : 'mt-3 rounded-md border border-stone-200 px-3'}`}>
          {catalog.map((x) => <CatalogRow key={x.id} tool={x} env={env} staff={me.role !== 'client'} />)}
        </ul>
      )}
    </section>
  );
}

function CatalogRow({ tool, env, staff }: { tool: CatalogTool; env: { site_id: number; client_id: number; client_name?: string }; staff: boolean }) {
  const { save, remove, busy } = useGrants();
  const [adding, setAdding] = useState(false);
  const [scope, setScope] = useState<'site' | 'client'>('site');
  const [access, setAccess] = useState(false);
  const target = (at: Scope) => ({ tool: tool.id, scope: at, ...(at === 'site' ? { siteId: env.site_id } : at === 'client' ? { clientId: env.client_id } : {}) });
  const free = (['site', 'client'] as const).filter((x) => !tool.grants.some((g) => g.scope === x));
  const everywhere = staff ? (env.client_name ? t('All the sites of {client}', { client: env.client_name }) : t('All the sites of this customer')) : t('All my sites');
  const names: Record<Scope, string> = { site: t('This site only'), client: everywhere, server: t('Whole server') };
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">{tool.label}{(tool.state === 'installing' || tool.state === 'failed') && <Status value={tool.state} />}</p>
          <p className="text-sm text-stone-500">{tool.description}</p>
          {tool.state === 'failed' && tool.error && <p className="mt-1 text-xs text-red-700" role="alert">{tool.error}</p>}
        </div>
        {tool.state === 'failed' && tool.grants[0] && tool.grants[0].scope !== 'server' && (
          <button className="btn-ghost" disabled={busy} onClick={() => save.mutate({ ...target(tool.grants[0].scope), clientAccess: tool.grants[0].clientAccess })}>{t('Try again')}</button>
        )}
        {free.length > 0 && !adding && (
          <button className="btn-ghost" disabled={busy} onClick={() => { setScope(free[0]); setAdding(true); }}>{tool.grants.length ? t('Add elsewhere') : t('Install {tool}', { tool: tool.label })}</button>
        )}
      </div>
      {tool.grants.map((g) => (
        <div key={g.id} className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className="min-w-0 flex-1 basis-40 text-stone-600">{names[g.scope]}</span>
          {g.scope === 'server' ? <span className="text-xs text-stone-500">{t('Set in the server settings')}</span> : <>
            {staff && (
              <span className="flex items-center gap-2 text-xs text-stone-600">
                <Switch checked={g.clientAccess} disabled={busy} label={t('The customer can open it too')} onChange={(on) => save.mutate({ ...target(g.scope), clientAccess: on })} />
                {t('The customer can open it too')}
              </span>
            )}
            <RemoveButton busy={busy} onConfirm={() => remove.mutate(g.id)} />
          </>}
        </div>
      ))}
      {adding && (
        <form className="mt-3 space-y-3 rounded-md bg-stone-50 p-3" onSubmit={(e) => { e.preventDefault(); save.mutate({ ...target(scope), clientAccess: staff ? access : undefined }, { onSuccess: () => setAdding(false) }); }}>
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">{t('Where?')}</legend>
            {free.map((x) => (
              <label key={x} className="flex items-center gap-2 text-sm"><input type="radio" name={`scope-${tool.id}`} checked={scope === x} onChange={() => setScope(x)} />{names[x]}{x === 'site' && <span className="text-xs text-stone-500">{t('(recommended)')}</span>}</label>
            ))}
          </fieldset>
          {staff && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={access} onChange={(e) => setAccess(e.target.checked)} />{t('The customer can open it too')}</label>}
          <div className="flex flex-wrap gap-2">
            <button className="btn-primary" disabled={busy}>{t('Install {tool}', { tool: tool.label })}</button>
            <button type="button" className="btn-ghost" onClick={() => setAdding(false)}>{t('Cancel')}</button>
          </div>
        </form>
      )}
    </li>
  );
}
