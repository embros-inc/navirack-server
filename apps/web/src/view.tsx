/**
 * Simple or full view (plan 2.0, lane 2C). Same panel, two levels of detail: a customer starts in the simple view
 * (advanced pages folded away), the team in the full one; each person switches from the account menu or their profile.
 * During a support session the switch is local: the customer's own choice is never changed.
 *
 * Help links and custom buttons of the panel come with it (GET /api/panel-links).
 */
import { createContext, useContext, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, ChartLine, ExternalLink, LifeBuoy, Mail, ShieldCheck, Ticket, Wrench, type LucideIcon } from 'lucide-react';
import { get } from './api';

export type UiMode = 'simple' | 'full';
export const ViewCtx = createContext<{ mode: UiMode; setMode: (m: UiMode) => void }>({ mode: 'full', setMode: () => {} });
export const useView = () => useContext(ViewCtx);
export const useSimple = () => useContext(ViewCtx).mode === 'simple';

/** Renders its children in the full view only. */
export function FullOnly({ children }: { children: ReactNode }) { return useSimple() ? null : <>{children}</>; }

export interface PanelButton { id: string; label: string; url: string; place: 'menu' | 'site' | 'environment'; audience: string; icon: string }
export interface PanelLinks { help: { label: string; url: string }[]; buttons: PanelButton[] }

export const BUTTON_ICONS: Record<string, LucideIcon> = { link: ExternalLink, help: LifeBuoy, ticket: Ticket, book: BookOpen, chart: ChartLine, mail: Mail, shield: ShieldCheck, tool: Wrench };

export function usePanelLinks() {
  return useQuery<PanelLinks>({ queryKey: ['panel-links'], queryFn: () => get('/panel-links'), staleTime: 5 * 60_000 });
}

/** Fills a button's placeholders; each value is URL-encoded, unknown or missing ones become empty. */
export function fillUrl(url: string, values: Partial<Record<string, string | number | null | undefined>>) {
  return url.replace(/\{([a-z_]+)\}/g, (_m, k: string) => encodeURIComponent(values[k] == null ? '' : String(values[k])));
}

/** The custom buttons of one place (site or environment page), as header links that open in a new tab. */
export function PlaceButtons({ place, values }: { place: 'site' | 'environment'; values: Record<string, string | number | null | undefined> }) {
  const q = usePanelLinks();
  const list = (q.data?.buttons ?? []).filter((b) => b.place === place);
  if (!list.length) return null;
  return <>{list.map((b) => {
    const I = BUTTON_ICONS[b.icon] ?? ExternalLink;
    return <a key={b.id} className="btn-ghost" href={fillUrl(b.url, values)} target="_blank" rel="noopener noreferrer"><I className="h-4 w-4" aria-hidden />{b.label}</a>;
  })}</>;
}
