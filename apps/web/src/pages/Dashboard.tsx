import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import { Empty, fmtDate, Loading, PageHeader, Status } from '../components/ui';
import { isStaff, useMe } from '../me';
import { DownSitesAlert } from './Observability';
import { AlertTriangle, Globe, PauseCircle, PlayCircle, Users } from 'lucide-react';
import { t } from '../i18n';

export function DashboardPage() {
  const me = useMe();
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => get('/dashboard') });
  if (!q.data) return <Loading error={q.error} />;
  const byStatus = Object.fromEntries(q.data.environments.map((e: any) => [e.status, e.n]));
  const tiles: [string, number, any, string, string][] = [
    ['Sites', q.data.sites, Globe, 'bg-shell/8 text-shell', '/sites'],
    ['En ligne', byStatus.running ?? 0, PlayCircle, 'bg-emerald-50 text-emerald-700', '/sites'],
    [t('Stopped / idle'), (byStatus.stopped ?? 0) + (byStatus.sleeping ?? 0), PauseCircle, 'bg-stone-100 text-stone-600', '/sites'],
    ['En erreur', byStatus.error ?? 0, AlertTriangle, (byStatus.error ?? 0) > 0 ? 'bg-red-50 text-red-700' : 'bg-stone-100 text-stone-500', '/sites'],
    ...(isStaff(me) ? [[t('Customers'), q.data.clients, Users, 'bg-shell/8 text-shell', '/clients'] as [string, number, any, string, string]] : []),
  ];
  return (
    <>
      <PageHeader title={`Bonjour ${me.name.split(' ')[0]}`} subtitle={t('Overview, updated live.')} />
      <div className="mb-8 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {tiles.map(([label, n, Icon, tone, to]) => (
          <Link key={label} to={to} className="card group flex items-center gap-3 p-4 transition-colors duration-150 hover:border-line-strong">
            <div className={`grid h-10 w-10 shrink-0 place-items-center rounded-lg ${tone}`}><Icon className="h-5 w-5" /></div>
            <div className="min-w-0">
              <div className="font-display text-2xl font-semibold leading-tight tabular-nums">{n}</div>
              <div className="truncate text-xs text-stone-500">{label}</div>
            </div>
          </Link>
        ))}
      </div>
      <DownSitesAlert />
      {isStaff(me) && <TopConsumers />}
      <h2 className="mb-2 text-sm font-semibold">{t('Latest deploys')}</h2>
      {q.data.recentDeployments.length === 0 ? <Empty>Aucun déploiement pour l'instant.</Empty> : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Site</th><th className="th">Environnement</th><th className="th">#</th><th className="th">{t('Status')}</th><th className="th">{t('Date')}</th></tr></thead>
            <tbody>
              {q.data.recentDeployments.map((d: any) => (
                <tr key={d.id} className="hover:bg-stone-50">
                  <td className="td">{d.site}</td>
                  <td className="td"><Link className="text-brand-700 hover:underline" to={`/environments/${d.environment_id}/deployments/${d.id}`}>{d.environment}</Link></td>
                  <td className="td tabular-nums">#{d.number}</td>
                  <td className="td"><Status task value={d.status} /></td>
                  <td className="td text-stone-500">{fmtDate(d.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function TopConsumers() {
  const q = useQuery({ queryKey: ['usage-top'], queryFn: () => get('/usage/top'), refetchInterval: 60_000 });
  if (!q.data?.length) return null;
  const pct = (a: number, b: number) => Math.round((a / b) * 100);
  return (
    <section className="mb-8">
      <h2 className="mb-2 text-sm font-semibold">{t('Top consumers')}{' '}<span className="font-normal text-stone-500">{t('(last hour)')}</span></h2>
      <div className="card overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">Site</th><th className="th">{t('Customer')}</th><th className="th text-right">Processeur</th><th className="th text-right">{t('Memory')}</th><th className="th text-right">Disque</th></tr></thead>
        <tbody>{q.data.map((u: any) => (
          <tr key={u.environment_id} className="hover:bg-stone-50">
            <td className="td"><Link className="text-brand-700 hover:underline" to={`/environments/${u.environment_id}`}>{u.site} › {u.environment}</Link></td>
            <td className="td text-stone-600">{u.client}</td>
            <td className="td text-right tabular-nums">{Math.round(u.cpu_pct)} %</td>
            <td className="td text-right tabular-nums">{u.mem_mb} Mo <span className="text-xs text-stone-400">({pct(u.mem_mb, u.memory_mb)} %)</span></td>
            <td className={`td text-right tabular-nums ${pct(u.disk_mb, u.disk_limit) >= 90 ? 'font-medium text-red-700' : ''}`}>{u.disk_mb} Mo <span className="text-xs text-stone-400">({pct(u.disk_mb, u.disk_limit)} %)</span></td>
          </tr>
        ))}</tbody>
      </table></div>
    </section>
  );
}
