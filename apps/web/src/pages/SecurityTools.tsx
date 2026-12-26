import { useMutation, useQuery } from '@tanstack/react-query';
import { get, post, queryClient } from '../api';
import { useToast } from '../components/ui';
import { t } from '../i18n';

const TOOLS: Record<string, { name: string; about: string }> = {
  clamav: { name: 'ClamAV', about: t('Antivirus for the sites\' files. No resident scanner: memory is used only during a scan (about 1 GB).') },
  crowdsec: { name: 'CrowdSec', about: t('Detects attacks (SSH, sites through the proxy) and shares blocklists. About 100 MB of memory.') },
  'crowdsec-firewall-bouncer': { name: t('CrowdSec firewall'), about: t('Blocks the addresses CrowdSec flags in the firewall, for SSH and the sites alike.') },
  fail2ban: { name: 'fail2ban', about: t('Bans addresses after repeated failed SSH logins. Redundant with CrowdSec: one of the two is enough.') },
  'security-updates': { name: t('Security updates'), about: t('Installs the system\'s security fixes automatically each day.') },
};
const ACTION: Record<string, string> = { install: t('installation'), uninstall: t('removal'), enable: t('activation'), disable: t('deactivation') };

/** Security tools of one server: state for the staff, changes for the platform owner. */
export function SecurityTools({ serverId, canEdit }: { serverId: number; canEdit: boolean }) {
  const toast = useToast();
  const key = ['servers', serverId, 'security-tools'];
  const q = useQuery({
    queryKey: key, queryFn: () => get(`/servers/${serverId}/security-tools`),
    refetchInterval: (query) => ((query.state.data as any)?.operations?.some((o: any) => ['queued', 'running'].includes(o.status)) ? 4_000 : 60_000),
  });
  const act = useMutation({
    mutationFn: ({ tool, action }: { tool: string; action: string }) => post(`/servers/${serverId}/security-tools/${tool}`, { action }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data) return null;
  const d = q.data;
  const lastOp = (tool: string) => d.operations.find((o: any) => o.tool === tool);
  const run = (tool: string, action: string) => {
    if (action === 'uninstall' && !confirm(t('Remove {name} from this server?', { name: TOOLS[tool].name }))) return;
    act.mutate({ tool, action });
  };
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="security-tools">
      <h3 id="security-tools" className="font-semibold">{t('Security tools')}</h3>
      <p className="mb-3 mt-0.5 text-stone-600">{t('Installed on this server only. Changes go through the system\'s package manager and take a few minutes.')}</p>
      {!d.available ? <p className="text-stone-500">{d.error}</p> : (
        <ul className="divide-y divide-stone-100">
          {d.tools.map((x: any) => {
            const op = lastOp(x.id);
            const busy = op && ['queued', 'running'].includes(op.status);
            const missing = x.requires && !d.tools.find((y: any) => y.id === x.requires)?.installed;
            return (
              <li key={x.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                <div className="min-w-0 max-w-xl">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{TOOLS[x.id]?.name ?? x.id}</span>
                    <span className={`rounded px-1.5 py-0.5 text-xs ${!x.installed ? 'bg-stone-100 text-stone-600' : x.active ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800'}`}>
                      {!x.installed ? t('not installed') : x.active ? t('switched on') : t('switched off')}
                    </span>
                    {x.id === 'clamav' && !x.installed && <span className={`rounded px-1.5 py-0.5 text-xs ${x.active ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-800'}`}>{x.active ? t('scans through a temporary container') : t('scans switched off')}</span>}
                    {x.version && <span className="font-mono text-xs text-stone-400">{x.version}</span>}
                  </div>
                  <p className="mt-0.5 text-xs text-stone-500">{TOOLS[x.id]?.about}{x.detail === 'no signatures yet' && ` · ${t('no signatures yet')}`}</p>
                  {busy && <p className="mt-1 text-xs text-brand-700">{t('{action} under way…', { action: ACTION[op.action] })}</p>}
                  {!busy && op?.status === 'failed' && <p className="mt-1 line-clamp-3 break-words text-xs text-red-700" title={op.error}>{t('Last {action} failed: {error}', { action: ACTION[op.action], error: op.error })}</p>}
                </div>
                {canEdit && (
                  <div className="flex shrink-0 gap-2">
                    {!x.installed ? (
                      <>
                        {x.id === 'clamav' && <button className="btn-ghost" disabled={busy || act.isPending} onClick={() => run(x.id, x.active ? 'disable' : 'enable')}>{x.active ? t('Switch off') : t('Switch on')}</button>}
                        <button className="btn-primary" disabled={busy || act.isPending || missing} title={missing ? t('Install CrowdSec first') : undefined} onClick={() => run(x.id, 'install')}>{t('Install')}</button>
                      </>
                    ) : (<>
                      <button className="btn-ghost" disabled={busy || act.isPending} onClick={() => run(x.id, x.active ? 'disable' : 'enable')}>{x.active ? t('Switch off') : t('Switch on')}</button>
                      <button className="btn-ghost text-red-700" disabled={busy || act.isPending} onClick={() => run(x.id, 'uninstall')}>{t('Uninstall')}</button>
                    </>)}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
