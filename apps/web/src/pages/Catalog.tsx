import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import { Loading, PageHeader, Status } from '../components/ui';

export function CatalogPage() {
  const q = useQuery({ queryKey: ['catalog'], queryFn: () => get('/catalog') });
  if (!q.data) return <Loading />;
  return (
    <>
      <PageHeader title="Catalogue des runtimes" subtitle="Règle N, N-1, N-2 : les trois dernières branches sont gérées ; les autres passent en héritage puis en fin de vie, sans coupure." />
      <div className="space-y-6">
        {q.data.map((p: any) => (
          <section key={p.id} className="card p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">{p.name} <span className="ml-2 text-xs font-normal text-stone-500">niveau {p.tier === 'managed' ? 'géré' : 'standard'} · modes {p.modes.join(', ')}</span></h2>
              <div className="text-xs text-stone-500">Variantes : {p.variants.map((v: any) => v.label).join(' · ')}</div>
            </div>
            <table className="w-full">
              <thead><tr><th className="th">Branche</th><th className="th">Statut</th><th className="th">Dernier correctif</th><th className="th">Sortie</th><th className="th">Fin de support</th><th className="th" /></tr></thead>
              <tbody>{p.branches.map((b: any) => (
                <tr key={b.branch}>
                  <td className="td font-medium">{b.branch}</td><td className="td"><Status value={b.status} /></td>
                  <td className="td font-mono text-xs">{b.latest_patch ?? 'à synchroniser'}</td><td className="td text-stone-500">{b.released_at ?? '—'}</td><td className="td text-stone-500">{b.eol_at ?? '—'}</td>
                  <td className="td text-xs">{b.isDefault && <span className="rounded bg-brand-50 px-1.5 py-0.5 text-brand-700">par défaut</span>} {b.isNew && <span className="rounded bg-sky-50 px-1.5 py-0.5 text-sky-700">nouvelle</span>}</td>
                </tr>
              ))}</tbody>
            </table>
            {p.extensions && <p className="mt-3 text-xs text-stone-500">Extensions installées dans l'image ({p.extensions.installed.length}) : {p.extensions.installed.join(', ')}. Chaque environnement active les siennes sans reconstruction.</p>}
          </section>
        ))}
      </div>
    </>
  );
}
