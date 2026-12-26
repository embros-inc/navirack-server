/**
 * Keeps an open page in step with the panel that serves it. After an update, the page loaded before it still runs: it
 * shows the former interface, and the files of the pages it has not opened yet are gone. Every answer of the panel names
 * the interface it serves (x-navirack-ui); when it is no longer the one running here, the page reloads by itself, unless
 * something would be lost: then it says so, and reloads at the next change of page.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { useLocation } from 'react-router';
import { queryClient } from './api';
import { t } from './i18n';
import { onServedUi, servedUi } from './served-ui';

/** Entry file of the interface running in this page; undefined with the development server. */
const running = document.querySelector<HTMLScriptElement>('script[type=module][src*="/assets/"]')?.src.split('/').pop();
const outdated = () => { const s = servedUi(); return !!running && !!s && s !== running; };
export const useOutdated = () => useSyncExternalStore(onServedUi, outdated);

const RELOADED = 'navirack-reloaded';
/** Reloads on the new interface. By itself, once a minute at most: a cache in between may still serve the former page. */
export async function reloadPanel(asked = false) {
  if (!asked) {
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOADED) ?? 0) < 60_000) return;
      sessionStorage.setItem(RELOADED, String(Date.now()));
    } catch { /* storage refused by the browser */ }
  }
  await fetch(window.location.href, { cache: 'reload' }).catch(() => undefined); // refreshes the browser's copy of the page
  window.location.reload();
}

// What a reload would lose on the page in view: something typed, or the answer to an action (a password shown once, an open terminal).
let typed = false, acted = false;
document.addEventListener('input', (e) => { if (!(e.target as Element | null)?.closest?.('[data-update-run]')) typed = true; }, true);
queryClient.getMutationCache().subscribe((e) => { if (e.type === 'added') acted = true; });

/** The update started from this page is over: show the new interface, unless something was being typed behind it. */
export const reloadAfterUpdate = () => { if (outdated() && !typed) void reloadPanel(); };

export function FreshPanel() {
  const { pathname } = useLocation();
  const old = useOutdated();
  const seen = useRef(pathname);
  useEffect(() => {
    const moved = seen.current !== pathname;
    seen.current = pathname;
    if (moved) { typed = false; acted = false; }
    if (old && !typed && !acted && !document.querySelector('[role=dialog]')) void reloadPanel();
  }, [pathname, old]);
  useEffect(() => {
    // A page of the former version could not be loaded.
    const onError = () => { void reloadPanel(); };
    window.addEventListener('vite:preloadError', onError);
    return () => window.removeEventListener('vite:preloadError', onError);
  }, []);
  // The follow-up of an update reloads by itself once it is over (reloadAfterUpdate), and has its own button.
  if (!old || document.querySelector('[data-update-run]')) return null;
  return (
    <div role="status" className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-xl flex-wrap items-center justify-between gap-3 rounded-lg bg-surface p-4 text-sm text-stone-800 shadow-pop ring-1 ring-stone-200">
      <span className="min-w-0 flex-1">{t('Navirack has been updated. Reload the page to see the new version: finish what you are typing first.')}</span>
      <button className="btn-primary" onClick={() => void reloadPanel(true)}><RefreshCw aria-hidden className="h-4 w-4" />{t('Reload the page')}</button>
    </div>
  );
}
