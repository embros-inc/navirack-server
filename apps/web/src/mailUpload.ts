/**
 * Sends a cPanel backup in pieces. It lives outside the page: the transfer goes on while the person visits the rest of
 * the panel, waits and tries again when the connection drops, and resumes where the server stopped.
 */
import { useSyncExternalStore } from 'react';
import { queryClient } from './api';
import { t } from './i18n';

interface Upload { sent: number; total: number; error: string | null; waiting: boolean }
const uploads = new Map<number, Upload>();
const listeners = new Set<() => void>();
const set = (id: number, u: Upload | null) => { if (u) uploads.set(id, u); else uploads.delete(id); listeners.forEach((l) => l()); };
export const useUpload = (id: number) => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => uploads.get(id));

const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
const RETRY_S = [2, 5, 10, 30, 60];

export async function sendBackup(id: number, file: File, from: number, pieceBytes: number) {
  if (uploads.get(id) && !uploads.get(id)!.error) return;
  let sent = from, tries = 0;
  const state = (o: Partial<Upload> = {}) => set(id, { sent, total: file.size, error: null, waiting: false, ...o });
  state();
  window.addEventListener('beforeunload', warn);
  try {
    while (sent < file.size) {
      let r: Response | null = null;
      try {
        r = await fetch(`/api/mail/migrations/${id}/chunk?offset=${sent}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: file.slice(sent, sent + pieceBytes) });
      } catch { /* connection lost: tried again below */ }
      const body = r ? await r.json().catch(() => null) : null;
      if (r?.ok) { sent = body.received; tries = 0; state(); continue; }
      const at = Number(body?.details?.received);
      if (r?.status === 409 && Number.isFinite(at) && at !== sent) { sent = at; state(); continue; } // the last piece did arrive
      const again = !r || r.status >= 500 || r.status === 429 || r.status === 409;
      if (!again || tries >= 40) { state({ error: body?.error ?? t('The transfer stopped: choose the file again to resume it') }); return; }
      state({ waiting: true });
      await new Promise((ok) => setTimeout(ok, RETRY_S[Math.min(tries++, RETRY_S.length - 1)] * 1000));
    }
    set(id, null);
  } finally {
    window.removeEventListener('beforeunload', warn);
    void queryClient.invalidateQueries({ queryKey: ['mail-migration', id] });
  }
}
