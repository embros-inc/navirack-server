/**
 * Translation of the panel's user-facing text (API errors, e-mails, logs). The code holds the English text;
 * each catalogue maps it to another language. Placeholders are written {name} and filled from `vars`.
 * Language: NAVIRACK_LOCALE, French by default.
 */
import { fr } from './i18n-fr.js';

const CATALOGUES: Record<string, Record<string, string>> = { fr };
const locale = (process.env.NAVIRACK_LOCALE || 'fr').slice(0, 2).toLowerCase();

export function t(text: string, vars?: Record<string, string | number | null | undefined>): string {
  const out = CATALOGUES[locale]?.[text] ?? text;
  return vars ? out.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k] ?? '') : m)) : out;
}
