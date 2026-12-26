/**
 * Resource settings: how hard the panel works in the background, tunable by the server's owner to fit
 * the machine (a small VPS or a large dedicated server). Stored as JSON in navirack_meta; every value has
 * bounds, and a missing or invalid value falls back to its default. Read through a short cache: the
 * worker and the scheduler ask for it on every turn.
 */
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { HttpError } from './core.js';
import { t } from './i18n.js';

export const RESOURCE_KEY = 'resources';

const int = (min: number, max: number, def: number) => z.number().int().min(min).max(max).default(def);

export const resourceSchema = z.object({
  // Operations worker: pause between two polls of the queue, and the longest pause when idle.
  workerIntervalMs: int(250, 10_000, 1000),
  workerIdleMaxMs: int(1000, 60_000, 8000),
  // Scheduler: how often the periodic jobs below are looked at.
  schedulerTickSec: int(5, 300, 15),
  // Heavy jobs (backups, scans, imports, syncs, WordPress updates) running at the same time.
  heavyConcurrency: int(1, 16, 1),
  // Automatic heavy jobs wait while the server is busy (above these thresholds).
  deferWhenBusy: z.boolean().default(true),
  busyCpuPct: int(50, 100, 85),
  busyMemPct: int(50, 100, 92),
  // Large downloads (files, database exports) running at the same time for one client.
  transfersPerClient: int(1, 20, 2),
  // Largest file sent through the panel (file manager, SQL import), in MB: streamed, so it costs disk, not memory.
  uploadMaxMb: int(1, 102_400, 1024),
  // An update of the panel lets the operations in progress finish, up to this long (read by deploy/navirack, wait_idle).
  updateWaitMin: int(1, 10_080, 120),
  // Largest database export sent for an import, in MB: sent in pieces and kept on the site's server until it is loaded.
  dbImportMaxMb: int(1, 10_485_760, 51_200),
  // Periodic jobs, in minutes.
  hostSampleMin: int(1, 60, 1),
  uptimeMin: int(0, 1440, 5),
  usageMin: int(5, 1440, 5),
  reconcileMin: int(1, 60, 5),
  backupsCheckMin: int(1, 60, 5),
  // Nightly jobs, hour in UTC.
  scanHourUtc: int(0, 23, 3),
  wpUpdateHourUtc: int(0, 23, 4),
});

export type Resources = z.infer<typeof resourceSchema>;
export const RESOURCE_DEFAULTS: Resources = resourceSchema.parse({});

/** Keeps every valid stored value and replaces the others by their default. */
export function sanitizeResources(raw: unknown): Resources {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...RESOURCE_DEFAULTS };
  for (const [k, field] of Object.entries(resourceSchema.shape)) {
    const r = (field as z.ZodTypeAny).safeParse(src[k]);
    if (r.success && src[k] !== undefined) out[k] = r.data;
  }
  if ((out.workerIdleMaxMs as number) < (out.workerIntervalMs as number)) out.workerIdleMaxMs = out.workerIntervalMs;
  return out as Resources;
}

const CACHE_MS = 10_000;
const cache = new WeakMap<object, { at: number; value: Resources }>();

export async function getResources(db: Queryable): Promise<Resources> {
  const c = cache.get(db);
  if (c && Date.now() - c.at < CACHE_MS) return c.value;
  let raw: unknown = {};
  try {
    const v = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RESOURCE_KEY])).rows[0]?.value;
    if (v) raw = JSON.parse(v);
  } catch { /* unreadable: defaults */ }
  const value = sanitizeResources(raw);
  cache.set(db, { at: Date.now(), value });
  return value;
}

export const uploadMaxBytes = async (db: Queryable) => (await getResources(db)).uploadMaxMb * 1024 * 1024;

/** Validates a partial change, merges it with the stored settings and saves them. */
export async function saveResources(db: Queryable, change: unknown): Promise<Resources> {
  if (!change || typeof change !== 'object' || Array.isArray(change)) throw new HttpError(422, t('Invalid data'));
  const shape = resourceSchema.shape as Record<string, z.ZodTypeAny>;
  const patch: Record<string, unknown> = {};
  const details: { path: string; message: string }[] = [];
  for (const [k, v] of Object.entries(change as Record<string, unknown>)) {
    if (v === undefined) continue;
    const r = shape[k]?.safeParse(v);
    if (!r) details.push({ path: k, message: 'unknown setting' });
    else if (!r.success) details.push({ path: k, message: r.error.issues[0]?.message ?? 'invalid' });
    else patch[k] = r.data;
  }
  if (details.length) throw new HttpError(422, t('Invalid data'), details);
  const next = sanitizeResources({ ...(await getResources(db)), ...patch });
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [RESOURCE_KEY, JSON.stringify(next)]);
  cache.set(db, { at: Date.now(), value: next });
  return next;
}
