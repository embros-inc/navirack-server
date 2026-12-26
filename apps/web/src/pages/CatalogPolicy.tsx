/**
 * Settings > Applications: which catalogue applications customers see, and the licences that forbid offering an
 * application as a service (n8n, NocoDB…) until the superadmin confirms the platform's own licence allows it.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { ErrorBox, Loading, useToast } from '../components/ui';
import { t } from '../i18n';

type Policy = { hidden: string[]; offered: Record<string, { by: number; at: string }> };

export function CatalogPolicySettings() {
  const toast = useToast();
  const catalog = useQuery<any>({ queryKey: ['service-catalog'], queryFn: () => get('/service-catalog') });
  const policy = useQuery<Policy>({ queryKey: ['settings', 'catalog-policy'], queryFn: () => get('/settings/catalog-policy') });
  const [hidden, setHidden] = useState<string[]>([]);
  const [offered, setOffered] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  useEffect(() => { if (policy.data) { setHidden(policy.data.hidden); setOffered(Object.keys(policy.data.offered)); } }, [policy.data]);
  const save = useMutation({
    mutationFn: () => api('PUT', '/settings/catalog-policy', { hidden, offered }),
    onSuccess: () => { toast(t('Catalogue choices saved')); queryClient.invalidateQueries({ queryKey: ['settings', 'catalog-policy'] }); queryClient.invalidateQueries({ queryKey: ['service-catalog'] }); },
  });
  const entries: any[] = catalog.data?.services ?? [];
  const shown = useMemo(() => entries.filter((e) => !filter || `${e.name} ${e.category} ${e.license ?? ''}`.toLowerCase().includes(filter.toLowerCase())), [entries, filter]);
  if (!catalog.data || !policy.data) return <Loading error={catalog.error ?? policy.error} />;
  const restricted = entries.filter((e) => !e.resale);
  const toggle = (list: string[], set: (v: string[]) => void, id: string, on: boolean) => set(on ? [...new Set([...list, id])] : list.filter((x) => x !== id));
  return (
    <form className="space-y-6" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <section className="card space-y-3 p-4" aria-labelledby="lic-h">
        <h2 id="lic-h" className="text-sm font-semibold">{t('Licences that forbid resale')}</h2>
        <p className="text-sm text-stone-600">{t('These applications may be used freely, but their licence forbids selling them as a hosted service. Your team can install them; customers can only once you confirm that your own licence allows it (an embed or enterprise licence bought from the publisher).')}</p>
        <ul className="divide-y divide-stone-100">
          {restricted.map((e) => {
            const since = policy.data.offered[e.id];
            return (
              <li key={e.id} className="flex flex-wrap items-start gap-3 py-2.5">
                <label className="flex flex-1 items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5" checked={offered.includes(e.id)} onChange={(ev) => toggle(offered, setOffered, e.id, ev.target.checked)} />
                  <span><span className="font-medium">{e.name}</span> <span className="text-xs text-stone-500">· {e.license}</span>
                    <span className="block text-xs text-stone-600">{t('I confirm that our licence allows offering {name} to our customers.', { name: e.name })}</span>
                    {since && <span className="block text-[11px] text-stone-500">{t('Confirmed on {date}', { date: new Date(since.at).toLocaleDateString('fr-FR') })}</span>}</span>
                </label>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="card p-4" aria-labelledby="vis-h">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 id="vis-h" className="text-sm font-semibold">{t('Shown to customers')} <span className="font-normal text-stone-500">· {entries.length - hidden.length}/{entries.length}</span></h2>
          <input className="input w-full sm:w-56" aria-label={t('Filter')} placeholder={t('Filter')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((e) => (
            <label key={e.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-stone-50">
              <input type="checkbox" checked={!hidden.includes(e.id)} onChange={(ev) => toggle(hidden, setHidden, e.id, !ev.target.checked)} />
              <span className="truncate">{e.name}</span>
            </label>
          ))}
        </div>
        <p className="mt-2 text-xs text-stone-500">{t('A hidden application stays available to your team and keeps running where it is installed.')}</p>
      </section>
      <div><ErrorBox error={save.error} /><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button></div>
    </form>
  );
}
