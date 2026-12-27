import { useDeferredValue, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { get } from '../api';
import { DeleteBackupsDialog } from '../components/DeleteBackupsDialog';
import { Empty, fmtBytes, fmtDate, Loading } from '../components/ui';
import { t } from '../i18n';

type Type = 'site' | 'mail' | 'platform';
interface Stored { type: Type; id: number; name: string; client: string | null; kind: string; note: string | null; created_at: string; size_bytes: number | null; added_bytes: number | null; destination: string | null; sites: number | null; held: 'in_use' | 'way_back' | null }

const TYPES: Record<Type, string> = { site: t('Site'), mail: t('Mailbox'), platform: t('Platform') };
const KINDS: Record<string, string> = { manual: t('by hand'), scheduled: t('Scheduled'), 'pre-change': t('Before change'), evidence: t('Evidence (incident)'), platform: t('Platform backup') };
const HELD = { in_use: t('In use'), way_back: t('Restore to confirm') };
const AGES: [string, string][] = [['', t('Any date')], ['7', t('More than 7 days')], ['30', t('More than 30 days')], ['90', t('More than 90 days')]];
const MAX = 500;
const keyOf = (b: Stored) => `${b.type}:${b.id}`;

/** Every copy kept, wherever it is, with their deletion by hand (platform owner). */
export function StoredBackups({ targets }: { targets: { id: number; name: string }[] }) {
  const [f, setF] = useState({ type: '', target: '', age: '', offset: 0 });
  const [find, setFind] = useState('');
  const text = useDeferredValue(find.trim());
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  // To the hour, so that the same choice stays the same request.
  const before = f.age ? new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - Number(f.age) * 86400_000).toISOString() : '';
  const params = new URLSearchParams({ offset: String(f.offset), ...(f.type ? { type: f.type } : {}), ...(f.target ? { target: f.target } : {}), ...(text ? { q: text } : {}), ...(before ? { before } : {}) });
  const q = useQuery<{ total: number; page: number; backups: Stored[] }>({ queryKey: ['stored-backups', params.toString()], queryFn: () => get(`/stored-backups?${params}`), placeholderData: keepPreviousData });
  // A filter changes what is on the screen: nothing stays ticked out of sight.
  const filter = (x: Partial<typeof f>) => { setF({ ...f, offset: 0, ...x }); setChosen(new Set()); };
  if (!q.data) return <Loading error={q.error} />;
  const { backups: rows, total, page } = q.data;
  const free = rows.filter((b) => !b.held);
  const allHere = free.length > 0 && free.every((b) => chosen.has(keyOf(b)));
  const toggle = (list: Stored[], on: boolean) => setChosen((s) => { const n = new Set(s); for (const b of list) if (on) n.add(keyOf(b)); else n.delete(keyOf(b)); return n; });
  const idsOf = (type: Type) => [...chosen].filter((k) => k.startsWith(`${type}:`)).map((k) => Number(k.split(':')[1]));
  const filtered = !!(f.type || f.target || f.age || text);
  return (
    <section aria-labelledby="stored-title">
      <h2 id="stored-title" className="font-semibold">{t('Stored backups')}</h2>
      <p className="mb-3 mt-0.5 max-w-prose text-sm text-stone-600">{t('Old copies already go by themselves (Settings). Here you delete the ones you choose, at once, after a confirmation by e-mail or two-factor authentication.')}</p>
      <div className="mb-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div><label className="label" htmlFor="sb-find">{t('Find')}</label><input id="sb-find" type="search" className="input" placeholder={t('Site, address or customer')} value={find} onChange={(e) => { setFind(e.target.value); filter({}); }} /></div>
        <div><label className="label" htmlFor="sb-type">{t('Type')}</label>
          <select id="sb-type" className="input" value={f.type} onChange={(e) => filter({ type: e.target.value })}><option value="">{t('All')}</option>{Object.entries(TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
        <div><label className="label" htmlFor="sb-target">{t('Destination')}</label>
          <select id="sb-target" className="input" value={f.target} onChange={(e) => filter({ target: e.target.value })}><option value="">{t('All')}</option><option value="0">{t('Server disk')}</option>{targets.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
        <div><label className="label" htmlFor="sb-age">{t('Date')}</label>
          <select id="sb-age" className="input" value={f.age} onChange={(e) => filter({ age: e.target.value })}>{AGES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
      </div>
      {rows.length === 0 ? <Empty>{filtered ? t('No backup matches.') : t('No backup is stored yet.')}</Empty> : (
        <>
          <div className="sticky top-0 z-10 mb-2 flex min-h-10 flex-wrap items-center justify-between gap-2 bg-stone-50 py-1 text-sm">
            <span className="text-stone-600" role="status">{chosen.size ? t('{n} selected', { n: chosen.size }) : t('{n} backup(s)', { n: total })}{chosen.size > MAX && ` · ${t('{max} at most at a time', { max: MAX })}`}</span>
            <button className="btn-danger" disabled={!chosen.size || chosen.size > MAX} onClick={() => setDeleting(true)}><Trash2 aria-hidden className="h-4 w-4" />{t('Delete the selection')}</button>
          </div>
          <div className="card overflow-x-auto"><table className="w-full text-sm">
            <thead className="bg-stone-50"><tr>
              <th className="th w-8"><input type="checkbox" aria-label={t('Select the whole page')} checked={allHere} disabled={!free.length} onChange={(e) => toggle(free, e.target.checked)} /></th>
              <th className="th">{t('Backup')}</th><th className="th">{t('Date')}</th><th className="th">{t('Size')}</th><th className="th" title={t('What this backup really stored: only the changes since the previous ones')}>{t('Added')}</th><th className="th">{t('Destination')}</th>
            </tr></thead>
            <tbody>{rows.map((b) => {
              const name = b.type !== 'platform' ? b.name : b.kind === 'panel' ? t('Panel') : t('Whole platform ({n} site(s) and the panel)', { n: b.sites ?? 0 });
              return (
                <tr key={keyOf(b)}>
                  <td className="td"><input type="checkbox" aria-label={`${name}, ${fmtDate(b.created_at)}`} disabled={!!b.held} checked={chosen.has(keyOf(b))} onChange={(e) => toggle([b], e.target.checked)} /></td>
                  <td className="td min-w-48"><span className="break-words font-medium">{name}</span>
                    <span className="block text-xs text-stone-500">{[TYPES[b.type], b.client, b.type === 'platform' ? null : KINDS[b.kind] ?? b.kind].filter(Boolean).join(' · ')}</span>
                    {b.held && <span className="block text-xs text-amber-800">{HELD[b.held]}</span>}</td>
                  <td className="td whitespace-nowrap">{fmtDate(b.created_at)}</td>
                  <td className="td whitespace-nowrap tabular-nums">{fmtBytes(b.size_bytes)}</td>
                  <td className="td whitespace-nowrap tabular-nums text-stone-500">{b.added_bytes === null ? '—' : `+${fmtBytes(b.added_bytes)}`}</td>
                  <td className="td">{b.destination ?? t('Server disk')}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
          {total > page && (
            <div className="mt-3 flex items-center justify-between text-sm">
              <button className="btn-ghost" disabled={f.offset === 0} onClick={() => setF({ ...f, offset: Math.max(0, f.offset - page) })}>{t('Previous')}</button>
              <span className="tabular-nums text-stone-500">{f.offset + 1}–{Math.min(total, f.offset + page)} / {total}</span>
              <button className="btn-ghost" disabled={f.offset + page >= total} onClick={() => setF({ ...f, offset: f.offset + page })}>{t('Next')}</button>
            </div>
          )}
          <p className="mt-3 max-w-prose text-xs text-stone-500">{t('Copies share what they have in common: deleting one frees only what no other copy uses, often less than its size.')}</p>
        </>
      )}
      {deleting && <DeleteBackupsDialog choice={{ sites: idsOf('site'), mail: idsOf('mail'), platform: idsOf('platform') }} onClose={() => setDeleting(false)} onDeleted={() => { setChosen(new Set()); setF({ ...f, offset: 0 }); }} />}
    </section>
  );
}
