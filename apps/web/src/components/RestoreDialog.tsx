import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { get, post } from '../api';
import { ErrorBox, fmtDate, Loading, Modal } from './ui';
import { t } from '../i18n';

type Scope = 'all' | 'files' | 'database';

/**
 * Restore a backup, whole or in part: the files only, the database only, or some of its tables. Whatever is chosen,
 * the current state is backed up first and the restore can be undone for 7 days (same part).
 */
export function RestoreDialog({ backup, hasDatabase, onClose, onStarted }: { backup: { id: number; created_at: string } | null; hasDatabase: boolean; onClose: () => void; onStarted: () => void }) {
  const [scope, setScope] = useState<Scope>('all');
  const [pick, setPick] = useState(false);
  const [tables, setTables] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const list = useQuery<{ tables: string[] }>({ queryKey: ['backup-tables', backup?.id], queryFn: () => get(`/backups/${backup!.id}/tables`), enabled: !!backup && scope === 'database' && pick });
  const close = () => { setScope('all'); setPick(false); setTables([]); setFilter(''); onClose(); };
  const run = useMutation({
    mutationFn: () => post(`/backups/${backup!.id}/restore`, { scope, tables: scope === 'database' && pick ? tables : [] }),
    onSuccess: () => { onStarted(); close(); },
  });
  const options: { k: Scope; title: string; text: string; off?: boolean }[] = [
    { k: 'all', title: t('The whole site'), text: t('Files and database, as they were in this backup.') },
    { k: 'files', title: t('Files only'), text: t('The database stays as it is now.') },
    { k: 'database', title: t('Database only'), text: t('The files stay as they are now. You can choose some tables.'), off: !hasDatabase },
  ];
  const shown = (list.data?.tables ?? []).filter((x) => x.toLowerCase().includes(filter.toLowerCase()));
  const ready = !(scope === 'database' && pick && tables.length === 0);
  return (
    <Modal open={!!backup} onClose={close} title={t('Restore the backup of {date}', { date: backup ? fmtDate(backup.created_at) : '' })}>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm text-stone-600">{t('What do you want to put back?')}</legend>
        {options.filter((o) => !o.off).map((o) => (
          <label key={o.k} className={`flex cursor-pointer gap-3 rounded-lg border p-3 text-sm ${scope === o.k ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
            <input type="radio" name="restore-scope" className="mt-1" checked={scope === o.k} onChange={() => setScope(o.k)} />
            <span><b className="block">{o.title}</b><span className="text-stone-600">{o.text}</span></span>
          </label>
        ))}
      </fieldset>
      {scope === 'database' && (
        <div className="mt-3 space-y-2 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={pick} onChange={(e) => setPick(e.target.checked)} />{t('Only some tables (developers)')}</label>
          {pick && (!list.data ? <Loading error={list.error} /> : (
            <div className="rounded-lg border border-stone-200 p-2">
              <input className="input mb-2" placeholder={t('Filter the tables…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
              <ul className="max-h-56 overflow-y-auto">
                {shown.map((x) => (
                  <li key={x}><label className="flex items-center gap-2 py-0.5 font-mono text-xs">
                    <input type="checkbox" checked={tables.includes(x)} onChange={(e) => setTables(e.target.checked ? [...tables, x] : tables.filter((y) => y !== x))} />{x}
                  </label></li>
                ))}
                {shown.length === 0 && <li className="py-1 text-xs text-stone-500">{t('No table.')}</li>}
              </ul>
              <p className="mt-1 text-xs text-stone-500">{t('{n} table(s) chosen. The others, the views and the stored procedures are not touched.', { n: tables.length })}</p>
            </div>
          ))}
        </div>
      )}
      <p className="mt-3 text-xs text-stone-500">{t('The current state is backed up first; you can go back to it for 7 days.')}</p>
      <ErrorBox error={run.error} />
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn-ghost" onClick={close}>{t('Cancel')}</button>
        <button className="btn-primary" disabled={!ready || run.isPending} onClick={() => run.mutate()}>{run.isPending ? t('Starting…') : t('Restore')}</button>
      </div>
    </Modal>
  );
}
