/**
 * Quick search (Ctrl+K): find a site, a domain, a service, a mailbox, a customer, a page, a setting or an action.
 * Pages come from the person's own menu, so the palette never offers a page they cannot open; names come from
 * GET /api/search, which applies the visibility of each list page (docs/adr/0016-quick-search.md).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AtSign, Bell, Boxes, Building2, CornerDownLeft, DatabaseBackup, ExternalLink, Eye, FileText, Globe, HardDrive, Inbox, Layers, Moon, Network,
  Plus, Search, Server, Settings2, Sun, User, Zap, type LucideIcon,
} from 'lucide-react';
import { get } from '../api';
import { isStaff, useMe } from '../me';
import { t } from '../i18n';
import { useView } from '../view';
import { storedMode, useAppearance, useSetAppearance } from '../theme';
import { SETTINGS_SECTIONS } from '../pages/settings-sections';
import type { NavGroup } from './Navigation';

type Section = 'here' | 'sites' | 'results' | 'actions' | 'pages' | 'settings';
export interface PaletteItem {
  id: string; label: string; hint?: string | null; icon: LucideIcon; section: Section; keywords?: string;
  to?: string; external?: boolean; run?: () => void; kind?: string;
}

const SECTION_LABEL: Record<Section, () => string> = {
  here: () => t('On this page'), sites: () => t('Sites'), results: () => t('Results'), actions: () => t('Actions'), pages: () => t('Pages'), settings: () => t('Settings'),
};
type HitKind = 'site' | 'environment' | 'domain' | 'service' | 'mail' | 'mailbox' | 'dns' | 'server' | 'client' | 'user';
const HIT: Record<HitKind, { icon: LucideIcon; label: () => string }> = {
  site: { icon: Globe, label: () => t('Site') },
  environment: { icon: Layers, label: () => t('Environment') },
  domain: { icon: AtSign, label: () => t('Domain') },
  service: { icon: Boxes, label: () => t('Service') },
  mail: { icon: Inbox, label: () => t('Mail domain') },
  mailbox: { icon: Inbox, label: () => t('Mailbox') },
  dns: { icon: Network, label: () => t('DNS zone') },
  server: { icon: HardDrive, label: () => t('Server') },
  client: { icon: Building2, label: () => t('Customer') },
  user: { icon: User, label: () => t('Person') },
};

/** Accent-insensitive, every word must match somewhere. */
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export function matches(item: { label: string; keywords?: string }, query: string) {
  const hay = norm(`${item.label} ${item.keywords ?? ''}`);
  return norm(query).split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}
/** Lower is better: the label starts with the query, then a word of it does, then anything else. */
export function rank(label: string, query: string) {
  const l = norm(label), q = norm(query.trim());
  return l.startsWith(q) ? 0 : l.split(/[\s›·.@-]+/).some((w) => w.startsWith(q)) ? 1 : 2;
}

/** Tabs of an environment, offered while one is open ("logs", "files"… without leaving the keyboard). */
const ENV_TABS: [string, string, string][] = [
  ['', 'Overview', 'home summary'], ['deployments', 'Deploys', 'deploy build history'], ['domains', 'Domains', 'dns ssl certificate'],
  ['services', 'Services', 'database cache'], ['settings', 'Configuration', 'variables env php cron'], ['files', 'Files', 'sftp upload editor'],
  ['backups', 'Backups', 'restore snapshot'], ['monitoring', 'Monitoring', 'logs metrics cpu memory'], ['security', 'Security', 'firewall waf ban'],
];

/** Tabs of the platform's Backups page (team). */
const BACKUP_TABS: [string, string, string][] = [
  ['', 'Overview', 'automatic switch on off pause disable stop'], ['settings', 'Settings', 'schedule hours retention rotation'], ['destinations', 'Destinations', 's3 r2 storage recovery kit'],
  ['tests', 'Restore tests', 'verify integrity'], ['platform', 'Platform backups', 'whole everything restore'],
];

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => { const h = setTimeout(() => setV(value), ms); return () => clearTimeout(h); }, [value, ms]);
  return v;
}

