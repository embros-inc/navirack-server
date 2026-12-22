/**
 * Verified backups: a backup only counts once it has been restored.
 *
 * - Restore drills (operation `backup-verify`): the agent restores a backup aside, checks every file against the
 *   destination, makes sure the database dump is complete and imports it into a scratch database. The site is never
 *   touched. Each night at the chosen hour, up to `perNight` environments are drilled, those verified longest ago
 *   first, on their latest backup. A failure is written to the journal (`backup.verify_failed`), which reaches the
 *   environment's notification channels, and e-mailed to the team.
 * - Integrity checks (operation `backup-integrity`): `restic check` of each destination once a week, reading
 *   `subset` percent of the stored data, so damaged or missing data is found before a restore needs it.
 * Settings (superadmin, Backups page): navirack_meta `backup-verify`.
 */
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { getBackupPolicy } from './backup-policy.js';
import { targetSpec, storedOn } from './backups.js';
import { queueMail } from './mail.js';

/** The team members who hear about failed drills and checks. */
const teamRecipients = async (db: Queryable) => (await db.query(
  `SELECT email FROM users WHERE (role IN ('superadmin','technician') OR staff_role IS NOT NULL) AND NOT disabled`)).rows.map((r: any) => r.email as string);

export const VERIFY_KEY = 'backup-verify';
export const verifySettingsSchema = z.object({
  enabled: z.boolean(),
  /** Hour (UTC) of the nightly drills. */
  hour: z.number().int().min(0).max(23),
  /** Environments drilled per night (the heavy-job limit of Resources still applies). */
  perNight: z.number().int().min(1).max(500),
  /** Import the database dump into a scratch database (proves it loads; uses MariaDB for a while). */
  importDatabase: z.boolean(),
  /** Weekly integrity check of every destination, reading this percentage of the data (0: off). */
  integritySubset: z.number().int().min(0).max(100),
});
export type VerifySettings = z.infer<typeof verifySettingsSchema>;
export const VERIFY_DEFAULTS: VerifySettings = { enabled: true, hour: 4, perNight: 20, importDatabase: true, integritySubset: 5 };

export async function getVerifySettings(db: Queryable): Promise<VerifySettings> {
  try {
    const v = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [VERIFY_KEY])).rows[0]?.value;
    const r = v ? verifySettingsSchema.safeParse({ ...VERIFY_DEFAULTS, ...JSON.parse(v) }) : null;
    if (r?.success) return r.data;
  } catch { /* unreadable: defaults */ }
  return { ...VERIFY_DEFAULTS };
}

