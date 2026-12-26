/**
 * Translation of the panel's user-facing text. The code holds the English text; each catalogue maps it to another
 * language. Placeholders are written {name} and filled from `vars`. Language: <html lang>, French by default.
 */
import 'virtual:fr/common';
import { fr } from './i18n-store';

const CATALOGUES: Record<string, Record<string, string>> = { fr };

export function t(text: string, vars?: Record<string, string | number | null | undefined>): string {
  const lang = (typeof document !== 'undefined' && document.documentElement.lang) || 'fr';
  const out = CATALOGUES[lang.slice(0, 2).toLowerCase()]?.[text] ?? text;
  return vars ? out.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k] ?? '') : m)) : out;
}
