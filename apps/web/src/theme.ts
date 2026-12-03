/**
 * Mode (light, dark, system) and colour theme of the interface. index.css holds the Navirack palettes and derives
 * every shade from 15 --nv-* tokens; a theme only redefines those tokens, in a <style> written here from colours
 * the server has validated (and that are checked again below: nothing but #rrggbb ever reaches the page).
 * The last mode and theme are kept in localStorage so that the next visit paints right away, without a flash.
 */
import { useEffect } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from './api';

export type Mode = 'light' | 'dark' | 'system';
export const TOKENS = ['bg', 'surface', 'line', 'ink', 'ink-muted', 'shell', 'shell-ink', 'shell-muted', 'accent', 'accent-ink', 'accent-text', 'ok', 'warn', 'err', 'info'] as const;
export type Palette = Record<(typeof TOKENS)[number], string>;
export interface ThemeView { slug: string; name: string; author: string | null; version: string | null; description: string | null; builtin: boolean; is_default: boolean; palettes: { light: Palette; dark: Palette } }
export interface Appearance { mode: Mode | null; choice: string | null; theme: ThemeView }

const MODE_KEY = 'navirack.mode';
const CSS_KEY = 'navirack.theme-css';
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private window */ } },
};

const dark = () => window.matchMedia?.('(prefers-color-scheme: dark)');
let current: Mode = 'light';
const paint = () => {
  const d = current === 'dark' || (current === 'system' && !!dark()?.matches);
  document.documentElement.dataset.mode = d ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--nv-shell').trim() || '#252C6B');
};

export const storedMode = (): Mode => { const m = store.get(MODE_KEY); return m === 'dark' || m === 'system' ? m : 'light'; };
export function applyMode(m: Mode) { current = m; store.set(MODE_KEY, m); paint(); }

const HEX = /^#[0-9a-fA-F]{6}$/;
const block = (sel: string, p: Partial<Palette>) => `${sel}{${TOKENS.filter((k) => HEX.test(p[k] ?? '')).map((k) => `--nv-${k}:${p[k]}`).join(';')}}`;
/** CSS of a theme; empty for the built-in Navirack theme, which is index.css itself. */
export const themeCss = (t: ThemeView | null) => (!t || t.builtin ? '' : block(':root', t.palettes.light) + block(':root[data-mode="dark"]', t.palettes.dark));

function setStyle(id: string, css: string) {
  let el = document.getElementById(id) as HTMLStyleElement | null;
  if (!css) { el?.remove(); return; }
  if (!el) {
    el = document.createElement('style');
    el.id = id;
    // The white label (nv-brand) always comes after the theme, so that its accent wins.
    const brand = document.getElementById('nv-brand');
    if (id === 'nv-theme' && brand) document.head.insertBefore(el, brand); else document.head.appendChild(el);
  }
  el.textContent = css;
}
export function applyTheme(t: ThemeView | null) { const css = themeCss(t); setStyle('nv-theme', css); store.set(CSS_KEY, css || null); paint(); }
export const setBrandCss = (css: string) => { setStyle('nv-brand', css); paint(); };

/** Called once before the first render: last known mode and theme, and follow the system while in « system » mode. */
export function bootTheme() {
  const css = store.get(CSS_KEY);
  // A tampered value is ignored: it must be made of our own blocks of colours only.
  if (css && /^(:root(\[data-mode="dark"\])?\{(--nv-[a-z-]+:#[0-9a-fA-F]{6};?)*\})+$/.test(css)) setStyle('nv-theme', css);
  applyMode(storedMode());
  dark()?.addEventListener?.('change', () => { if (current === 'system') paint(); });
}

/** Server-side appearance of the signed-in user (or the installation default when signed out). */
export function useAppearance() {
  const q = useQuery<Appearance>({ queryKey: ['appearance'], queryFn: () => get('/appearance'), staleTime: 5 * 60_000 });
  useEffect(() => {
    if (!q.data) return;
    if (q.data.mode) applyMode(q.data.mode);
    applyTheme(q.data.theme);
  }, [q.data]);
  return q;
}

/** Saves a choice: applied at once, then stored on the account so that it follows the user to other devices. */
export function useSetAppearance() {
  return useMutation({
    mutationFn: (b: { mode?: Mode; theme?: string | null }) => api('PUT', '/appearance', b),
    onMutate: (b) => { if (b.mode) applyMode(b.mode); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['appearance'] }),
  });
}
