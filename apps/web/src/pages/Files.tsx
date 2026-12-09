import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Folder } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtDate, Loading, Modal, useToast } from '../components/ui';
import { t } from '../i18n';

const size = (n: number) => (n < 1024 ? `${n} o` : n < 1048576 ? `${(n / 1024).toFixed(1)} Ko` : `${(n / 1048576).toFixed(1)} Mo`);
const join = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const MAX_UPLOAD = 20 * 1024 * 1024;

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function FileManager({ envId }: { envId: number }) {
  const [params, setParams] = useSearchParams();
  const dir = params.get('path') || '/';
  const go = (p: string) => setParams(p === '/' ? {} : { path: p });
  const toast = useToast();
  const key = ['env', envId, 'files', dir];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/environments/${envId}/files?path=${encodeURIComponent(dir)}`) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['env', envId, 'files'] });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [prompting, setPrompting] = useState<null | { kind: 'mkdir' | 'newfile' | 'rename'; from?: string; value: string }>(null);
  const [uploads, setUploads] = useState<string[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => setSelected(new Set()), [dir]);

  const onErr = (e: any) => toast(e.message, 'error');
  const del = useMutation({ mutationFn: (paths: string[]) => post(`/environments/${envId}/files/delete`, { paths }), onSuccess: (r: any) => { toast(t('{deleted} item(s) deleted', { deleted: r.deleted })); setSelected(new Set()); refresh(); }, onError: onErr });
  const promptAction = useMutation({
    mutationFn: async () => {
      const p = prompting!; const name = p.value.trim();
      if (!name || name.includes('/')) throw new Error('Nom invalide');
      if (p.kind === 'mkdir') return post(`/environments/${envId}/files/mkdir`, { path: join(dir, name) });
      if (p.kind === 'newfile') return api('PUT', `/environments/${envId}/files/content`, { path: join(dir, name), content: '' });
      return post(`/environments/${envId}/files/rename`, { from: p.from, to: join(dir, name) });
    },
    onSuccess: () => { const p = prompting!; setPrompting(null); refresh(); if (p.kind === 'newfile') setEditing(join(dir, p.value.trim())); },
  });

  async function upload(files: FileList | File[]) {
    for (const f of Array.from(files)) {
      if (f.size > MAX_UPLOAD) { toast(t('{name}: over 20 MB, use SFTP', { name: f.name }), 'error'); continue; }
      setUploads((u) => [...u, f.name]);
      try {
        const body = { dir, name: f.name, dataBase64: await toBase64(f) };
        try { await post(`/environments/${envId}/files/upload`, body); }
        catch (e: any) {
          if (e.status !== 409 || !confirm(t('{name} already exists. Replace it?', { name: f.name }))) throw e;
          await post(`/environments/${envId}/files/upload`, { ...body, overwrite: true });
        }
      } catch (e: any) { toast(`${f.name} : ${e.message}`, 'error'); }
      finally { setUploads((u) => u.filter((n) => n !== f.name)); }
    }
    refresh();
  }

  const crumbs = dir === '/' ? [] : dir.slice(1).split('/');
  const entries: any[] = q.data?.entries ?? [];
  const toggle = (p: string) => setSelected((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });

  return (
    <div className="space-y-3"
      onDragOver={(e) => { e.preventDefault(); }}
      onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files.length) upload(e.dataTransfer.files); }}>
      {q.data?.mode === 'git' && <p className="rounded bg-amber-50 p-2 text-xs text-amber-800 ring-1 ring-amber-200">{t('Site in Git mode: files tracked by the repository are replaced at the next deploy. Edit them in the repository instead.')}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav className="flex flex-wrap items-center gap-1 text-sm">
          <button className="text-brand-700 hover:underline" onClick={() => go('/')}>racine</button>
          {crumbs.map((c, i) => (
            <span key={i} className="flex items-center gap-1"><span className="text-stone-400">/</span>
              <button className="text-brand-700 hover:underline" onClick={() => go('/' + crumbs.slice(0, i + 1).join('/'))}>{c}</button></span>
          ))}
        </nav>
        <div className="flex flex-wrap gap-2">
          {selected.size > 0 && <button className="btn-danger" disabled={del.isPending} onClick={() => { if (confirm(t('Delete {size} item(s) for good? Only backups will be able to bring them back.', { size: selected.size }))) del.mutate([...selected]); }}>Supprimer ({selected.size})</button>}
          <button className="btn-ghost" onClick={() => setPrompting({ kind: 'mkdir', value: '' })}>Nouveau dossier</button>
          <button className="btn-ghost" onClick={() => setPrompting({ kind: 'newfile', value: '' })}>Nouveau fichier</button>
          <button className="btn-primary" onClick={() => fileInput.current?.click()}>{t('Upload')}</button>
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) upload(e.target.files); e.target.value = ''; }} />
        </div>
      </div>
      {uploads.length > 0 && <p className="text-xs text-stone-500">Envoi en cours : {uploads.join(', ')}…</p>}
      <ErrorBox error={q.error} />
      {!q.data ? (q.isLoading ? <Loading /> : null) : entries.length === 0 ? <Empty>{t('Empty folder. Drop files here to upload them.')}</Empty> : (
        <div className="card overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th w-8" /><th className="th">{t('Name')}</th><th className="th text-right">Taille</th><th className="th">{t('Modified')}</th><th className="th" /></tr></thead>
          <tbody>
            {dir !== '/' && <tr><td className="td" /><td className="td" colSpan={4}><button className="text-sm text-brand-700 hover:underline" onClick={() => go(dir.slice(0, dir.lastIndexOf('/')) || '/')}>.. (dossier parent)</button></td></tr>}
            {entries.map((f) => {
              const p = join(dir, f.name);
              return (
                <tr key={f.name} className={selected.has(p) ? 'bg-brand-50/50' : ''}>
                  <td className="td"><input type="checkbox" aria-label={t('Select {name}', { name: f.name })} checked={selected.has(p)} onChange={() => toggle(p)} /></td>
                  <td className="td">
                    {f.type === 'dir'
                      ? <button className="font-medium text-brand-700 hover:underline" onClick={() => go(p)}><Folder aria-hidden className="mr-1 inline h-4 w-4 align-[-3px]" />{f.name}</button>
                      : <button className="text-left hover:underline" onClick={() => setEditing(p)}>{f.name}</button>}
                  </td>
                  <td className="td text-right text-xs tabular-nums text-stone-500">{f.type === 'file' ? size(f.size) : ''}</td>
                  <td className="td text-xs text-stone-500">{fmtDate(f.mtime)}</td>
                  <td className="td whitespace-nowrap text-right text-xs">
                    {f.type === 'file' && <a className="mr-3 text-brand-700 hover:underline" href={`/api/environments/${envId}/files/download?path=${encodeURIComponent(p)}`}>{t('Download')}</a>}
                    <button className="mr-3 text-stone-600 hover:underline" onClick={() => setPrompting({ kind: 'rename', from: p, value: f.name })}>Renommer</button>
                    <button className="text-red-700 hover:underline" onClick={() => { if (confirm(t('Delete {name}{value}?', { name: f.name, value: f.type === 'dir' ? ' et tout son contenu' : '' }))) del.mutate([p]); }}>{t('Delete')}</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      )}
      <Modal open={!!prompting} onClose={() => setPrompting(null)} title={prompting?.kind === 'mkdir' ? 'Nouveau dossier' : prompting?.kind === 'newfile' ? 'Nouveau fichier' : 'Renommer'}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); promptAction.mutate(); }}>
          <div><label className="label">{t('Name')}</label><input className="input" autoFocus value={prompting?.value ?? ''} onChange={(e) => setPrompting((p) => p && { ...p, value: e.target.value })} /></div>
          <ErrorBox error={promptAction.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setPrompting(null)}>{t('Cancel')}</button><button className="btn-primary" disabled={promptAction.isPending}>{t('Confirm')}</button></div>
        </form>
      </Modal>
      {editing && <Editor envId={envId} path={editing} onClose={() => { setEditing(null); refresh(); }} />}
    </div>
  );
}

function Editor({ envId, path, onClose }: { envId: number; path: string; onClose: () => void }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'file', path], queryFn: () => get(`/environments/${envId}/files/content?path=${encodeURIComponent(path)}`), staleTime: 0, gcTime: 0 });
  const [text, setText] = useState<string | null>(null);
  const [mtime, setMtime] = useState<string | undefined>();
  useEffect(() => { if (q.data?.editable) { setText(q.data.content); setMtime(q.data.mtime); } }, [q.data]);
  const dirty = q.data?.editable && text !== null && text !== q.data.content;
  const save = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/files/content`, { path, content: text, expectedMtime: mtime }),
    onSuccess: (r: any) => { setMtime(r.mtime); queryClient.setQueryData(['env', envId, 'file', path], { ...q.data, content: text, mtime: r.mtime }); toast(t('File saved')); },
  });
  const close = () => { if (!dirty || confirm(t('Close without saving the changes?'))) onClose(); };
  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-surface" onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); if (dirty) save.mutate(); } if (e.key === 'Escape') close(); }}>
      <div className="flex items-center justify-between border-b border-stone-200 px-4 py-2">
        <div className="font-mono text-sm">{path}{dirty && <span className="ml-2 text-amber-600">{t('● modified')}</span>}</div>
        <div className="flex items-center gap-2">
          <span className="hidden text-xs text-stone-400 md:inline">{t('Ctrl+S to save · Esc to close')}</span>
          <a className="btn-ghost" href={`/api/environments/${envId}/files/download?path=${encodeURIComponent(path)}`}>{t('Download')}</a>
          <button className="btn-ghost" onClick={close}>{t('Close')}</button>
          {q.data?.editable && <button className="btn-primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>{save.isPending ? 'Enregistrement…' : t('Save')}</button>}
        </div>
      </div>
      {save.error && <div className="px-4 pt-2"><ErrorBox error={save.error} /></div>}
      {!q.data ? <Loading error={q.error} /> : !q.data.editable ? <div className="p-6 text-sm text-stone-600">{q.data.reason}</div> : (
        <textarea className="flex-1 resize-none p-4 font-mono text-[13px] leading-5 outline-none" spellCheck={false} value={text ?? ''} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Tab') { e.preventDefault(); const t = e.currentTarget, s = t.selectionStart; setText(t.value.slice(0, s) + '  ' + t.value.slice(t.selectionEnd)); requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = s + 2; }); } }} aria-label={t('Contents of {path}', { path })} />
      )}
    </div>
  );
}
