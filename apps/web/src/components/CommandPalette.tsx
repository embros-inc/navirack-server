import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Building2, CornerDownLeft, FileText, Globe, Search, Server } from 'lucide-react';
import { get } from '../api';
import { isStaff, useMe } from '../me';
import { t } from '../i18n';
import { securityArea, type Area } from '../areas';
import type { NavGroup } from './Navigation';

type Item = { id: string; label: string; hint?: string; to: string; kind: 'page' | 'site' | 'env' | 'client'; keywords: string; own?: string };
const ICONS = { page: FileText, site: Globe, env: Server, client: Building2 };
const KIND_LABEL = { page: 'Page', site: 'Site', env: 'Environnement', client: t('Customer') };

/** Accent-insensitive, every word must match somewhere. */
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export function matches(item: { label: string; keywords: string }, query: string) {
  const hay = norm(`${item.label} ${item.keywords}`);
  return norm(query).split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** Pages found only through the name of their area come last: typing a site's name must show the site, not its twenty pages. */
export function rankOwnFirst<T extends { label: string; keywords: string; own?: string }>(items: T[], query: string): T[] {
  const own = (i: T) => i.own === undefined || matches({ label: i.own, keywords: i.keywords }, query);
  return [...items.filter(own), ...items.filter((i) => !own(i))];
}

/** Tabs of the platform's Backups page (team). */
const BACKUP_TABS: [string, string, string][] = [
  ['settings', 'Settings', 'schedule hours'], ['destinations', 'Destinations', 's3 r2 storage recovery kit'],
  ['tests', 'Restore tests', 'verify integrity'], ['platform', 'Platform backups', 'whole everything restore'],
];

/** Pages come from the person's own menus (main one, areas), so the search never offers a page they cannot open. */
export function CommandPalette({ open, onClose, groups = [], area = null, settings = null }: { open: boolean; onClose: () => void; groups?: NavGroup[]; area?: Area | null; settings?: Area | null }) {
  const me = useMe();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const sites = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites'), enabled: open });
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: open && isStaff(me) });
  // Reset when closing (not when opening), so keys typed right after Ctrl+K are never wiped.
  useEffect(() => { if (!open) { setQ(''); setSel(0); } }, [open]);

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    const page = (label: string, to: string, keywords = '', own = label) => { if (!out.some((i) => i.to === to)) out.push({ id: `p${to}`, label, to, kind: 'page', keywords, own }); };
    const pagesOf = (a: Area, prefix = a.title) => a.groups.flatMap((g) => g.items).forEach((i) => page(`${prefix} › ${i.label}`, i.to, i.keywords, i.label));
    // Pages of the server or environment you are in come first.
    if (area && (area.id === 'server' || area.id === 'environment')) pagesOf(area);
    for (const g of groups) for (const i of g.items) if (!i.external) page(i.label, i.to, i.keywords);
    page(t('My profile'), '/profile', 'name email password 2fa passkey avatar');
    page(t('Notifications'), '/profile/notifications', 'email alert mute');
    page(t('Appearance'), '/profile/appearance', 'theme dark light');
    if (settings) pagesOf(settings);
    if (isStaff(me)) {
      pagesOf(securityArea(me));
      for (const [tab, label, keywords] of BACKUP_TABS) page(t('Backups › {tab}', { tab: t(label) }), `/backups/${tab}`, keywords);
    }
    for (const s of sites.data ?? []) {
      out.push({ id: `s${s.id}`, label: s.name, hint: s.client_name, to: `/sites/${s.id}`, kind: 'site', keywords: `${s.client_name ?? ''} ${s.runtime_pack}` });
      for (const e of s.environments ?? []) {
        out.push({ id: `e${e.id}`, label: `${s.name} › ${e.name}`, hint: (e.domains ?? [])[0], to: `/environments/${e.id}`, kind: 'env', keywords: `${(e.domains ?? []).join(' ')} ${s.client_name ?? ''}` });
      }
    }
    for (const c of clients.data ?? []) out.push({ id: `c${c.id}`, label: c.name, hint: c.plan_name, to: `/clients/${c.id}`, kind: 'client', keywords: c.slug });
    return out;
  }, [sites.data, clients.data, me, groups, area, settings]);

  const results = useMemo(() => (q.trim() ? rankOwnFirst(items.filter((i) => matches(i, q)), q) : items.filter((i) => i.kind !== 'env')).slice(0, 12), [items, q]);
  useEffect(() => setSel(0), [q]);
  if (!open) return null;
  const go = (i: Item | undefined) => { if (!i) return; onClose(); nav(i.to); };
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-scrim p-4 pt-[12vh] backdrop-blur-[2px]" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Recherche rapide" className="w-full max-w-xl overflow-hidden rounded-xl bg-surface shadow-pop ring-1 ring-stone-200" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-stone-100 px-4">
          <Search className="h-4 w-4 text-stone-400" />
          <input ref={input} autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Site, domaine, client, page…" aria-label={t('Search')}
            className="w-full py-3.5 text-sm outline-none"
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(results.length - 1, s + 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
              else if (e.key === 'Enter') { e.preventDefault(); go(results[sel]); }
              else if (e.key === 'Escape') onClose();
            }} />
          <kbd className="hidden rounded border border-stone-200 px-1.5 text-[10px] text-stone-400 sm:block">{t('Esc')}</kbd>
        </div>
        <ul role="listbox" className="max-h-[50vh] overflow-y-auto py-1">
          {results.length === 0 && <li className="px-4 py-6 text-center text-sm text-stone-500">Aucun résultat pour « {q} »</li>}
          {results.map((r, i) => {
            const Icon = ICONS[r.kind];
            return (
              <li key={r.id} role="option" aria-selected={i === sel} onMouseEnter={() => setSel(i)} onClick={() => go(r)}
                className={`flex cursor-pointer items-center gap-3 px-4 py-2 text-sm ${i === sel ? 'bg-brand-50 text-brand-800' : 'text-stone-700'}`}>
                <Icon className="h-4 w-4 shrink-0 text-stone-400" />
                <span className="min-w-0 flex-1 truncate">{r.label}{r.hint && <span className="ml-2 text-xs text-stone-400">{r.hint}</span>}</span>
                <span className="text-[11px] text-stone-400">{KIND_LABEL[r.kind]}</span>
                {i === sel && <CornerDownLeft className="h-3.5 w-3.5 text-stone-400" />}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
