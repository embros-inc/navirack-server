import { ExportsPanel } from '../components/Exports';
import { AuditChanges, otherDetails } from '../components/AuditChanges';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import { fmtDate, Loading, PageHeader } from '../components/ui';
import { t } from '../i18n';

export function AuditPage() {
  const q = useQuery({ queryKey: ['audit'], queryFn: () => get('/audit'), refetchInterval: 15_000 });
  const [filter, setFilter] = useState('');
  const rows = useMemo(() => (q.data ?? []).filter((e: any) => `${e.action} ${e.actor_email} ${e.client_name} ${e.ip}`.toLowerCase().includes(filter.toLowerCase())), [q.data, filter]);
  return (
    <>
      <PageHeader title="Journal d'audit" subtitle={t('Who did what, when and from where (last 500 events).')} />
      <ExportsPanel />
      <input className="input mb-4 max-w-xs" placeholder="Filtrer (action, utilisateur, client, IP)…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {!q.data ? <Loading error={q.error} /> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">Action</th><th className="th">Utilisateur</th><th className="th">{t('Customer')}</th><th className="th">IP</th><th className="th">{t('Details')}</th></tr></thead>
          <tbody>{rows.map((e: any) => (
            <tr key={e.id}>
              <td className="td whitespace-nowrap text-stone-500">{fmtDate(e.at)}</td>
              <td className="td font-mono text-xs">{e.action}</td>
              <td className="td">{e.actor_email ?? t('system')}{e.impersonator_email && <div className="text-xs text-amber-700">via {e.impersonator_email}</div>}</td>
              <td className="td">{e.client_name ?? '—'}</td>
              <td className="td font-mono text-xs">{e.ip ?? '—'}</td>
              <td className="td max-w-md text-[11px] text-stone-500">
                <div className="truncate font-mono" title={JSON.stringify(Object.fromEntries(otherDetails(e.details)))}>{JSON.stringify(Object.fromEntries(otherDetails(e.details)))}</div>
                <AuditChanges details={e.details} />
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}
