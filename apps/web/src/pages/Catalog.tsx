import { useMutation, useQuery } from '@tanstack/react-query';
import { get, post, queryClient } from '../api';
import { Loading, PageHeader, Status, useToast } from '../components/ui';
import { SoftwareTabs } from '../components/SoftwareTabs';
import { useMe } from '../me';
import { t } from '../i18n';

export function CatalogPage() {
  const q = useQuery({ queryKey: ['catalog'], queryFn: () => get('/catalog') });
  const me = useMe();
  const toast = useToast();
  const sync = useMutation({
    mutationFn: () => post('/catalog/sync'),
    onSuccess: (r: any[]) => { toast(r.map((x) => x.error ? t('{pack}: failed', { pack: x.pack }) : `${x.pack} : ${x.added.length} nouvelle(s)`).join(' · ')); queryClient.invalidateQueries({ queryKey: ['catalog'] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const publish = useMutation({ mutationFn: ({ pack, branch }: any) => post(`/catalog/${pack}/${branch}/publish`), onSuccess: () => { toast(t('Published version')); queryClient.invalidateQueries({ queryKey: ['catalog'] }); } });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title={t('Runtime catalogue')} subtitle={t('N, N-1, N-2 rule: the last three branches are managed; the others move to legacy then end of life, without interruption. A version still used by a site or an app is never removed.')}
        actions={<button className="btn-ghost" disabled={sync.isPending} onClick={() => sync.mutate()}>{sync.isPending ? 'Synchronisation…' : 'Synchroniser (endoflife.date)'}</button>} />
      <SoftwareTabs active="catalog" />
      <div className="space-y-6">
        {q.data.map((p: any) => (
          <section key={p.id} className="card p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">{p.name} <span className="ml-2 text-xs font-normal text-stone-500">niveau {p.tier === 'managed' ? t('managed') : 'standard'} · modes {p.modes.join(', ')}</span></h2>
              <div className="text-xs text-stone-500">Variantes : {p.variants.map((v: any) => v.label).join(' · ')}</div>
            </div>
            <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className="th">Branche</th><th className="th">{t('Status')}</th><th className="th">Dernier correctif</th><th className="th">Sortie</th><th className="th">{t('End of support')}</th><th className="th">{t('Used by')}</th><th className="th" /></tr></thead>
              <tbody>{p.branches.map((b: any) => (
                <tr key={b.branch}>
                  <td className="td font-medium">{b.branch}</td><td className="td"><Status value={b.status} /></td>
                  <td className="td font-mono text-xs">{b.latest_patch ?? t('to sync')}</td><td className="td text-stone-500">{b.released_at ?? '—'}</td><td className="td text-stone-500">{b.eol_at ?? (b.retired ? t('removed from the catalogue') : '—')}</td>
                  <td className="td text-stone-500">{b.inUse ? t('{n} environment(s)', { n: b.inUse }) : '—'}</td>
                  <td className="td text-xs">{b.isDefault && <span className="rounded bg-brand-50 px-1.5 py-0.5 text-brand-700">{t('default')}</span>} {b.isNew && <span className="rounded bg-sky-50 px-1.5 py-0.5 text-sky-700">nouvelle</span>}
                    {b.status === 'candidate' && me.role === 'superadmin' && <button className="btn-primary ml-2" onClick={() => { if (confirm(t('Publish {name} {branch}? It will be offered to sites.', { name: p.name, branch: b.branch }))) publish.mutate({ pack: p.id, branch: b.branch }); }}>Publier</button>}</td>
                </tr>
              ))}</tbody>
            </table></div>
            {p.extensions && <p className="mt-3 text-xs text-stone-500">Extensions installées dans l'image ({p.extensions.installed.length}) : {p.extensions.installed.join(', ')}. Chaque environnement active les siennes sans reconstruction.</p>}
          </section>
        ))}
      </div>
    </>
  );
}
