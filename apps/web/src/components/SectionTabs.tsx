/**
 * Tabs of a page with many parts (an environment): a first row of sections, and for a section that has several
 * pages, a second row drawn as a segmented control so the two levels never look alike. When the window is too
 * narrow for the first row, the sections that do not fit go into a « More » menu (the active one always stays in
 * sight), instead of a row that scrolls out of view.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ChevronDown, type LucideIcon } from 'lucide-react';
import { t } from '../i18n';

export interface SubTab { key: string; label: string; to: string }
export interface SectionTab { key: string; label: string; to: string; icon?: LucideIcon; children?: SubTab[] }

/** `inHeader`: the row sits on the edge of the top bar (areas), which draws the line under it. */
export function SectionTabs({ tabs, active, activeSub, label, inHeader }: { tabs: SectionTab[]; active: string; activeSub?: string; label?: string; inHeader?: boolean }) {
  const row = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(tabs.length);
  useLayoutEffect(() => {
    const el = row.current; const m = measure.current;
    if (!el || !m) return;
    const compute = () => {
      const widths = [...m.children].map((c) => (c as HTMLElement).offsetWidth);
      const more = widths.pop() ?? 80; // the last measured child is the « More » button
      const gap = 4; const avail = el.clientWidth;
      const total = widths.reduce((a, w) => a + w + gap, 0);
      if (total <= avail) { setFit(tabs.length); return; }
      let used = more + gap; let n = 0;
      for (const w of widths) { if (used + w + gap > avail) break; used += w + gap; n++; }
      setFit(Math.max(1, n));
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs]);
  // The active section is never hidden: it takes the last visible place.
  let shown = tabs.slice(0, fit);
  let hidden = tabs.slice(fit);
  const ai = tabs.findIndex((x) => x.key === active);
  if (ai >= fit && fit > 0) {
    shown = [...tabs.slice(0, fit - 1), tabs[ai]];
    hidden = tabs.filter((x, i) => i >= fit - 1 && i !== ai);
  }
  const current = tabs.find((x) => x.key === active);
  const subs = current?.children ?? [];
  const tab = (x: SectionTab, on: boolean) => (
    <Link key={x.key} to={x.to} aria-current={on ? 'page' : undefined}
      className={`relative inline-flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md px-2.5 text-sm transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500 ${on ? 'font-semibold text-stone-900' : 'text-stone-500 hover:text-stone-900'}`}>
      {x.icon && <x.icon aria-hidden className={`h-4 w-4 ${inHeader ? 'max-sm:hidden' : ''} ${on ? 'text-brand-700' : 'text-stone-400'}`} />}
      {x.label}
      <span aria-hidden className={`absolute inset-x-1.5 ${inHeader ? 'bottom-0' : '-bottom-px'} h-0.5 rounded-full transition-colors duration-150 ${on ? 'bg-brand-600' : 'bg-transparent'}`} />
    </Link>
  );
  return (
    <div className={inHeader ? '-mx-2.5' : 'mb-6'}>
      <div className={`relative ${inHeader ? '' : 'border-b border-stone-200'}`}>
        <nav aria-label={label ?? t('Sections')} ref={row} className="flex items-center gap-1 overflow-hidden">
          {shown.map((x) => tab(x, x.key === active))}
          {hidden.length > 0 && <MoreMenu tabs={hidden} />}
        </nav>
        {/* Invisible copy used to measure every tab at its natural width, clipped so that it never widens the page (phones). */}
        <div aria-hidden className="pointer-events-none invisible absolute inset-0 overflow-hidden" inert>
          <div ref={measure} className="flex w-max gap-1 whitespace-nowrap">
            {tabs.map((x) => tab(x, false))}
            <span className="inline-flex h-10 items-center gap-1 px-2.5 text-sm">{t('More')}<ChevronDown className="h-4 w-4" /></span>
          </div>
        </div>
      </div>
      {subs.length > 1 && (
        <nav aria-label={current?.label} className="mt-3 inline-flex max-w-full gap-0.5 overflow-x-auto rounded-lg bg-stone-100 p-0.5 [scrollbar-width:none]">
          {subs.map((s) => {
            const on = s.key === activeSub;
            return (
              <Link key={s.key} to={s.to} aria-current={on ? 'page' : undefined}
                className={`shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-[13px] transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-brand-500 ${on ? 'bg-surface font-semibold text-stone-900 shadow-sm ring-1 ring-stone-200' : 'text-stone-600 hover:text-stone-900'}`}>
                {s.label}
              </Link>
            );
          })}
        </nav>
      )}
    </div>
  );
}

function MoreMenu({ tabs }: { tabs: SectionTab[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const nav = useNavigate();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div ref={box} className="relative shrink-0">
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}
        className={`inline-flex h-10 items-center gap-1 rounded-t-md px-2.5 text-sm transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500 ${open ? 'text-stone-900' : 'text-stone-500 hover:text-stone-900'}`}>
        {t('More')}<ChevronDown aria-hidden className={`h-4 w-4 transition-transform duration-200 ease-out-quick ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div id={id} role="menu" className="fixed z-50 mt-1 w-56 origin-top-right animate-[nv-pop_160ms_cubic-bezier(0.23,1,0.32,1)] rounded-xl bg-surface p-1 shadow-pop ring-1 ring-stone-200 motion-reduce:animate-none"
          style={(() => { const r = box.current?.getBoundingClientRect(); return r ? { top: r.bottom, left: Math.max(8, Math.min(r.right - 224, window.innerWidth - 232)) } : undefined; })()}>
          {tabs.map((x) => (
            <button key={x.key} role="menuitem" onClick={() => { setOpen(false); nav(x.to); }}
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-stone-700 transition-colors duration-150 hover:bg-stone-100 focus-visible:bg-stone-100 focus-visible:outline-none">
              {x.icon && <x.icon aria-hidden className="h-4 w-4 text-stone-400" />}<span className="flex-1">{x.label}</span>
              {x.children && x.children.length > 1 && <span className="text-xs text-stone-400">{x.children.length}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
