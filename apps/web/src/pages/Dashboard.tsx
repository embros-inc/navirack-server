import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import { Empty, fmtDate, Loading, PageHeader, Status } from '../components/ui';
import { isStaff, useMe } from '../me';

export function DashboardPage() {
  const me = useMe();
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => get('/dashboard') });
  if (!q.data) return <Loading />;
  const byStatus = Object.fromEntries(q.data.environments.map((e: any) => [e.status, e.n]));
  const tiles = [
    ['Sites', q.data.sites],
    ['En ligne', byStatus.running ?? 0],
    ['Arrêtés / en veille', (byStatus.stopped ?? 0) + (byStatus.sleeping ?? 0)],
    ['En erreur', byStatus.error ?? 0],
    ...(isStaff(me) ? [['Clients', q.data.clients]] : []),
  ];
  return (
    <>
      <PageHeader title={`Bonjour ${me.name.split(' ')[0]}`} subtitle="Vue d'ensemble, mise à jour en direct." />
      <div className="mb-8 grid grid-cols-2 gap-3 md:grid-cols-5">
        {tiles.map(([label, n]) => (
          <div key={label as string} className="card p-4">
            <div className="text-xs text-stone-500">{label}</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{n}</div>
          </div>
        ))}
      </div>
      <h2 className="mb-2 text-sm font-semibold">Derniers déploiements</h2>
      {q.data.recentDeployments.length === 0 ? <Empty>Aucun déploiement pour l'instant.</Empty> : (
        <div className="card overflow-hidden">
          <table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Site</th><th className="th">Environnement</th><th className="th">#</th><th className="th">Statut</th><th className="th">Date</th></tr></thead>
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