export async function saveVerifySettings(db: Queryable, change: unknown): Promise<VerifySettings> {
  const r = verifySettingsSchema.safeParse({ ...(await getVerifySettings(db)), ...(change as object ?? {}) });
  if (!r.success) throw new HttpError(422, t('Invalid data'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [VERIFY_KEY, JSON.stringify(r.data)]);
  return r.data;
}

/** Environments due for tonight's drills: latest usable backup each, verified longest ago (never first). */
export async function scheduleDrills(ctx: Ctx, now: Date): Promise<number> {
  const s = await getVerifySettings(ctx.db);
  if (!s.enabled || now.getUTCHours() !== s.hour || !(await getBackupPolicy(ctx.db, now)).enabled) return 0;
  const { rows } = await ctx.db.query(
    `SELECT DISTINCT ON (b.environment_id) b.environment_id, b.id,
            (SELECT max(v.verified_at) FROM backups v WHERE v.environment_id=b.environment_id) AS last_verified
       FROM backups b JOIN environments e ON e.id=b.environment_id JOIN sites si ON si.id=e.site_id JOIN clients c ON c.id=si.client_id
      WHERE b.status='succeeded' AND b.snapshot_ref IS NOT NULL AND b.kind IN ('scheduled','manual') AND c.status='active'
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.environment_id=b.environment_id AND o.kind='backup-verify' AND o.status IN ('queued','running'))
        AND NOT EXISTS (SELECT 1 FROM backups x WHERE x.environment_id=b.environment_id AND x.verified_at >= $1::timestamptz - interval '20 hours')
      ORDER BY b.environment_id, b.id DESC`, [now.toISOString()]);
  rows.sort((a: any, b: any) => (a.last_verified ? new Date(a.last_verified).getTime() : 0) - (b.last_verified ? new Date(b.last_verified).getTime() : 0));
  const { enqueue } = await import('./operations.js');
  const picked = rows.slice(0, s.perNight);
  for (const r of picked) await enqueue(ctx.db, r.environment_id, 'backup-verify' as any, { backupId: r.id, automatic: true }, null);
  return picked.length;
}

/** Weekly integrity check of every destination (and of the built-in local repository). */
export async function scheduleIntegrity(ctx: Ctx, now = new Date()): Promise<number> {
  const s = await getVerifySettings(ctx.db);
  if (!s.enabled || s.integritySubset === 0 || !(await getBackupPolicy(ctx.db, now)).enabled) return 0;
  if ((await ctx.db.query(`SELECT 1 FROM operations WHERE kind='backup-integrity' AND status IN ('queued','running') LIMIT 1`)).rows.length) return 0;
  // Nothing stored yet: nothing to check.
  if (!(await ctx.db.query(`SELECT 1 FROM backups WHERE status='succeeded' AND snapshot_ref IS NOT NULL LIMIT 1`)).rows.length) return 0;
  await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES (NULL,'backup-integrity',$1)`, [JSON.stringify({ subset: s.integritySubset })]);
  return 1;
}

/** Restore drill of one backup (operation `backup-verify`). */
export async function runBackupVerify(ctx: Ctx, env: any, p: { backupId: number; automatic?: boolean }, by: number | null) {
  const b = (await ctx.db.query(`SELECT * FROM backups WHERE id=$1 AND environment_id=$2`, [p.backupId, env.id])).rows[0];
  if (!b || b.status !== 'succeeded' || !b.snapshot_ref) throw new Error(t('backup not usable'));
  const s = await getVerifySettings(ctx.db);
  const hasDb = (await ctx.db.query(`SELECT 1 FROM databases WHERE environment_id=$1`, [env.id])).rows.length > 0;
  try {
    const r = await ctx.agent.verifyBackup(env.slug, b.snapshot_ref, hasDb && s.importDatabase, await storedOn(ctx, b.target_id));
    await ctx.db.query(`UPDATE backups SET verified_at=now(), verify_status='ok', verify_detail=$2 WHERE id=$1`, [b.id, JSON.stringify(r)]);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'backup.verified', details: { backupId: b.id, files: r.files, bytes: r.bytes, tables: r.tables, durationMs: r.durationMs } });
    ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { id: b.id, verify: 'ok' } });
  } catch (e) {
    const error = (e as Error).message.slice(0, 1000);
    await ctx.db.query(`UPDATE backups SET verified_at=now(), verify_status='failed', verify_detail=$2 WHERE id=$1`, [b.id, JSON.stringify({ error })]);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'backup.verify_failed', details: { backupId: b.id, error } });
    ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { id: b.id, verify: 'failed' } });
    for (const to of await teamRecipients(ctx.db)) await queueMail(ctx.db, to, 'backup.failed', { env: env.slug, error: t('restore drill failed: {error}', { error }) });
    throw e;
  }
}

/** Integrity check of every destination (operation `backup-integrity`). */
export async function runBackupIntegrity(ctx: Ctx, p: { subset?: number }) {
  const subset = Math.min(100, Math.max(1, p.subset ?? VERIFY_DEFAULTS.integritySubset));
  const targets = (await ctx.db.query(`SELECT id, name FROM backup_targets ORDER BY id`)).rows as { id: number; name: string }[];
  const failed: string[] = [];
  // The agent's built-in local repository (no destination declared) is checked too while backups use it.
  const builtIn = (await ctx.db.query(`SELECT 1 FROM backups WHERE target_id IS NULL AND status='succeeded' AND snapshot_ref IS NOT NULL LIMIT 1`)).rows.length > 0;
  for (const tg of [...(builtIn ? [{ id: null as number | null, name: t('Server disk (built-in)') }] : []), ...targets]) {
    let r: { ok: boolean; detail: string };
    try { r = await ctx.agent.checkRepository(await targetSpec(ctx, tg.id), subset); } catch (e) { r = { ok: false, detail: (e as Error).message }; }
    if (tg.id != null) await ctx.db.query(`UPDATE backup_targets SET integrity_at=now(), integrity_ok=$2, integrity_detail=$3 WHERE id=$1`, [tg.id, r.ok, r.detail.slice(0, 2000)]);
    else await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('backup-integrity-builtin',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [JSON.stringify({ at: new Date().toISOString(), ok: r.ok, detail: r.detail.slice(0, 2000) })]);
    await audit(ctx.db, { action: r.ok ? 'backup.integrity_ok' : 'backup.integrity_failed', details: { target: tg.name, subset, detail: r.detail.slice(0, 500) } });
    if (!r.ok) failed.push(tg.name);
  }
  if (failed.length) {
    for (const to of await teamRecipients(ctx.db)) await queueMail(ctx.db, to, 'backup.failed', { env: failed.join(', '), error: t('integrity check failed') });
    throw new Error(t('integrity check failed: {value}', { value: failed.join(', ') }));
  }
}
