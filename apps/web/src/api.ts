import { useEffect, useSyncExternalStore } from 'react';
import { MutationCache, QueryClient, useQueryClient } from '@tanstack/react-query';
import { t } from './i18n';
import { noteServedUi } from './served-ui';

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: any) { super(message); }
}

/** A setting refused because it would erase stored backups: the platform owner may confirm it, in DeleteBackupsDialog. */
export const erases = (e: any): boolean => e?.status === 409 && e.details?.erases !== undefined;

const RESTARTING = new Set([502, 503, 504]);   // the proxy answers for the panel while it restarts (update)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  // A read waits for the panel to come back (about a minute at most); a change is never sent twice.
  const attempts = method === 'GET' ? 30 : 1;
  for (let n = 1; ; n++) {
    let res: Response;
    try {
      res = await fetch(`/api${path}`, {
        method,
        credentials: 'same-origin',
        // A file goes as it is, read from the disk by the browser as it is sent.
        headers: body === undefined ? {} : { 'content-type': body instanceof Blob ? 'application/octet-stream' : 'application/json' },
        body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      });
    } catch {
      res = new Response(null, { status: 503 });   // network error: same as a restarting panel
    }
    if (RESTARTING.has(res.status) && !res.headers.get('x-navirack-version')) {
      setPanelStatus({ unreachable: true });
      if (n < attempts) { await sleep(Math.min(500 * n, 3000)); continue; }
      throw new ApiError(503, t('The panel is restarting (update): try again in a few seconds'));
    }
    setPanelStatus({ unreachable: false });
    noteServedUi(res);
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    // Session expired or revoked: ask to sign in again over the current page, so what was being typed stays there.
    if (res.status === 401 && path !== '/me' && !path.startsWith('/auth/') && !location.pathname.startsWith('/login') && !location.pathname.startsWith('/setup') && !location.pathname.startsWith('/signaler')) {
      setSessionExpired(true);
    }
    if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText, data?.details);
    return data as T;
  }
}

/** Panel reachability as an open page sees it: restarting (update in progress). An updated panel: see fresh.tsx. */
export type PanelStatus = { unreachable: boolean };
let panelStatus: PanelStatus = { unreachable: false };
const statusListeners = new Set<() => void>();
function setPanelStatus(p: Partial<PanelStatus>) {
  const next = { ...panelStatus, ...p };
  if (next.unreachable === panelStatus.unreachable) return;
  panelStatus = next; statusListeners.forEach((l) => l());
}
export const usePanelStatus = () => useSyncExternalStore((l) => { statusListeners.add(l); return () => { statusListeners.delete(l); }; }, () => panelStatus);

let sessionExpired = false;
const expiredListeners = new Set<() => void>();
export function setSessionExpired(v: boolean) {
  if (sessionExpired === v) return;
  sessionExpired = v; expiredListeners.forEach((l) => l());
}
/** True once the API has answered 401 to a signed-in page: the session ended while the page was open. */
export const useSessionExpired = () => useSyncExternalStore((l) => { expiredListeners.add(l); return () => { expiredListeners.delete(l); }; }, () => sessionExpired);

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);

export const queryClient = new QueryClient({
  // An action may start a long operation: the top bar shows it at once, without waiting for its next look.
  mutationCache: new MutationCache({ onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['activity'] }); } }),
  defaultOptions: { queries: { retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2, staleTime: 5_000, refetchOnWindowFocus: true } },
});

type Listener = (e: { type: string; environmentId?: number; deploymentId?: number; data?: any }) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;

/** One shared server-sent events connection; pages subscribe to what they display. */
export function connectLive() {
  if (source) return;
  source = new EventSource('/api/events');
  const dispatch = (ev: MessageEvent) => { const e = JSON.parse(ev.data); listeners.forEach((l) => l(e)); };
  for (const t of ['environment.updated', 'deployment.updated', 'deployment.log', 'backup.updated', 'access.session']) source.addEventListener(t, dispatch);
  // The browser reconnects by itself. Back after a cut, the panel may have been updated: ask which interface it serves.
  let cut = false;
  source.onerror = () => { cut = true; };
  source.onopen = () => { if (cut) { cut = false; fetch('/healthz').then(noteServedUi, () => undefined); } };
}
export function disconnectLive() { source?.close(); source = null; }

export function useLive(fn: Listener, deps: unknown[] = []) {
  useEffect(() => { listeners.add(fn); return () => { listeners.delete(fn); }; }, deps); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Keeps the cached server state fresh: any live event invalidates the queries that depend on it. */
export function useLiveInvalidation() {
  const qc = useQueryClient();
  useLive((e) => {
    if (e.type === 'deployment.log') return; // handled by the log viewer itself
    qc.invalidateQueries({ queryKey: ['dashboard'] });
    qc.invalidateQueries({ queryKey: ['sites'] });
    qc.invalidateQueries({ queryKey: ['activity'] });
    if (e.environmentId) qc.invalidateQueries({ queryKey: ['env', e.environmentId] });
    if (e.deploymentId) qc.invalidateQueries({ queryKey: ['deployment', e.deploymentId] });
    // A finished operation may have left a notification (failed deploy, backup…): refresh the bell.
    if (e.type === 'deployment.updated' || e.type === 'backup.updated') qc.invalidateQueries({ queryKey: ['notifications'] });
  }, [qc]);
}
