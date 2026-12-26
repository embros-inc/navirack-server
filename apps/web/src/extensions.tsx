/**
 * Extension modules in the web app: navigation entries, pages and slots provided by a licensed module.
 * The module's code is never part of this bundle: its URL comes from GET /api/extensions and must be a path of
 * this panel (same origin, /api/extensions/<name>/web/<file>.js); it is loaded with a native dynamic import, so no
 * string is ever evaluated and a strict Content-Security-Policy (script-src 'self') keeps working.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { matchPath, Route, Routes, useLocation } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Building2, CreditCard, Globe, KeyRound, Palette, Plug, Store, Users, type LucideIcon } from 'lucide-react';
import { get } from './api';
import { webExtensionHost, WEB_EXTENSION_API_VERSION, type SlotName, type WebExtension } from './extension-host';
import { t } from './i18n';

export interface ExtensionNav { path: string; label: string; icon: string | null; section: 'main' | 'admin'; group?: string | null }
interface ExtensionInfo { name: string; title: string; version: string; features: string[]; nav: ExtensionNav[]; web: { module: string; styles: string[] } | null }
export interface ExtensionsAnswer { extensions: ExtensionInfo[]; licence?: { state: string; message: string | null; module_present?: boolean } }

export const NAV_ICONS: Record<string, LucideIcon> = { store: Store, palette: Palette, plug: Plug, users: Users, 'credit-card': CreditCard, building: Building2, key: KeyRound, globe: Globe };

const SAFE_URL = /^\/api\/extensions\/[a-z][a-z0-9-]{1,30}\/web\/[A-Za-z0-9._-]+\.(js|css)$/;
const loaded = new Map<string, Promise<WebExtension | null>>();

function addStyles(href: string) {
  if (!SAFE_URL.test(href) || document.querySelector(`link[data-navirack-ext="${href}"]`)) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet'; l.href = href; l.dataset.navirackExt = href;
  document.head.appendChild(l);
}

function load(info: ExtensionInfo): Promise<WebExtension | null> {
  const url = info.web?.module;
  if (!url || !SAFE_URL.test(url) || !url.endsWith('.js')) return Promise.resolve(null);
  let p = loaded.get(url);
  if (!p) {
    info.web!.styles.forEach(addStyles);
    p = import(/* @vite-ignore */ url)
      .then((m) => {
        if (typeof m.default !== 'function') return null;
        const ext = m.default(webExtensionHost, { name: info.name, version: info.version, features: [...(info.features ?? [])] }) as WebExtension;
        return ext && typeof ext === 'object' ? ext : null;
      })
      .catch((e) => { console.error(t('Module {name}: cannot load the interface', { name: info.name }), e); return null; });
    loaded.set(url, p);
  }
  return p;
}

interface Loaded { answer: ExtensionsAnswer | undefined; modules: WebExtension[]; ready: boolean }
const ExtCtx = createContext<Loaded>({ answer: undefined, modules: [], ready: true });

export function ExtensionsProvider({ children }: { children: ReactNode }) {
  const q = useQuery<ExtensionsAnswer>({ queryKey: ['extensions'], queryFn: () => get('/extensions'), staleTime: 5 * 60_000, retry: false });
  const [modules, setModules] = useState<WebExtension[] | null>(null);
  useEffect(() => {
    if (!q.data) return;
    let live = true;
    Promise.all(q.data.extensions.map(load)).then((all) => { if (live) setModules(all.filter((x): x is WebExtension => !!x)); });
    return () => { live = false; };
  }, [q.data]);
  const ready = !!q.error || (!!q.data && (modules !== null || q.data.extensions.length === 0));
  return <ExtCtx.Provider value={{ answer: q.data, modules: modules ?? [], ready }}>{children}</ExtCtx.Provider>;
}

export const useExtensions = () => useContext(ExtCtx);

/** Navigation entries of the loaded modules for one section of the sidebar. */
export function useExtensionNav(section: 'main' | 'admin'): ExtensionNav[] {
  const { answer } = useExtensions();
  return (answer?.extensions ?? []).flatMap((e) => e.nav).filter((n) => n.section === section);
}

/** A block added by a module at a given place of a core page (nothing without module). */
export function ExtensionSlot({ name, ...props }: { name: SlotName } & Record<string, unknown>) {
  const { modules } = useExtensions();
  return <>{modules.map((m, i) => { const C = m.slots?.[name]; return C ? <C key={i} {...props} /> : null; })}</>;
}

/** True when a loaded module fills this place: a page made only of it is then worth a menu entry. */
export function useHasSlot(name: SlotName): boolean {
  return useExtensions().modules.some((m) => !!m.slots?.[name]);
}

/** Page of a module matching the current path, else `fallback` (shown once the modules are known). */
export function ExtensionPage({ fallback }: { fallback: ReactNode }) {
  const { modules, ready } = useExtensions();
  const loc = useLocation();
  for (const m of modules) {
    for (const r of m.routes ?? []) {
      if (matchPath({ path: r.path, end: true }, loc.pathname)) {
        // Its own <Routes>, so that useParams() gives the page the parameters of its path ("/reseller/:id").
        const C = r.component; return <Routes><Route path={r.path} element={<C />} /></Routes>;
      }
    }
  }
  if (!ready) return null;
  return <>{fallback}</>;
}

export { WEB_EXTENSION_API_VERSION };
