/**
 * Top bar of the content area: where you are (breadcrumb, with quick switchers on sites and environments) on the
 * left; the notifications on the right. A page fills the breadcrumb with <TopbarCrumbs>;
 * otherwise the bar shows the menu group and the page. Under it, in an area, the pages of the subject you are in.
 */
import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router';
import { ChevronRight } from 'lucide-react';
import { NotificationBell } from './Notifications';
import { activeGroup, AreaButton, areaItem, AreaTabs, isActive, type NavGroup } from './Navigation';
import type { Area } from '../areas';
import { t } from '../i18n';

const SlotCtx = createContext<HTMLElement | null>(null);

/** Puts a page's own breadcrumb in the top bar. */
export function TopbarCrumbs({ children }: { children: ReactNode }) {
  const slot = useContext(SlotCtx);
  return slot ? createPortal(children, slot) : null;
}

export function TopbarProvider({ children }: { children: (setSlot: (el: HTMLElement | null) => void) => ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <SlotCtx.Provider value={slot}>{children(setSlot)}</SlotCtx.Provider>;
}

/** Separator between breadcrumb levels. */
export const CrumbSep = () => <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-stone-300" />;

function DefaultCrumbs({ groups, area }: { groups: NavGroup[]; area: Area | null }) {
  const { pathname } = useLocation();
  const gid = activeGroup(groups, pathname);
  const group = groups.find((g) => g.id === gid);
  const item = group?.items.find((i) => isActive(i, pathname));
  // The profile is opened from the account menu, not from the side menu.
  if (pathname.startsWith('/profile')) return <div className="truncate text-sm font-medium text-stone-800">{t('My profile')}</div>;
  // Inside an area: what it is (or the list it comes from, then its name), then the page.
  if (area) {
    const page = areaItem(area, pathname);
    const levels = [...(area.back.to === '/' ? [] : [area.back]), { to: area.groups[0].items[0].to, label: area.title }];
    return (
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {levels.map((l) => [<li key={l.to} className="truncate text-stone-500"><Link to={l.to} className="rounded-sm hover:underline">{l.label}</Link></li>, <li key={`${l.to}-sep`} aria-hidden><CrumbSep /></li>])}
        <li className="truncate font-medium text-stone-800" aria-current="page">{page?.label}</li>
      </ol>
    );
  }
  if (!group?.label && !item) return null;
  return (
    <ol className="flex min-w-0 items-center gap-1.5 text-sm">
      {group?.label && <li className="truncate text-stone-500">{group.label}</li>}
      {group?.label && item && <li aria-hidden><CrumbSep /></li>}
      {item && <li className="truncate font-medium text-stone-800"><Link to={item.to} className="rounded-sm hover:underline">{item.label}</Link></li>}
    </ol>
  );
}

export function Topbar({ groups, area, setSlot, onMenu }: { groups: NavGroup[]; area: Area | null; setSlot: (el: HTMLElement | null) => void; onMenu: () => void }) {
  return (
    <div className="z-20 border-b border-stone-200 bg-surface px-4 lg:sticky lg:top-0 lg:bg-surface/85 lg:px-8 lg:backdrop-blur-md">
      <div className="flex min-h-11 items-center gap-3 lg:h-12">
        {/* On phones the indigo bar already holds the bell; the breadcrumb scrolls sideways. */}
        <nav aria-label={t('Breadcrumb')} className="flex min-w-0 flex-1 items-center overflow-x-auto py-2 [scrollbar-width:none] lg:overflow-visible lg:py-0">
          {/* The page's breadcrumb when it gives one, the menu position otherwise. */}
          <div ref={setSlot} className="peer flex min-w-0 items-center empty:hidden max-lg:shrink-0" />
          <div className="min-w-0 peer-[:not(:empty)]:hidden"><DefaultCrumbs groups={groups} area={area} /></div>
        </nav>
        <div className="hidden items-center gap-1 lg:flex">
          <NotificationBell on="surface" />
        </div>
      </div>
      {area && <><AreaButton area={area} onOpen={onMenu} /><AreaTabs area={area} /></>}
    </div>
  );
}
