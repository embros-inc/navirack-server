/**
 * Navirack themes: the file format (themes/SPEC.md at the root of the repository), its validation and the
 * Navirack default palettes. A theme is a small JSON file holding colours only, never CSS: it cannot inject
 * anything into the page, and the same file can later tint mails or PDFs.
 *
 * The interface derives every shade it uses (neutral scale, status backgrounds, accent tints) from 15 tokens by
 * mixing in OKLab, exactly like the CSS of apps/web (color-mix(in oklab, …)). Validation computes those mixes
 * too, so a theme that passes cannot produce unreadable text anywhere in the panel.
 */
import { t } from '../lib/i18n.js';

export const TOKENS = [
  'bg', 'surface', 'line', 'ink', 'ink-muted',
  'shell', 'shell-ink', 'shell-muted',
  'accent', 'accent-ink', 'accent-text',
  'ok', 'warn', 'err', 'info',
] as const;
export type Token = (typeof TOKENS)[number];
export type Palette = Record<Token, string>;
export type Mode = 'light' | 'dark';

/** The Navirack "Wax de Treichville" palettes: what every token falls back to. */
export const NAVIRACK: Record<Mode, Palette> = {
  light: {
    bg: '#F6F7FB', surface: '#FFFFFF', line: '#DADDEB', ink: '#1A1D45', 'ink-muted': '#565C7D',
    shell: '#252C6B', 'shell-ink': '#FFFFFF', 'shell-muted': '#B9BEE6',
    accent: '#F4A300', 'accent-ink': '#1A1D45', 'accent-text': '#94540A',
    ok: '#087C66', warn: '#796006', err: '#832543', info: '#0A46A2',
  },
  dark: {
    bg: '#12153A', surface: '#1B2050', line: '#2E3570', ink: '#EEF0FA', 'ink-muted': '#A9AED6',
    shell: '#0C0F2B', 'shell-ink': '#EEF0FA', 'shell-muted': '#A9AED6',
    accent: '#F4A300', 'accent-ink': '#12153A', 'accent-text': '#FFC04D',
    ok: '#6BCCB4', warn: '#E2D37B', err: '#E3766F', info: '#54A2CD',
  },
};

export const FORMAT_VERSION = 1;
export const MAX_THEME_BYTES = 16 * 1024;

export interface ThemeFile {
  $schema?: string; navirack: number; name: string; author?: string; version?: string; description?: string;
  light?: Partial<Palette>; dark?: Partial<Palette>;
}
export interface ParsedTheme {
  slug: string; name: string; author: string | null; version: string | null; description: string | null;
  /** The file as written by its author (what is offered for download). */
  source: ThemeFile;
  /** Complete palettes: the author's tokens over the Navirack ones. */
  palettes: Record<Mode, Palette>;
}
export type ThemeCheck = { ok: true; theme: ParsedTheme; warnings: string[] } | { ok: false; errors: string[] };

// ---- Colour maths: sRGB ↔ OKLab, WCAG contrast -------------------------------------------------------------

type RGB = [number, number, number];
const HEX = /^#[0-9a-fA-F]{6}$/;
const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const rgb = (hex: string): RGB => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as RGB;
const hex = (c: RGB) => '#' + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

