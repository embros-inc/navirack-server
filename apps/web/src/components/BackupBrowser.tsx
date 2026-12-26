import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { File, Folder } from 'lucide-react';
import { get, post } from '../api';
import { ErrorBox, fmtBytes, Loading, Modal, useToast } from './ui';
import { t } from '../i18n';

/** Browse a backup folder by folder and put back one file or folder (the current state is backed up first). */
export function BackupBrowser({ backupId, canRestore, onClose }: { backupId: number | null; canRestore: boolean; onClose: () => void }) {
  const toast = useToast();
  const [path, setPath] = useState('/');
  const q = useQuery({ queryKey: ['backup-files', backupId, path], queryFn: () => get(`/backups/${backupId}/files?path=${encodeURIComponent(path)}`), enabled: backupId != null });
  const [picked, setPicked] = useState<string[]>([]);
  const restore = useMutation({
    mutationFn: (p: string | string[]) => post(`/backups/${backupId}/restore-path`, Array.isArray(p) ? { paths: p } : { path: p }),
    onSuccess: () => { setPicked([]); toast(t('Restore started: the current state is backed up first')); }, onError: (e: any) => toast(e.message, 'error'),
  });
  const toggle = (p: string, on: boolean) => setPicked(on ? [...picked, p].slice(0, 20) : picked.filter((x) => x !== p));
  const join = (name: string) => (path === '/' ? `/${name}` : `${path}/${name}`);
  const crumbs = path.split('/').filter(Boolean);
  return (
    <Modal open={backupId != null} onClose={() => { setPath('/'); setPicked([]); onClose(); }} title={t('Backup #{value} contents', { value: backupId ?? '' })}>
      <nav aria-label="Dossier" className="mb-2 flex flex-wrap gap-1 text-sm">
        <button className="text-brand-700 hover:underline" onClick={() => setPath('/')}>racine</button>
        {crumbs.map((c, i) => <span key={i}>/ <button className="text-brand-700 hover:underline" onClick={() => setPath('/' + crumbs.slice(0, i + 1).join('/'))}>{c}</button></span>)}
      </nav>
      {!q.data ? <Loading error={q.error} /> : (
        <ul className="max-h-96 divide-y divide-stone-100 overflow-y-auto">
          {q.data.entries.length === 0 && <li className="py-2 text-sm text-stone-500">Dossier vide.</li>}
          {q.data.entries.map((e: any) => (
            <li key={e.name} className="flex items-center gap-2 py-1.5 text-sm">
              {canRestore && <input type="checkbox" aria-label={t('Choose {value}', { value: e.name })} checked={picked.includes(join(e.name))} disabled={!picked.includes(join(e.name)) && picked.length >= 20} onChange={(ev) => toggle(join(e.name), ev.target.checked)} />}
              {e.type === 'dir' ? <Folder className="h-4 w-4 text-stone-400" /> : <File className="h-4 w-4 text-stone-400" />}
              {e.type === 'dir' ? <button className="flex-1 truncate text-left hover:underline" onClick={() => setPath(join(e.name))}>{e.name}</button> : <span className="flex-1 truncate">{e.name}</span>}
              <span className="text-xs tabular-nums text-stone-500">{e.type === 'file' ? fmtBytes(e.size) : ''}</span>
              {canRestore && <button className="btn-ghost" disabled={restore.isPending} onClick={() => { if (confirm(t('Put {value} back as it was in this backup? The rest of the site is not touched; the current state is backed up first.', { value: join(e.name) }))) restore.mutate(join(e.name)); }}>Restaurer</button>}
            </li>
          ))}
        </ul>
      )}
      {canRestore && picked.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-stone-50 p-2 text-sm">
          <span className="min-w-0 truncate text-stone-600" title={picked.join('\n')}>{t('{n} item(s) chosen (20 at most)', { n: picked.length })}</span>
          <span className="flex gap-2">
            <button className="btn-ghost" onClick={() => setPicked([])}>{t('Clear')}</button>
            <button className="btn-primary" disabled={restore.isPending} onClick={() => { if (confirm(t('Put these {n} items back as they were in this backup? The rest of the site is not touched; the current state is backed up first.', { n: picked.length }))) restore.mutate(picked); }}>{t('Restore the selection')}</button>
          </span>
        </div>
      )}
      <ErrorBox error={restore.error} />
    </Modal>
  );
}
