/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week), evaluated in UTC.
 * Supports `*`, lists `a,b`, ranges `a-b`, steps `*\/n` and `a-b/n`, and Sunday as 0 or 7.
 * When both day fields are restricted, a date matches if either matches (Vixie cron rule).
 */
import { t } from './i18n.js';
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const NAMES = ['minute', 'heure', t('day of the month'), 'mois', t('day of the week')];

export interface Cron { sets: Set<number>[]; domStar: boolean; dowStar: boolean }

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(t('5 fields expected: minute hour day month day-of-week'));
  const sets = parts.map((p, i) => {
    const [lo, hi] = RANGES[i];
    const set = new Set<number>();
    for (const item of p.split(',')) {
      const m = item.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
      if (!m) throw new Error(`${NAMES[i]} invalide : « ${item} »`);
      const step = m[2] ? Number(m[2]) : 1;
      if (step < 1) throw new Error(t('{value}: invalid step', { value: NAMES[i] }));
      let a = lo, b = hi;
      if (m[1] !== '*') { [a, b] = m[1].includes('-') ? m[1].split('-').map(Number) as [number, number] : [Number(m[1]), m[2] ? hi : Number(m[1])]; }
      if (a < lo || b > hi || a > b) throw new Error(`${NAMES[i]} hors limites (${lo}-${hi}) : « ${item} »`);
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  });
  return { sets, domStar: parts[2] === '*', dowStar: parts[4] === '*' };
}

function matches(c: Cron, d: Date): boolean {
  const [min, hour, dom, mon, dow] = c.sets;
  if (!min.has(d.getUTCMinutes()) || !hour.has(d.getUTCHours()) || !mon.has(d.getUTCMonth() + 1)) return false;
  const domOk = dom.has(d.getUTCDate()), dowOk = dow.has(d.getUTCDay());
  if (c.domStar || c.dowStar) return domOk && dowOk;
  return domOk || dowOk;
}

/** Next matching minute strictly after `from`. */
export function nextRun(expr: string | Cron, from: Date): Date {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(from.getTime());
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (matches(c, d)) return d;
    d.setUTCMinutes(d.getUTCMinutes() + 1);
  }
  throw new Error(t('No run in the coming year'));
}

/** Smallest gap between two runs over the next day — used to enforce a minimum interval. */
export function minIntervalMinutes(expr: string, from = new Date('2026-01-05T00:00:00Z')): number {
  const c = parseCron(expr);
  let prev = nextRun(c, from), min = Infinity;
  for (let i = 0; i < 300; i++) {
    const n = nextRun(c, prev);
    min = Math.min(min, (n.getTime() - prev.getTime()) / 60_000);
    if (n.getTime() - from.getTime() > 8 * 24 * 3600_000) break;
    prev = n;
  }
  return min;
}

/** Plain-French description for the common cases; falls back to the expression. */
export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = p;
  const days = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  const at = (hh: string, mm: string) => `${hh.padStart(2, '0')} h ${mm.padStart(2, '0')}`;
  if (mon !== '*') return expr;
  if (/^\*\/\d+$/.test(mi) && h === '*' && dom === '*' && dow === '*') return t('Every {value} minutes', { value: mi.slice(2) });
  if (/^\d+$/.test(mi) && h === '*' && dom === '*' && dow === '*') return mi === '0' ? t('Every hour') : t('Every hour at minute {mi}', { mi });
  if (/^\d+$/.test(mi) && /^\*\/\d+$/.test(h) && dom === '*' && dow === '*') return t('Every {value} hours (at minute {mi})', { value: h.slice(2), mi });
  if (/^\d+$/.test(mi) && /^\d+$/.test(h) && dom === '*' && dow === '*') return t('Every day at {value} (UTC)', { value: at(h, mi) });
  if (/^\d+$/.test(mi) && /^\d+$/.test(h) && dom === '*' && /^[0-7]$/.test(dow)) return t('Every {value} at {value2} (UTC)', { value: days[Number(dow) % 7], value2: at(h, mi) });
  if (/^\d+$/.test(mi) && /^\d+$/.test(h) && /^\d+$/.test(dom) && dow === '*') return t('On day {dom} of each month at {value} (UTC)', { dom, value: at(h, mi) });
  return expr;
}