export function CommandPalette({ open, onClose, groups = [] }: { open: boolean; onClose: () => void; groups?: NavGroup[] }) {
  const me = useMe();
  const nav = useNavigate();
  const loc = useLocation();
  const view = useView();
  const appearance = useAppearance();
  const setAppearance = useSetAppearance();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const dq = useDebounced(q.trim(), 140);
  const search = useQuery<{ results: { kind: HitKind; id: number; label: string; hint: string | null; to: string }[] }>({
    queryKey: ['search', dq], queryFn: () => get(`/search?q=${encodeURIComponent(dq)}`),
    enabled: open && dq.length >= 2, placeholderData: keepPreviousData, staleTime: 30_000,
  });
  // A few sites to start from before anything is typed (the list is usually cached already).
  const sites = useQuery<any[]>({ queryKey: ['sites'], queryFn: () => get('/sites'), enabled: open, staleTime: 30_000 });
  // Reset when closing (not when opening), so keys typed right after Ctrl+K are never wiped.
  useEffect(() => { if (!open) { setQ(''); setSel(0); } }, [open]);

  const owner = isStaff(me) || me.clientRole === 'owner';
  const dark = (appearance.data?.mode ?? storedMode()) === 'dark';

  const base = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];
    const envId = /^\/environments\/(\d+)/.exec(loc.pathname)?.[1];
    if (envId) for (const [key, label, kw] of ENV_TABS) {
      out.push({ id: `here${key}`, label: t('This environment › {tab}', { tab: t(label) }), icon: Layers, section: 'here', keywords: `${t(label)} ${label} ${kw}`, to: `/environments/${envId}${key ? `/${key}` : ''}` });
    }
    if (owner) out.push({ id: 'a-site', label: t('New site'), icon: Plus, section: 'actions', keywords: 'create add site wordpress git', to: '/sites?new=1' });
    if (owner) out.push({ id: 'a-service', label: t('Install a service'), icon: Boxes, section: 'actions', keywords: 'app database add catalogue', to: '/services' });
    if (me.clientRole === 'owner') out.push({ id: 'a-member', label: t('Invite a member'), icon: User, section: 'actions', keywords: 'team collaborator access', to: `/clients/${me.clientId}` });
    if (isStaff(me)) out.push({ id: 'a-server', label: t('Add a server'), icon: Server, section: 'actions', keywords: 'node machine vps', to: '/servers' });
    if (isStaff(me)) out.push({ id: 'a-client', label: t('New customer'), icon: Building2, section: 'actions', keywords: 'client account create', to: '/clients' });
    out.push({ id: 'a-view', label: view.mode === 'simple' ? t('Switch to the full view') : t('Switch to the simple view'), icon: Eye, section: 'actions', keywords: 'simple full advanced mode', run: () => view.setMode(view.mode === 'simple' ? 'full' : 'simple') });
    out.push({ id: 'a-dark', label: dark ? t('Light appearance') : t('Dark appearance'), icon: dark ? Sun : Moon, section: 'actions', keywords: 'dark light theme night mode', run: () => setAppearance.mutate({ mode: dark ? 'light' : 'dark' }) });
    for (const g of groups) for (const i of g.items) {
      out.push({ id: `p${i.to}`, label: i.label, hint: g.label, icon: i.external ? ExternalLink : (i.icon as LucideIcon) ?? FileText, section: 'pages', to: i.to, external: i.external });
    }
    for (const s of SETTINGS_SECTIONS) {
      if (!isStaff(me) || (s.superadmin && me.role !== 'superadmin')) continue;
      out.push({ id: `set${s.id}`, label: t('Settings › {section}', { section: s.label }), icon: Settings2, section: 'settings', keywords: s.keywords, to: `/settings/${s.id}` });
    }
    if (isStaff(me)) for (const [tab, label, keywords] of BACKUP_TABS) {
      out.push({ id: `bk${tab}`, label: t('Backups › {tab}', { tab: t(label) }), icon: DatabaseBackup, section: 'settings', keywords, to: `/backups${tab ? `/${tab}` : ''}` });
    }
    out.push({ id: 'set-profile', label: t('My profile'), icon: User, section: 'settings', keywords: 'name email address password 2fa passkey avatar', to: '/profile' },
      { id: 'set-appearance', label: t('My profile › {tab}', { tab: t('Appearance') }), icon: Sun, section: 'settings', keywords: 'theme dark light mode view', to: '/profile/appearance' },
      { id: 'set-notifications', label: t('My profile › {tab}', { tab: t('Notifications') }), icon: Bell, section: 'settings', keywords: 'email alert mute bell', to: '/profile/notifications' });
    return out;
  }, [groups, loc.pathname, me, owner, view, dark, setAppearance]);

  const results = useMemo<PaletteItem[]>(() => {
    const query = q.trim();
    if (!query) {
      const start = (sites.data ?? []).slice(0, 5).map((s: any): PaletteItem => ({ id: `s${s.id}`, label: s.name, hint: s.client_name, icon: Globe, section: 'sites', to: `/sites/${s.id}` }));
      return [...base.filter((i) => i.section === 'here'), ...base.filter((i) => i.section === 'actions'), ...start, ...base.filter((i) => i.section === 'pages').slice(0, 8)];
    }
    const local = base.filter((i) => matches(i, query)).sort((a, b) => rank(a.label, query) - rank(b.label, query));
    // While the next answer loads, the previous one stays only where it still matches what is typed.
    const raw = (search.data?.results ?? []).filter((h) => !search.isPlaceholderData || matches({ label: h.label, keywords: h.hint ?? '' }, query));
    const hits = dq.length >= 2 ? raw.map((h): PaletteItem => ({
      id: `h${h.kind}${h.id}${h.label}`, label: h.label, hint: h.hint, icon: HIT[h.kind]?.icon ?? Zap, section: 'results', kind: HIT[h.kind]?.label(), to: h.to,
    })).sort((a, b) => rank(a.label, query) - rank(b.label, query)) : [];
    const take = (s: Section, n: number) => (s === 'results' ? hits : local.filter((i) => i.section === s)).slice(0, n);
    // Sections keep their items together; the one whose best item matches best comes first.
    const groups = ([['results', 14], ['actions', 5], ['pages', 6], ['settings', 4]] as [Section, number][])
      .map(([s, n], order) => { const items = take(s, n); return { items, order, best: items.length ? rank(items[0].label, query) : 9 }; })
      .sort((a, b) => a.best - b.best || a.order - b.order);
    return [...take('here', 4), ...groups.flatMap((g) => g.items)];
  }, [base, q, dq, search.data, search.isPlaceholderData, sites.data]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  if (!open) return null;
  const go = (i: PaletteItem | undefined) => {
    if (!i) return;
    onClose();
    if (i.run) i.run();
    else if (i.external && i.to) window.open(i.to, '_blank', 'noopener,noreferrer');
    else if (i.to) nav(i.to);
  };
  const waiting = q.trim().length >= 2 && (dq !== q.trim() || search.isFetching) && results.length === 0;
  let lastSection: Section | null = null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-scrim p-4 pt-[12vh] backdrop-blur-[2px]" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={t('Quick search')} className="w-full max-w-xl overflow-hidden rounded-xl bg-surface shadow-pop ring-1 ring-stone-200" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-stone-100 px-4">
          <Search className="h-4 w-4 text-stone-400" aria-hidden="true" />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Site, domain, service, page, action…')} aria-label={t('Search')}
            role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={results[sel] ? `pi-${sel}` : undefined}
            className="w-full bg-transparent py-3.5 text-sm outline-none"
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(results.length - 1, s + 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
              else if (e.key === 'Enter') { e.preventDefault(); go(results[sel]); }
              else if (e.key === 'Escape') onClose();
            }} />
          <kbd className="hidden rounded border border-stone-200 px-1.5 text-[10px] text-stone-400 sm:block">{t('Esc')}</kbd>
        </div>
        <ul id="palette-list" ref={list} role="listbox" aria-label={t('Results')} className="max-h-[55vh] overflow-y-auto py-1">
          {results.length === 0 && (
            <li className="px-4 py-6 text-center text-sm text-stone-500">{waiting ? t('Searching…') : t('Nothing found for “{q}”', { q })}</li>
          )}
          {results.map((r, i) => {
            const header = r.section !== lastSection ? SECTION_LABEL[r.section]() : null;
            lastSection = r.section;
            const Icon = r.icon;
            return [
              header && <li key={`h-${r.section}`} role="presentation" className="px-4 pb-1 pt-2.5 text-[11px] font-medium uppercase tracking-wide text-stone-400">{header}</li>,
              <li key={r.id} id={`pi-${i}`} role="option" aria-selected={i === sel} onMouseMove={() => sel !== i && setSel(i)} onClick={() => go(r)}
                className={`flex cursor-pointer items-center gap-3 px-4 py-2 text-sm ${i === sel ? 'bg-brand-50 text-brand-800' : 'text-stone-700'}`}>
                <Icon className="h-4 w-4 shrink-0 text-stone-400" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{r.label}{r.hint && <span className="ml-2 text-xs text-stone-400">{r.hint}</span>}</span>
                {r.kind && <span className="text-[11px] text-stone-400">{r.kind}</span>}
                {i === sel && <CornerDownLeft className="h-3.5 w-3.5 text-stone-400" aria-hidden="true" />}
              </li>,
            ];
          })}
        </ul>
        <div className="flex items-center gap-3 border-t border-stone-100 px-4 py-2 text-[11px] text-stone-400">
          <span><kbd className="font-sans">↑↓</kbd> {t('to move')}</span><span><kbd className="font-sans">↵</kbd> {t('to open')}</span>
        </div>
      </div>
    </div>
  );
}
