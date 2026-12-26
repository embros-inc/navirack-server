import { ExportsPanel } from '../components/Exports';
import { AuditChanges, otherDetails } from '../components/AuditChanges';
import { useState } from 'react';
import { ShowMore, useDebounced, usePages } from '../components/Paged';
import { fmtDate, Loading, PageHeader } from '../components/ui';
import { t } from '../i18n';

export function AuditPage() {
  const [filter, setFilter] = useState('');
  const dq = useDebounced(filter.trim(), 300);
  const q = usePages<any>(['audit'], '/audit', { q: dq, by: 'id', refetchInterval: 15_000 });
  return (
    <>
      <PageHeader title="Journal d'audit" subtitle={t('Who did what, when and from where.')} />
      <ExportsPanel />
      <input className="input mb-4 max-w-xs" aria-label="Filtrer (action, utilisateur, client, IP)" placeholder="Filtrer (action, utilisateur, client, IP)…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {!q.items ? <Loading error={q.error} /> : (<>
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">Action</th><th className="th">Utilisateur</th><th className="th">{t('Customer')}</th><th className="th">IP</th><th className="th">{t('Details')}</th></tr></thead>
          <tbody>{q.items.map((e: any) => (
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
        <ShowMore q={q} />
      </>)}
    </>
  );
}
