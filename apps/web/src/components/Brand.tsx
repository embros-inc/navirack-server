import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';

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

const VARS = ['50', '100', '500', '600', '700', '800', 'hover', 'ink'].map((k) => `--color-brand-${k}`).concat(['--color-shell', '--color-shell-muted']);

/** Branding of the platform, or of the reseller whose clients (or host name) we are serving. */
export function useBranding(): Branding {
  const q = useQuery<Branding>({ queryKey: ['branding'], queryFn: () => get('/branding'), staleTime: 5 * 60_000 });
  const b = q.data ?? { product_name: DEFAULT_PRODUCT_NAME, logo: null, primary_color: null, support_email: null, support_url: null };
  useEffect(() => {
    document.title = b.product_name;
    const s = document.documentElement.style;
    const c = b.primary_color;
    // A white label replaces the saffron accent with its own colour, and the indigo shell with a dark neutral
    // tinted by that colour: the reseller's clients never see the Navirack identity.
    const ink = c ? inkOn(c) : '';
    const text = c ? (ink === '#FFFFFF' ? c : `color-mix(in oklab, ${c} 55%, black)`) : '';
    const shades: [string, string][] = c ? [
      ['--color-brand-50', `color-mix(in oklab, ${c} 8%, white)`], ['--color-brand-100', `color-mix(in oklab, ${c} 18%, white)`],
      ['--color-brand-500', c], ['--color-brand-600', c],
      ['--color-brand-700', text], ['--color-brand-800', `color-mix(in oklab, ${text} 80%, black)`],
      ['--color-brand-hover', `color-mix(in oklab, ${c} 88%, black)`], ['--color-brand-ink', ink],
      ['--color-shell', `color-mix(in oklab, ${c} 14%, #17181f)`], ['--color-shell-muted', '#C9CBD3'],
    ] : [];
    for (const k of VARS) s.removeProperty(k);
    for (const [k, v] of shades) s.setProperty(k, v);
  }, [b.product_name, b.primary_color]);
  return b;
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
