/**
 * Sends the files of a site to import, in pieces. It lives outside the page: the transfer goes on while the person
 * visits the rest of the panel, waits and tries again when the connection drops, and goes on from the last byte the
 * server has when the same file is chosen again. A piece is read from the disk when its turn comes: a file of several
 * gigabytes never sits in memory.
 */
import { useSyncExternalStore } from 'react';
import { ApiError, post, queryClient } from './api';
import { t } from './i18n';

export type Purpose = 'files' | 'database' | 'sql';
export interface Sending { files: { name: string; size: number }[]; sent: number; total: number; startedAt: number; startedWith: number; waiting: boolean; error: string | null }
export interface Remote { id: string; received: number; size: number; piece_bytes: number }

/** One transfer at a time per use: « 12 » is the site of environment 12, « sql:12 » its database alone. */
export const siteKey = (env: number) => String(env);
export const sqlKey = (env: number) => `sql:${env}`;
const sendings = new Map<string, Sending>();
const stops = new Map<string, AbortController>();
const listeners = new Set<() => void>();
const set = (key: string, s: Sending | null) => { if (s) sendings.set(key, s); else sendings.delete(key); listeners.forEach((l) => l()); };
export const useSending = (key: string) => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => sendings.get(key));

const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
const RETRY_S = [2, 5, 10, 30, 60];
/** Tries for about half an hour, long enough for a line to come back. */
const MAX_TRIES = 40;

const pause = (s: number, signal: AbortSignal) => new Promise<void>((ok) => {
  const id = setTimeout(ok, s * 1000);
  signal.addEventListener('abort', () => { clearTimeout(id); ok(); }, { once: true });
});

export function stopSending(key: string) { stops.get(key)?.abort(); set(key, null); }

/** Sends the files, then starts the import. Resolves once it is started; a failure stays readable in useSending. */
export const sendAndImport = (env: number, chosen: { purpose: Purpose; file: File }[], confirm: string) => sendThen(siteKey(env), env, chosen, async (opened) => {
  await post(`/environments/${env}/import`, { files_upload: opened.find((o) => o.purpose === 'files')!.id, database_upload: opened.find((o) => o.purpose === 'database')?.id, confirm });
  await queryClient.invalidateQueries({ queryKey: ['env', env, 'imports'] });
});

/** Sends an export of the database alone, then starts its import. */
export const sendAndLoad = (env: number, file: File, options: object) => sendThen(sqlKey(env), env, [{ purpose: 'sql', file }], async ([sent]) => {
  await post(`/environments/${env}/database/imports`, { upload_id: sent.id, ...options });
  await queryClient.invalidateQueries({ queryKey: ['env', env, 'db-imports'] });
});

async function sendThen(key: string, env: number, chosen: { purpose: Purpose; file: File }[], start: (opened: (Remote & { purpose: Purpose })[]) => Promise<void>): Promise<boolean> {
  if (sendings.get(key) && !sendings.get(key)!.error) return false;
  const stop = new AbortController();
  stops.set(key, stop);
  const state: Sending = { files: chosen.map(({ file }) => ({ name: file.name, size: file.size })), sent: 0, total: chosen.reduce((n, { file }) => n + file.size, 0), startedAt: Date.now(), startedWith: 0, waiting: false, error: null };
  const show = (p: Partial<Sending>) => { Object.assign(state, p); if (!stop.signal.aborted) set(key, { ...state }); };
  show({});
  window.addEventListener('beforeunload', warn);
  try {
    // Opened first: a file the server refuses (type, disk space) is known before anything is sent.
    const opened: (Remote & { file: File; purpose: Purpose })[] = [];
    for (const { purpose, file } of chosen) {
      opened.push({ ...await post<Remote>(`/environments/${env}/uploads`, { purpose, filename: file.name, size: file.size, modified: file.lastModified }), file, purpose });
    }
    let before = 0;
    show({ startedWith: opened.reduce((n, o) => n + o.received, 0) });
    for (const o of opened) {
      await sendOne(env, o, stop.signal, (received, waiting) => show({ sent: before + received, waiting }));
      if (stop.signal.aborted) return false;
      before += o.size;
    }
    await start(opened);
    void queryClient.invalidateQueries({ queryKey: ['activity'] });
    if (!stop.signal.aborted) set(key, null);
    return true;
  } catch (e) {
    show({ error: (e as Error).message, waiting: false });
    return false;
  } finally {
    if (stops.get(key) === stop) stops.delete(key);
    if (!stops.size) window.removeEventListener('beforeunload', warn);
  }
}

async function sendOne(env: number, o: Remote & { file: File }, signal: AbortSignal, show: (received: number, waiting: boolean) => void) {
  let at = o.received, tries = 0;
  show(at, false);
  while (at < o.size && !signal.aborted) {
    let r: Response | null = null;
    try {
      r = await fetch(`/api/environments/${env}/uploads/${o.id}/piece?offset=${at}`, {
        method: 'PUT', credentials: 'same-origin', signal, headers: { 'content-type': 'application/octet-stream' }, body: o.file.slice(at, at + o.piece_bytes) });
    } catch (e) {
      if (signal.aborted) return;
      // The file was moved, renamed or changed since it was chosen: reading it fails, whatever the connection.
      if (!(await o.file.slice(at, at + 1).arrayBuffer().catch(() => null))) throw new Error(t('{name} can no longer be read on this computer: choose it again', { name: o.file.name }));
    }
    const body = r ? await r.json().catch(() => null) : null;
    if (r?.ok && typeof body?.received === 'number') {
      if (body.received === at && ++tries > MAX_TRIES) throw new Error(t('The transfer stopped: choose the file again to resume it'));
      if (body.received !== at) tries = 0;
      at = body.received; show(at, false);
      continue;
    }
    // 507: no room on the server's disk. An answer in 200 that is not the panel's comes from what is in front of it.
    const again = !r || r.ok || (r.status >= 500 && r.status !== 507) || r.status === 429 || r.status === 409;
    if (!again || tries >= MAX_TRIES) throw new ApiError(r?.status ?? 0, body?.error ?? t('The transfer stopped: choose the file again to resume it'));
    show(at, true);
    await pause(RETRY_S[Math.min(tries++, RETRY_S.length - 1)], signal);
  }
}
