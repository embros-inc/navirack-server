import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { Loading, Status, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

type ToolId = 'adminer' | 'phpmyadmin';
type Tool = {
  id: ToolId; label: string; description: string; engines: string[]; sizeMb: number;
  state: 'not_installed' | 'installing' | 'installed' | 'failed'; error: string | null; running: boolean; openSessions: number;
};
type Settings = { enabled: ToolId[]; default: ToolId; idleMinutes: number };

/**
 * Server page: the database managers the hosting team offers to its sites. Nothing is on the server until a
 * manager is installed here, and only that one is downloaded. Uninstalling removes its container and image.
 * An installed manager only runs while someone uses it and stops after the idle delay.
 */
export function DbToolsSection() {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const [confirming, setConfirming] = useState<ToolId | null>(null);
  const q = useQuery({
    queryKey: ['db-tools'], queryFn: () => get('/db-tools'),
    // Follows a download in progress, then stops polling.
    refetchInterval: (query) => (query.state.data?.tools as Tool[] | undefined)?.some((x) => x.state === 'installing') ? 2000 : false,
  });
  const save = useMutation({
    mutationFn: (body: Settings) => api('PUT', '/db-tools', body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['db-tools'] }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  const [idle, setIdle] = useState<number | null>(null);
  useEffect(() => { if (q.data && idle == null) setIdle(q.data.settings.idleMinutes); }, [q.data, idle]);
  if (!q.data || idle == null) return <Loading error={q.error} />;
  const tools: Tool[] = q.data.tools;
  const s: Settings = q.data.settings;
  const installedCount = tools.filter((x) => x.state === 'installed').length;
  const apply = (next: Partial<Settings>, done?: string) => save.mutate({ ...s, ...next }, { onSuccess: () => done && toast(done) });
  const installTool = (id: ToolId) => apply({ enabled: [...s.enabled.filter((x) => x !== id), id], default: s.enabled.length ? s.default : id });
  const removeTool = (id: ToolId) => { setConfirming(null); apply({ enabled: s.enabled.filter((x) => x !== id) }, t('{tool} uninstalled', { tool: tools.find((x) => x.id === id)!.label })); };

  return (
    <section className="card mb-6 p-4" aria-labelledby="db-tools-title">
      <h3 id="db-tools-title" className="text-sm font-semibold">{t('Database managers')}</h3>
      <p className="mb-4 max-w-prose text-sm text-stone-500">{t('Install only the managers you want to offer: nothing is downloaded before. They open from a site\'s Database page, through the panel, with no port and no domain, and only run while someone uses them.')}</p>
      <ul className="divide-y divide-stone-200 rounded-md border border-stone-200">
        {tools.map((tool) => {
          const busy = save.isPending || tool.state === 'installing';
          const isDefault = tool.state === 'installed' && s.default === tool.id && installedCount > 1;
          return (
            <li key={tool.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 p-3">
              <div className="min-w-0 flex-1 basis-64">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{tool.label}</span>
                  <Status value={tool.state} />
                  {isDefault && <span className="text-xs font-medium text-stone-600">{t('Default')}</span>}
                  {tool.running && <span className="text-xs text-stone-500">{t('running · {n} open', { n: tool.openSessions })}</span>}
                </div>
                <p className="mt-1 text-sm text-stone-500">{tool.description}</p>
                <p className="mt-0.5 text-xs text-stone-400">{tool.engines.join(', ')} · {t('about {n} MB on disk', { n: tool.sizeMb })}</p>
                {tool.state === 'failed' && tool.error && <p className="mt-1 text-xs text-red-700" role="alert">{tool.error}</p>}
              </div>
              {editable && (
                <div className="flex flex-wrap items-center gap-2">
                  {tool.state === 'not_installed' && (
                    <button className="btn-primary" disabled={busy} onClick={() => installTool(tool.id)}>{t('Install')}</button>
                  )}
                  {tool.state === 'failed' && (
                    <button className="btn-primary" disabled={busy} onClick={() => installTool(tool.id)}>{t('Try again')}</button>
                  )}
                  {tool.state === 'installed' && installedCount > 1 && s.default !== tool.id && (
                    <button className="btn-ghost" disabled={busy} onClick={() => apply({ default: tool.id }, t('{tool} is now the default manager', { tool: tool.label }))}>{t('Make default')}</button>
                  )}
                  {(tool.state === 'installed' || tool.state === 'failed') && (confirming === tool.id ? (
                    <>
                      <button className="btn-danger" disabled={busy} onClick={() => removeTool(tool.id)}>{t('Confirm uninstall')}</button>
                      <button className="btn-ghost" onClick={() => setConfirming(null)}>{t('Cancel')}</button>
                    </>
                  ) : (
                    <button className="btn-ghost" disabled={busy} onClick={() => setConfirming(tool.id)}>{t('Uninstall')}</button>
                  ))}
                </div>
              )}
              {confirming === tool.id && tool.openSessions > 0 && (
                <p className="basis-full text-xs text-amber-700">{t('{n} session(s) open will be closed.', { n: tool.openSessions })}</p>
              )}
            </li>
          );
        })}
      </ul>
      {editable ? (
        <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); apply({ idleMinutes: idle }, t('Database managers saved')); }}>
          <label className="block text-sm">
            <span className="text-stone-700">{t('Stop after (minutes idle)')}</span>
            <input type="number" min={5} max={120} className="input mt-1 block w-32" value={idle}
              onChange={(e) => setIdle(Number(e.target.value) || 15)} />
          </label>
          <button className="btn-ghost" disabled={idle === s.idleMinutes || save.isPending}>{t('Save')}</button>
        </form>
      ) : <p className="mt-3 text-xs text-stone-500">{t('Only a super administrator can change these settings.')}</p>}
    </section>
  );
}

/**
 * First card of an environment's Database page: opens the database manager in a new tab, already signed in to this
 * environment's database only. A super administrator also installs a manager from here, without looking for the
 * server's page; everyone else is told why there is nothing to open.
 */
export function DbManagerCard({ envId }: { envId: number }) {
  const me = useMe();
  const toast = useToast();
  const owner = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['env', envId, 'db-manager'], queryFn: () => get(`/environments/${envId}/database/manager`) });
  const all = useQuery({
    queryKey: ['db-tools'], queryFn: () => get('/db-tools'), enabled: owner,
    refetchInterval: (query) => (query.state.data?.tools as Tool[] | undefined)?.some((x) => x.state === 'installing') ? 2000 : false,
  });
  // A download that ends changes what this site is offered.
  const states = ((all.data?.tools ?? []) as Tool[]).map((x) => `${x.id}:${x.state}`).join();
  useEffect(() => { if (states) queryClient.invalidateQueries({ queryKey: ['env', envId, 'db-manager'] }); }, [states, envId]);
  const install = useMutation({
    mutationFn: (id: ToolId) => {
      const s: Settings = all.data.settings;
      return api('PUT', '/db-tools', { ...s, enabled: [...s.enabled.filter((x) => x !== id), id], default: s.enabled.length ? s.default : id });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['db-tools'] }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  const open = useMutation({
    mutationFn: (tool: string) => api('POST', `/environments/${envId}/database/manager`, { tool }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return q.error ? <Loading error={q.error} /> : null;
  const { reason } = q.data;
  const tools: { id: string; label: string }[] = q.data.available ? q.data.tools : [];
  const go = (tool: string) => {
    // The tab is opened right away (popup blockers), then sent to the session once the panel has made it.
    const w = window.open('about:blank', '_blank');
    open.mutate(tool, {
      onSuccess: (r: any) => { if (w) { w.opener = null; w.location.href = r.url; } else window.location.assign(r.url); },
      onError: () => w?.close(),
    });
  };
  const sorted = [...tools].sort((a, b) => Number(b.id === q.data.default) - Number(a.id === q.data.default));
  const missing = owner && reason !== 'remote_server' ? ((all.data?.tools ?? []) as Tool[]).filter((x) => x.state !== 'installed') : [];
  return (
    <section className="card p-4" aria-labelledby="db-manager-title">
      <h3 id="db-manager-title" className="text-sm font-semibold">{t('See and edit the data')}</h3>
      {sorted.length > 0 && <>
        <p className="mt-1 text-sm text-stone-500">{t('Opens in a new tab, already signed in to the database of this site only.')}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {sorted.map((x, i) => (
            <button key={x.id} className={i === 0 ? 'btn-primary' : 'btn-ghost'} onClick={() => go(x.id)} disabled={open.isPending}>{t('Open {tool}', { tool: x.label })}</button>
          ))}
        </div>
      </>}
      {reason === 'remote_server' && <p className="mt-1 text-sm text-stone-500">{t('The database manager is only available for sites on the main server for now.')}</p>}
      {reason === 'disabled' && (
        <p className="mt-1 text-sm text-stone-500">{owner
          ? t('Choose a tool to install. It is installed once and then serves every site of the server, with no port and no domain opened.')
          : t('No database tool is installed yet. Ask a super administrator or your host to install phpMyAdmin or Adminer.')}</p>
      )}
      {missing.length > 0 && (
        <ul className={`divide-y divide-stone-200 ${sorted.length > 0 ? 'mt-4 border-t border-stone-200' : 'mt-3 rounded-md border border-stone-200 px-3'}`}>
          {missing.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
              <div className="min-w-0 flex-1 basis-64">
                <p className="text-sm font-semibold">{x.label}</p>
                <p className="text-sm text-stone-500">{x.description}</p>
                <p className="mt-0.5 text-xs text-stone-500">{x.engines.join(', ')} · {t('about {n} MB on disk', { n: x.sizeMb })}</p>
                {x.state === 'failed' && x.error && <p className="mt-1 text-xs text-red-700" role="alert">{x.error}</p>}
              </div>
              {x.state === 'installing'
                ? <Status value="installing" />
                : <button className="btn-ghost" disabled={install.isPending} onClick={() => install.mutate(x.id)}>{x.state === 'failed' ? t('Try again') : t('Install {tool}', { tool: x.label })}</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
