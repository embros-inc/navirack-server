/**
 * Scheduled antivirus scans. The platform owner sets the hours (UTC) at which every site is scanned: at least
 * once a day, so a server with the antivirus on is never left without a daily scan. Each environment follows
 * those hours, sets its own (still at least once a day), or switches its scheduled scan off when the platform
 * lets clients do so. All environments due in the same hour share one server-wide run (ClamAV loads its
 * signatures, about 1 GB, once per server instead of once per site).
 */
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { HttpError } from './core.js';
import { t } from './i18n.js';
import { getResources } from './resources.js';

export const SCAN_SCHEDULE_KEY = 'scan-schedule';

export const hoursSchema = z.array(z.number().int().min(0).max(23)).min(1).max(24)
  .transform((h) => [...new Set(h)].sort((x, y) => x - y));

export const scanScheduleSchema = z.object({
  hours: hoursSchema,
  // Clients may switch the scheduled scan of their own sites off (scans by hand still work).
  clientsMayDisable: z.boolean(),
});
export type ScanSchedule = z.infer<typeof scanScheduleSchema>;
export type ScanMode = 'default' | 'custom' | 'off';

/** Platform schedule; before it was set, the single nightly hour of the Resources settings. */
export async function getScanSchedule(db: Queryable): Promise<ScanSchedule> {
  let raw: any = null;
  try {
    const v = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [SCAN_SCHEDULE_KEY])).rows[0]?.value;
    if (v) raw = JSON.parse(v);
  } catch { /* unreadable: defaults */ }
  const fallback: ScanSchedule = { hours: [(await getResources(db)).scanHourUtc], clientsMayDisable: true };
  const r = scanScheduleSchema.safeParse({ ...fallback, ...(raw ?? {}) });
  return r.success ? r.data : fallback;
}

/**
 * Saves the platform schedule. When clients may no longer switch their scan off, the environments where it was
 * off go back to the platform hours, so that every site is scanned at least once a day again.
 */
export async function saveScanSchedule(db: Queryable, change: unknown): Promise<{ schedule: ScanSchedule; reenabled: number }> {
  const r = scanScheduleSchema.safeParse(change);
  if (!r.success) throw new HttpError(422, t('At least one scan a day is required'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [SCAN_SCHEDULE_KEY, JSON.stringify(r.data)]);
  let reenabled = 0;
  if (!r.data.clientsMayDisable) reenabled = (await db.query(`UPDATE environments SET scan_mode='default' WHERE scan_mode='off' RETURNING id`)).rows.length;
  return { schedule: r.data, reenabled };
}

/** Hours (UTC) at which an environment is scanned, or null when its scheduled scan is off. */
export function effectiveScanHours(env: { scan_mode?: string | null; scan_hours?: number[] | null }, platform: ScanSchedule): number[] | null {
  if (env.scan_mode === 'off') return null;
  if (env.scan_mode === 'custom' && env.scan_hours?.length) return env.scan_hours;
  return platform.hours;
}

/**
 * Queues one server-wide scan for the environments due this hour. An environment is due when this hour is one
 * of its hours and it was neither scanned nor tried since the hour began (a run that fails, antivirus switched
 * off for instance, is not retried on every tick but at its next hour). Returns the number queued.
 */
export async function scheduleScans(db: Queryable, now: Date): Promise<number> {
  if ((await db.query(`SELECT 1 FROM operations WHERE kind='scan-server' AND status IN ('queued','running') LIMIT 1`)).rows.length) return 0;
  const hour = now.getUTCHours();
  const hourStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour));
  const platform = await getScanSchedule(db);
  const { rows } = await db.query(
    `SELECT e.id, e.scan_mode, e.scan_hours FROM environments e
      WHERE e.orchestrator_ref IS NOT NULL AND e.status IN ('running','stopped','sleeping') AND e.scan_mode <> 'off'
        AND NOT EXISTS (SELECT 1 FROM scheduler_runs r WHERE r.job IN ('scan:' || e.id, 'scan-try:' || e.id) AND r.last_run >= $1)`,
    [hourStart.toISOString()]);
  const due = rows.filter((e: any) => effectiveScanHours(e, platform)?.includes(hour)).map((e: any) => e.id as number);
  if (!due.length) return 0;
  await db.query(
    `INSERT INTO scheduler_runs (job, last_run) SELECT 'scan-try:' || x, $2 FROM unnest($1::int[]) x
       ON CONFLICT (job) DO UPDATE SET last_run=EXCLUDED.last_run`, [due, now.toISOString()]);
  await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES (NULL,'scan-server',$1)`, [JSON.stringify({ serverId: null, envIds: due, scheduled: true })]);
  return due.length;
}