function oklab([r, g, b]: RGB): RGB {
  const [R, G, B] = [toLin(r), toLin(g), toLin(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab([L, a, b]: RGB): RGB {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [toGam(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), toGam(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), toGam(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}
/** Same result as CSS color-mix(in oklab, a p%, b). */
export function mix(a: string, p: number, b: string): string {
  const [x, y] = [oklab(rgb(a)), oklab(rgb(b))];
  const t = p / 100;
  return hex(fromOklab([x[0] * t + y[0] * (1 - t), x[1] * t + y[1] * (1 - t), x[2] * t + y[2] * (1 - t)]));
}
export function luminance(h: string) { const [r, g, b] = rgb(h).map(toLin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
export function contrast(a: string, b: string) { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); }

// ---- Readability rules -------------------------------------------------------------------------------------

/** Text the interface actually draws, with the colour under it. Derived shades use the same mixes as index.css. */
function pairs(p: Palette): [string, string, string, string][] {
  const out: [string, string, string, string][] = [
    ['ink', p.ink, 'bg', p.bg], ['ink', p.ink, 'surface', p.surface],
    ['ink-muted', p['ink-muted'], 'bg', p.bg], ['ink-muted', p['ink-muted'], 'surface', p.surface],
    ['ink-muted', p['ink-muted'], 'neutre 100', mix(p.line, 45, p.bg)],
    ['shell-ink', p['shell-ink'], 'shell', p.shell], ['shell-muted', p['shell-muted'], 'shell', p.shell],
    ['accent-ink', p['accent-ink'], 'accent', p.accent],
    ['accent-text', p['accent-text'], 'bg', p.bg], ['accent-text', p['accent-text'], 'surface', p.surface],
    ['accent-text', p['accent-text'], 'accent 50', mix(p.accent, 10, p.surface)],
    ['surface', p.surface, 'err', p.err], // "Delete": surface text on a solid error background
  ];
  for (const s of ['ok', 'warn', 'err', 'info'] as const) {
    out.push([s, p[s], 'surface', p.surface], [s, p[s], 'bg', p.bg], [s, p[s], `${s} 50`, mix(p[s], 8, p.surface)]);
    out.push([`${s} 800`, mix(p[s], 78, p.ink), `${s} 100`, mix(p[s], 15, p.surface)]);
  }
  return out;
}
export const MIN_TEXT_CONTRAST = 4.5;

export function checkPalette(p: Palette, mode: Mode): string[] {
  const errors: string[] = [];
  for (const [fn, fg, bn, bgc] of pairs(p)) {
    const c = contrast(fg, bgc);
    if (c < MIN_TEXT_CONTRAST) errors.push(t('{mode}: “{fn}” on “{bn}” only reaches {value}:1 (minimum {MIN_TEXT_CONTRAST}:1).', { mode, fn, bn, value: c.toFixed(2), MIN_TEXT_CONTRAST }));
  }
  return errors;
}

// ---- File validation ---------------------------------------------------------------------------------------

const META: Record<string, number> = { $schema: 300, name: 60, author: 80, version: 20, description: 280 };
export const slugify = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);

/** Validates a theme file (already parsed JSON, or its text). Never throws. */
export function validateTheme(input: unknown): ThemeCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  let data: any = input;
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > MAX_THEME_BYTES) return { ok: false, errors: [t('The file is over {value} KB.', { value: MAX_THEME_BYTES / 1024 })] };
    try { data = JSON.parse(input); } catch { return { ok: false, errors: [t('The file is not valid JSON.')] }; }
  } else if (Buffer.byteLength(JSON.stringify(input ?? null)) > MAX_THEME_BYTES) {
    return { ok: false, errors: [t('The file is over {value} KB.', { value: MAX_THEME_BYTES / 1024 })] };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, errors: [t('A theme is a JSON object.')] };

  if (data.navirack !== FORMAT_VERSION) errors.push(t('“navirack” must be {FORMAT_VERSION} (format version).', { FORMAT_VERSION }));
  if (typeof data.name !== 'string' || !data.name.trim()) errors.push(t('“name” is required.'));
  else if (!slugify(data.name)) errors.push(t('“name” must hold at least one letter or digit.'));
  for (const [k, max] of Object.entries(META)) {
    if (data[k] === undefined) continue;
    if (typeof data[k] !== 'string') errors.push(t('“{k}” must be a text.', { k }));
    else if (data[k].length > max) errors.push(t('“{k}” is over {max} characters.', { k, max }));
  }
  for (const k of Object.keys(data)) if (!(k in META) && !['navirack', 'light', 'dark'].includes(k)) errors.push(t('Unknown key: “{k}”.', { k }));
  if (data.light === undefined && data.dark === undefined) errors.push(t('The theme must define “light”, “dark”, or both.'));

  const palettes = {} as Record<Mode, Palette>;
  for (const mode of ['light', 'dark'] as const) {
    const given = data[mode];
    if (given === undefined) { palettes[mode] = { ...NAVIRACK[mode] }; continue; }
    if (!given || typeof given !== 'object' || Array.isArray(given)) { errors.push(t('“{mode}” must be an object of colours.', { mode })); continue; }
    for (const [k, v] of Object.entries(given)) {
      if (!(TOKENS as readonly string[]).includes(k)) errors.push(`${mode} : jeton inconnu « ${k} ». Jetons possibles : ${TOKENS.join(', ')}.`);
      else if (typeof v !== 'string' || !HEX.test(v)) errors.push(t('{mode}: “{k}” must be a #rrggbb colour (got {value}).', { mode, k, value: JSON.stringify(v) }));
    }
    palettes[mode] = { ...NAVIRACK[mode], ...Object.fromEntries(Object.entries(given).filter(([k, v]) => (TOKENS as readonly string[]).includes(k) && typeof v === 'string' && HEX.test(v)).map(([k, v]) => [k, (v as string).toUpperCase()])) } as Palette;
  }
  if (errors.length) return { ok: false, errors };

  for (const mode of ['light', 'dark'] as const) errors.push(...checkPalette(palettes[mode], mode));
  if (errors.length) return { ok: false, errors };

  if (data.light === undefined) warnings.push(t('No light mode: the Navirack light mode will be used.'));
  if (data.dark === undefined) warnings.push(t('No dark mode: the Navirack dark mode will be used.'));
  if (luminance(palettes.dark.bg) > luminance(palettes.dark.ink)) warnings.push(t('The dark mode has a lighter background than its text.'));
  if (luminance(palettes.light.bg) < luminance(palettes.light.ink)) warnings.push(t('The light mode has a darker background than its text.'));

  const trim = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    ok: true, warnings,
    theme: { slug: slugify(data.name), name: data.name.trim(), author: trim(data.author), version: trim(data.version), description: trim(data.description), source: data as ThemeFile, palettes },
  };
}

/** The Navirack theme written as a theme file: the reference example of the format. */
export const NAVIRACK_THEME_FILE: ThemeFile = { navirack: FORMAT_VERSION, name: 'Navirack', author: 'Navirack', version: '1.0.0', description: t('Wax de Treichville: cotton, indigo and saffron.'), light: NAVIRACK.light, dark: NAVIRACK.dark };
