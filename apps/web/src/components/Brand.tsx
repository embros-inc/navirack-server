import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import { setBrandCss } from '../theme';

export interface Branding { product_name: string; logo: string | null; primary_color: string | null; support_email: string | null; support_url: string | null }

export const DEFAULT_PRODUCT_NAME = 'Navirack';

/** True when the platform shows its own brand (no white label): the Navirack logo files are used. */
export const isDefaultBrand = (b: Branding) => !b.logo && !b.primary_color && b.product_name === DEFAULT_PRODUCT_NAME;

/** WCAG relative luminance of a #rrggbb colour (null when it cannot be read). */
function luminance(hex: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Text colour that reads best on a brand colour: white or the charter's ink, whichever contrasts more. */
export function inkOn(hex: string): string {
  const l = luminance(hex);
  if (l == null) return '#FFFFFF';
  const white = 1.05 / (l + 0.05);
  const ink = (l + 0.05) / (0.0154 + 0.05); // #1A1D45
  return white >= ink ? '#FFFFFF' : '#1A1D45';
}

/** Branding of the platform, or of the reseller whose clients (or host name) we are serving. */
export function useBranding(): Branding {
  const q = useQuery<Branding>({ queryKey: ['branding'], queryFn: () => get('/branding'), staleTime: 5 * 60_000 });
  const b = q.data ?? { product_name: DEFAULT_PRODUCT_NAME, logo: null, primary_color: null, support_email: null, support_url: null };
  useEffect(() => {
    document.title = b.product_name;
    setBrandCss(brandCss(b.primary_color));
  }, [b.product_name, b.primary_color]);
  return b;
}

/**
 * A white label replaces the accent with its own colour, and the indigo shell with a dark neutral tinted by that
 * colour, in both modes: the reseller's clients never see the Navirack identity. Only the accent and shell tokens
 * change, so a theme chosen by the user still sets the rest.
 */
export function brandCss(c: string | null): string {
  if (!c || !/^#[0-9a-fA-F]{6}$/.test(c)) return '';
  const ink = inkOn(c);
  const light = { accent: c, 'accent-ink': ink, 'accent-text': ink === '#FFFFFF' ? c : `color-mix(in oklab, ${c} 55%, black)`, shell: `color-mix(in oklab, ${c} 14%, #17181f)`, 'shell-ink': '#FFFFFF', 'shell-muted': '#C9CBD3' };
  const dark = { accent: c, 'accent-ink': ink === '#FFFFFF' ? '#FFFFFF' : '#12153A', 'accent-text': ink === '#FFFFFF' ? `color-mix(in oklab, ${c} 45%, white)` : c, shell: `color-mix(in oklab, ${c} 10%, #0b0c12)`, 'shell-ink': '#EEF0F3', 'shell-muted': '#C9CBD3',
    // The Navirack dark mode is indigo through and through: a white label gets neutral greys tinted by its colour.
    bg: `color-mix(in oklab, ${c} 5%, #121317)`, surface: `color-mix(in oklab, ${c} 7%, #1b1c22)`, line: `color-mix(in oklab, ${c} 10%, #2d2f37)`, ink: '#EEF0F3', 'ink-muted': '#A9ADB8' };
  const block = (sel: string, v: Record<string, string>) => `${sel}{${Object.entries(v).map(([k, x]) => `--nv-${k}:${x}`).join(';')}}`;
  return block(':root', light) + block(':root[data-mode="dark"]', dark);
}

/** Square mark: the reseller's logo, or the Navirack prow (light or dark version depending on the background). */
export function BrandMark({ b, size = 'md', onDark = false }: { b: Branding; size?: 'sm' | 'md' | 'lg'; onDark?: boolean }) {
  const box = size === 'lg' ? 'h-12 w-12' : size === 'sm' ? 'h-7 w-7' : 'h-8 w-8';
  if (b.logo) return <img src={b.logo} alt="" className={`${box} shrink-0 rounded-md bg-white object-contain p-0.5`} />;
  // A white label without a logo never shows the Navirack prow: the initial of its name, on its colour.
  if (!isDefaultBrand(b)) {
    const text = size === 'lg' ? 'text-xl' : size === 'sm' ? 'text-xs' : 'text-sm';
    return <div aria-hidden className={`grid ${box} shrink-0 place-items-center rounded-md bg-brand-600 font-display font-semibold text-brand-ink ${text}`}>{(b.product_name.trim()[0] ?? '?').toUpperCase()}</div>;
  }
  return <img src={onDark ? '/brand/navirack-proue-icone-sombre.svg' : '/brand/navirack-proue-icone-clair.svg'} alt="" className={`${box} shrink-0`} />;
}

/** Full logo (prow and wordmark) for the default brand; mark and product name for a white label. */
export function BrandLogo({ b, onDark = false, className = 'h-8' }: { b: Branding; onDark?: boolean; className?: string }) {
  if (isDefaultBrand(b)) {
    return <img src={onDark ? '/brand/navirack-proue-logo-sombre.svg' : '/brand/navirack-proue-logo-clair.svg'} alt={b.product_name} className={`${className} w-auto`} />;
  }
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <BrandMark b={b} onDark={onDark} />
      <span className="truncate font-display text-[15px] font-semibold tracking-tight">{b.product_name}</span>
    </span>
  );
}
