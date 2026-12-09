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
  const restore = useMutation({
    mutationFn: (p: string) => post(`/backups/${backupId}/restore-path`, { path: p }),
    onSuccess: () => toast(t('Restore started: the current state is backed up first')), onError: (e: any) => toast(e.message, 'error'),
  });
  const join = (name: string) => (path === '/' ? `/${name}` : `${path}/${name}`);
  const crumbs = path.split('/').filter(Boolean);
  return (
    <Modal open={backupId != null} onClose={() => { setPath('/'); onClose(); }} title={t('Backup #{value} contents', { value: backupId ?? '' })}>
      <nav aria-label="Dossier" className="mb-2 flex flex-wrap gap-1 text-sm">
        <button className="text-brand-700 hover:underline" onClick={() => setPath('/')}>racine</button>
        {crumbs.map((c, i) => <span key={i}>/ <button className="text-brand-700 hover:underline" onClick={() => setPath('/' + crumbs.slice(0, i + 1).join('/'))}>{c}</button></span>)}
      </nav>
      {!q.data ? <Loading error={q.error} /> : (
        <ul className="max-h-96 divide-y divide-stone-100 overflow-y-auto">
          {q.data.entries.length === 0 && <li className="py-2 text-sm text-stone-500">Dossier vide.</li>}
          {q.data.entries.map((e: any) => (
            <li key={e.name} className="flex items-center gap-2 py-1.5 text-sm">
              {e.type === 'dir' ? <Folder className="h-4 w-4 text-stone-400" /> : <File className="h-4 w-4 text-stone-400" />}
              {e.type === 'dir' ? <button className="flex-1 truncate text-left hover:underline" onClick={() => setPath(join(e.name))}>{e.name}</button> : <span className="flex-1 truncate">{e.name}</span>}
              <span className="text-xs tabular-nums text-stone-500">{e.type === 'file' ? fmtBytes(e.size) : ''}</span>
              {canRestore && <button className="btn-ghost" disabled={restore.isPending} onClick={() => { if (confirm(t('Put {value} back as it was in this backup? The rest of the site is not touched; the current state is backed up first.', { value: join(e.name) }))) restore.mutate(join(e.name)); }}>Restaurer</button>}
            </li>
          ))}
        </ul>
      )}
      <ErrorBox error={restore.error} />
    </Modal>
  );
}
