import { useEffect, useRef, useState } from 'react';
import { t } from '../i18n';

/**
 * Single-series line/area chart in plain SVG (no chart library): own y-axis, recessive grid, 2px line,
 * optional dashed reference (capacity), crosshair + tooltip on hover/touch, text summary for screen readers.
 */
export function LineChart({ title, points, unit, max, reference, referenceLabel, format = (v: number) => String(v), extra }: {
  title: string; points: { t: string; v: number | null }[]; unit: string; max?: number; reference?: number | null; referenceLabel?: string;
  format?: (v: number) => string; extra?: (i: number) => string | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const H = 140, L = 44, R = 8, T = 10, B = 22;
  const vals = points.map((p) => p.v).filter((v): v is number => v != null);
  const top = max ?? niceCeil(Math.max(reference ?? 0, ...vals, 1) * 1.05);
  const x = (i: number) => L + (points.length <= 1 ? 0 : (i * (w - L - R)) / (points.length - 1));
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  let d = '';
  points.forEach((p, i) => { if (p.v == null) return; d += `${d && points[i - 1]?.v != null ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`; });
  const area = vals.length > 1 ? `${d}L${x(points.length - 1)},${y(0)}L${x(points.findIndex((p) => p.v != null))},${y(0)}Z` : '';
  const ticks = [0, top / 2, top];
  const time = (t: string) => new Date(t).toLocaleString('fr-FR', points.length > 100 || (points.length > 1 && Date.parse(points.at(-1)!.t) - Date.parse(points[0].t) < 2 * 86400_000) ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit' });
  const last = vals.at(-1), peak = vals.length ? Math.max(...vals) : null;
  const onMove = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    const i = Math.round(((clientX - r.left - L) / (w - L - R)) * (points.length - 1));
    setHover(points.length ? Math.min(points.length - 1, Math.max(0, i)) : null);
  };
  const hp = hover != null ? points[hover] : null;
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1 flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-stone-700">{title}</span>
        <span className="text-stone-500">{last != null ? <>actuel <b className="text-stone-800">{format(last)} {unit}</b>{peak != null && <> · pic {format(peak)} {unit}</>}</> : t('no measurements yet')}</span>
      </figcaption>
      <div ref={box} className="relative select-none" onMouseMove={(e) => onMove(e.clientX)} onMouseLeave={() => setHover(null)} onTouchMove={(e) => onMove(e.touches[0].clientX)} onTouchEnd={() => setHover(null)}>
        <svg width={w} height={H} role="img" aria-label={`${title} : ${vals.length} mesures${last != null ? `, actuel ${format(last)} ${unit}, pic ${format(peak!)} ${unit}` : ''}${reference ? `, capacité ${format(reference)} ${unit}` : ''}`}>
          {ticks.map((v, i) => (
            <g key={i}><line x1={L} x2={w - R} y1={y(v)} y2={y(v)} stroke="currentColor" className="text-stone-200" strokeWidth={1} />
              <text x={L - 6} y={y(v) + 3} textAnchor="end" className="fill-stone-400 text-[10px] tabular-nums">{format(Math.round(v * 10) / 10)}</text></g>
          ))}
          {reference != null && <g><line x1={L} x2={w - R} y1={y(reference)} y2={y(reference)} stroke="currentColor" className="text-stone-400" strokeDasharray="4 3" strokeWidth={1} />
            <text x={w - R} y={y(reference) - 4} textAnchor="end" className="fill-stone-500 text-[10px]">{referenceLabel ?? t('capacity')}</text></g>}
          {area && <path d={area} className="fill-chart/8" />}
          {d && <path d={d} fill="none" stroke="currentColor" className="text-chart" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />}
          {points.length > 1 && <>
            <text x={L} y={H - 6} className="fill-stone-400 text-[10px]">{time(points[0].t)}</text>
            <text x={w - R} y={H - 6} textAnchor="end" className="fill-stone-400 text-[10px]">{time(points.at(-1)!.t)}</text>
          </>}
          {hp && hp.v != null && <g>
            <line x1={x(hover!)} x2={x(hover!)} y1={T} y2={H - B} stroke="currentColor" className="text-stone-400" strokeWidth={1} />
            <circle cx={x(hover!)} cy={y(hp.v)} r={4} className="fill-chart stroke-surface" strokeWidth={2} />
          </g>}
        </svg>
        {hp && hp.v != null && (
          <div className="pointer-events-none absolute top-0 z-10 rounded-md border border-stone-200 bg-surface px-2 py-1 text-xs shadow-sm"
            style={{ left: Math.min(Math.max(x(hover!) - 70, 0), w - 150) }}>
            <div className="text-stone-500">{new Date(hp.t).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}</div>
            <div className="font-medium text-stone-800">{format(hp.v)} {unit}</div>
            {extra?.(hover!) && <div className="text-stone-500">{extra(hover!)}</div>}
          </div>
        )}
      </div>
    </figure>
  );
}

/** Smallest "round" value (1, 2, 2.5, 5 × 10^n) at or above v, so axis labels read cleanly. */
function niceCeil(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
