import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import { get } from '../api';

export interface Branding { product_name: string; logo: string | null; primary_color: string | null; support_email: string | null; support_url: string | null }

/** Branding of the platform, or of the reseller whose clients (or host name) we are serving. */
export function useBranding(): Branding {
  const q = useQuery<Branding>({ queryKey: ['branding'], queryFn: () => get('/branding'), staleTime: 5 * 60_000 });
  const b = q.data ?? { product_name: 'GSM', logo: null, primary_color: null, support_email: null, support_url: null };
  useEffect(() => {
    document.title = b.product_name;
    const s = document.documentElement.style;
    const c = b.primary_color;
    const shades: [string, string][] = c ? [
      ['50', `color-mix(in oklab, ${c} 8%, white)`], ['100', `color-mix(in oklab, ${c} 18%, white)`],
      ['500', `color-mix(in oklab, ${c} 88%, white)`], ['600', c], ['700', `color-mix(in oklab, ${c} 80%, black)`],
    ] : [];
    for (const k of ['50', '100', '500', '600', '700']) s.removeProperty(`--color-brand-${k}`);
    for (const [k, v] of shades) s.setProperty(`--color-brand-${k}`, v);
  }, [b.product_name, b.primary_color]);
  return b;
}

export function BrandMark({ b, size = 'md' }: { b: Branding; size?: 'sm' | 'md' | 'lg' }) {
  const box = size === 'lg' ? 'h-10 w-10 rounded-xl' : size === 'sm' ? 'h-7 w-7 rounded-md' : 'h-8 w-8 rounded-lg';
  const icon = size === 'lg' ? 'h-5 w-5' : size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4';
  if (b.logo) return <img src={b.logo} alt="" className={`${box} shrink-0 bg-white object-contain p-0.5`} />;
  return <div className={`grid ${box} shrink-0 place-items-center bg-brand-500 text-white`}><Server className={icon} /></div>;
}
