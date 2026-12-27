/** Backup destinations (staff), schedules per environment, keep-or-revert restores, platform-wide backups. */
import { auditChanges } from '../lib/audit-diff.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff, requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, encryptSecret, HttpError, notFound } from '../lib/core.js';
import { PROVIDERS, repositoryOf, targetSchema } from '../lib/backup-targets.js';
import { backupMode, cancelWaiting, getBackupPolicy, hoursOf, saveBackupPolicy } from '../services/backup-policy.js';
import { getLocalRotation, LOCAL_ROTATION_DEFAULTS, saveLocalRotation, targetSpec } from '../services/backups.js';
import { enqueue } from '../services/operations.js';
import { assertNotMoving } from '../services/server-move.js';
import { hoursSchema } from '../lib/scan-schedule.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const pid = (req: FastifyRequest) => id.parse((req.params as { id: string }).id);
const TARGET_COLS = `id, name, provider, endpoint, bucket, region, prefix, access_key, is_default, last_check_at, last_check_ok, last_check_detail, integrity_at, integrity_ok, integrity_detail, created_at`;

export function registerBackups(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  /** S3 storages already declared in Coolify: endpoint, bucket and region prefilled for a Navirack destination (keys are never returned by Coolify). */
  app.get('/api/backup-targets/engine-storages', async (req) => {
    const a = req.actor; if (!a) throw new HttpError(401, t('Not signed in')); requireStaff(a);
    if (!ctx.orch.listS3Storages) return [];
    try { return await ctx.orch.listS3Storages(); } catch (e) { throw new HttpError(502, (e as Error).message); }
  });

  // ------------------------------------------------------------------ general switch and platform schedule
  app.get('/api/backup-policy', async (req) => {
    requireStaff(me(req));
    const policy = await getBackupPolicy(db);
    const envs = (await db.query(`SELECT backup_off, backup_hours, backup_hour FROM environments WHERE orchestrator_ref IS NOT NULL`)).rows;
    const count = (m: string) => envs.filter((e: any) => backupMode(e) === m).length;
    const last = (await db.query(`SELECT max(finished_at) FILTER (WHERE status='succeeded') AS ok_at,
                                         count(*) FILTER (WHERE status='failed' AND created_at > now() - interval '24 hours')::int AS failed_24h,
                                         count(*) FILTER (WHERE status IN ('succeeded') AND created_at > now() - interval '24 hours')::int AS ok_24h,
                                         COALESCE(sum(size_bytes) FILTER (WHERE status='succeeded'), 0)::bigint AS bytes,
                                         count(*) FILTER (WHERE status='succeeded')::int AS kept FROM backups`)).rows[0];
    const { getPanelBackupSchedule } = await import('../services/panel-backup.js');
    const { getVerifySettings } = await import('../services/backup-verify.js');
    const [panel, verify] = [await getPanelBackupSchedule(db), await getVerifySettings(db)];
    const change = (await db.query(`SELECT a.at, u.name AS by FROM audit_events a LEFT JOIN users u ON u.id=a.actor_id WHERE a.action IN ('backup.automatic_on','backup.automatic_off') ORDER BY a.id DESC LIMIT 1`)).rows[0] ?? null;
    const { getMailBackupPolicy } = await import('../services/mail-backup.js');
    const mailPolicy = await getMailBackupPolicy(db);
    const mail = (await db.query(`SELECT count(*)::int AS mailboxes, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM mail_archives a JOIN mail_backups b ON b.archive_id=a.id
                                     WHERE a.mailbox_id=m.id AND b.status='succeeded' AND b.finished_at > now() - interval '48 hours'))::int AS saved FROM mailboxes m`)).rows[0];
    return { ...policy, mail: { ...mail, enabled: mailPolicy.enabled, hours: mailPolicy.hours }, environments: { total: envs.length, default: count('default'), custom: count('custom'), off: count('off') },
      activity: { ...last, bytes: Number(last.bytes) }, panel: { enabled: panel.enabled, hour: panel.hour }, tests: { enabled: verify.enabled, hour: verify.hour }, last_change: change };
  });
  app.put('/api/backup-policy', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const before = await getBackupPolicy(db);
    const { policy, cancelled } = await saveBackupPolicy(db, req.body ?? {});
    const who = { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip };
    if (before.enabled !== policy.enabled || before.resumeAt !== policy.resumeAt) {
      await audit(db, { ...who, action: policy.enabled ? 'backup.automatic_on' : 'backup.automatic_off', details: { resumeAt: policy.resumeAt, cancelled } });
    }
    const pick = (p: typeof policy) => ({ hours: p.hours, clientsMayDisable: p.clientsMayDisable });
    if (JSON.stringify(pick(before)) !== JSON.stringify(pick(policy))) {
      await audit(db, { ...who, action: 'backup.policy_updated', details: { ...pick(policy), ...auditChanges(pick(before), pick(policy)) } });
    }
    return { policy, cancelled };
  });

  // ------------------------------------------------------------------ destinations (staff)
  app.get('/api/backup-targets', async (req) => {
    requireStaff(me(req));
    const rows = (await db.query(`SELECT ${TARGET_COLS}, (SELECT count(*)::int FROM backups b WHERE b.target_id=t.id AND b.status='succeeded') AS backups,
                                    (SELECT count(*)::int FROM mail_backups b WHERE b.target_id=t.id AND b.status='succeeded') AS mail_backups
                                    FROM backup_targets t ORDER BY id`)).rows;
    return { providers: PROVIDERS, targets: rows.map((t: any) => ({ ...t, repository: repositoryOf(t), access_key: t.access_key ? `${t.access_key.slice(0, 4)}…` : null })) };
  });
  // Rotation of the backups kept on the server's disk: used whenever no external storage is set as the default.
  app.get('/api/backup-rotation', async (req) => {
    requireStaff(me(req));
    const stats = (await db.query(`SELECT count(*)::int AS backups, COALESCE(sum(size_bytes), 0)::bigint AS bytes FROM backups b
      WHERE b.status='succeeded' AND (b.target_id IS NULL OR b.target_id IN (SELECT id FROM backup_targets WHERE provider='local'))`)).rows[0];
    const def = (await db.query(`SELECT name, provider FROM backup_targets WHERE is_default LIMIT 1`)).rows[0];
    return { rotation: await getLocalRotation(db), defaults: LOCAL_ROTATION_DEFAULTS, backups: stats.backups, bytes: Number(stats.bytes),
      default_storage: !def || def.provider === 'local' ? 'local' : 'external', default_name: def?.name ?? null };
  });
  app.put('/api/backup-rotation', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const prevRotation = await getLocalRotation(db);
    const rotation = await saveLocalRotation(db, req.body ?? {});
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.rotation_updated', details: { ...rotation, ...auditChanges(prevRotation, rotation) } });
    return { rotation };
  });
  app.post('/api/backup-targets', async (req) => {
    const a = me(req); requireStaff(a);
    const b = targetSchema.parse(req.body);
    const repoPassword = randomBytes(24).toString('base64url');
    const s3 = b.provider !== 'local' ? b : null;
    const first = (await db.query(`SELECT count(*)::int AS n FROM backup_targets`)).rows[0].n === 0;
    const t = (await db.query(
      `INSERT INTO backup_targets (name, provider, endpoint, bucket, region, prefix, access_key, secret_enc, repo_password_enc, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${TARGET_COLS}`,
      [b.name, b.provider, s3?.endpoint ?? null, s3?.bucket ?? null, s3?.region ?? null, b.prefix, s3?.access_key ?? null,
        s3 ? encryptSecret(ctx.cfg.appKey, s3.secret_key) : null, encryptSecret(ctx.cfg.appKey, repoPassword), first])).rows[0];
    const check = await ctx.agent.checkTarget((await targetSpec(ctx, t.id))!).catch((e) => ({ ok: false, detail: (e as Error).message }));
    await db.query(`UPDATE backup_targets SET last_check_at=now(), last_check_ok=$2, last_check_detail=$3 WHERE id=$1`, [t.id, check.ok, check.detail]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.target_created', details: { name: b.name, provider: b.provider, ok: check.ok } });
    return { ...t, repository: repositoryOf(t), check, recovery_kit: recoveryKit(t, repoPassword) };
  });
  app.post('/api/backup-targets/:id/check', async (req) => {
    const a = me(req); requireStaff(a);
    const spec = await targetSpec(ctx, pid(req));
    if (!spec) throw notFound('Destination');
    const check = await ctx.agent.checkTarget(spec).catch((e) => ({ ok: false, detail: (e as Error).message }));
    await db.query(`UPDATE backup_targets SET last_check_at=now(), last_check_ok=$2, last_check_detail=$3 WHERE id=$1`, [spec.id, check.ok, check.detail]);
    return check;
  });
  app.post('/api/backup-targets/:id/default', async (req) => {
    const a = me(req); requireStaff(a);
    const tid = pid(req);
    await db.tx(async (q) => {
      if (!(await q.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [tid])).rows.length) throw notFound('Destination');
      await q.query(`UPDATE backup_targets SET is_default=false WHERE is_default`);
      await q.query(`UPDATE backup_targets SET is_default=true WHERE id=$1`, [tid]);
    });
    await audit(db, { actorId: a.id, ip: a.ip, action: 'backup.target_default', details: { id: tid } });
    return { ok: true };
  });
  // The recovery kit (repository + password) is what lets you restore on a brand-new server: keep it off this server.
  app.get('/api/backup-targets/:id/recovery-kit', async (req, reply) => {
    const a = me(req); requireStaff(a);
    const t = (await db.query(`SELECT * FROM backup_targets WHERE id=$1`, [pid(req)])).rows[0];
    if (!t) throw notFound('Destination');
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.recovery_kit_downloaded', details: { id: t.id, name: t.name } });
    const { decryptSecret } = await import('../lib/core.js');
    reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="navirack-kit-de-reprise-${t.id}.txt"`).header('cache-control', 'no-store');
    return recoveryKit(t, decryptSecret(ctx.cfg.appKey, t.repo_password_enc));
  });
  app.delete('/api/backup-targets/:id', async (req) => {
    const a = me(req); requireStaff(a);
    const target = (await db.query(`SELECT t.*, (SELECT count(*)::int FROM backups b WHERE b.target_id=t.id AND b.status='succeeded')
                                             + (SELECT count(*)::int FROM mail_backups b WHERE b.target_id=t.id AND b.status='succeeded') AS used FROM backup_targets t WHERE id=$1`, [pid(req)])).rows[0];
    if (!target) throw notFound('Destination');
    // Their files are still there: without the destination, nothing could remove them any more.
    const erasing = (await db.query(`SELECT (SELECT count(*) FROM backups WHERE target_id=$1 AND status='expired' AND deleted_at IS NOT NULL AND snapshot_ref IS NOT NULL)
                                          + (SELECT count(*) FROM mail_backups WHERE target_id=$1 AND status='expired' AND deleted_at IS NOT NULL AND snapshot_ref IS NOT NULL)
                                          + (SELECT count(*) FROM platform_backups WHERE target_id=$1 AND deleted_at IS NOT NULL AND panel_ref IS NOT NULL) AS n`, [target.id])).rows[0].n;
    if (target.used === 0 && Number(erasing) > 0) throw new HttpError(409, t('{n} deleted backup(s) are still being erased from this destination: try again once it is done', { n: Number(erasing) }));
    if (target.used > 0) throw new HttpError(409, t('{used} usable backup(s) are on this destination: choose another default one and wait for them to expire', { used: target.used }));
    await db.query(`DELETE FROM backup_targets WHERE id=$1`, [target.id]);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'backup.target_deleted', details: { name: target.name } });
    return { ok: true };
  });

  // ------------------------------------------------------------------ verified backups (restore drills, integrity checks)
  app.get('/api/backup-verify', async (req) => {
    requireStaff(me(req));
    const { getVerifySettings, VERIFY_DEFAULTS } = await import('../services/backup-verify.js');
    const stats = (await db.query(`SELECT count(DISTINCT environment_id) FILTER (WHERE verify_status='ok' AND verified_at > now() - interval '8 days')::int AS verified,
                                          count(DISTINCT environment_id) FILTER (WHERE verify_status='failed' AND verified_at > now() - interval '8 days')::int AS failed
                                     FROM backups`)).rows[0];
    const total = (await db.query(`SELECT count(DISTINCT environment_id)::int AS n FROM backups WHERE status='succeeded' AND snapshot_ref IS NOT NULL`)).rows[0].n;
    const failures = (await db.query(`SELECT b.id, b.environment_id, b.verified_at, b.verify_detail->>'error' AS error, s.name AS site, e.name AS environment
                                        FROM backups b JOIN environments e ON e.id=b.environment_id JOIN sites s ON s.id=e.site_id
                                       WHERE b.verify_status='failed' AND b.verified_at > now() - interval '8 days'
                                         AND NOT EXISTS (SELECT 1 FROM backups x WHERE x.environment_id=b.environment_id AND x.verify_status='ok' AND x.verified_at > b.verified_at)
                                       ORDER BY b.verified_at DESC LIMIT 20`)).rows;
    const builtIn = (await db.query(`SELECT value FROM navirack_meta WHERE key='backup-integrity-builtin'`)).rows[0]?.value;
    return { settings: await getVerifySettings(db), defaults: VERIFY_DEFAULTS, environments: { total, verified: stats.verified, failed: stats.failed }, failures,
      builtin_integrity: builtIn ? JSON.parse(builtIn) : null };
  });
  app.put('/api/backup-verify', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { getVerifySettings, saveVerifySettings } = await import('../services/backup-verify.js');
    const before = await getVerifySettings(db);
    const settings = await saveVerifySettings(db, req.body ?? {});
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.verify_settings_updated', details: settings });
    return { settings, before };
  });
  /** Integrity check of every destination now (superadmin). */
  app.post('/api/backup-verify/integrity', async (req) => {
    const a = me(req); requireSuperadmin(a);
    if ((await db.query(`SELECT 1 FROM operations WHERE kind='backup-integrity' AND status IN ('queued','running') LIMIT 1`)).rows.length) throw new HttpError(409, t('A check is already running'));
    const { getVerifySettings } = await import('../services/backup-verify.js');
    const s = await getVerifySettings(db);
    const op = (await db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'backup-integrity',$1,$2) RETURNING id`,
      [JSON.stringify({ subset: s.integritySubset || 5 }), a.id])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, action: 'backup.integrity_requested', details: { subset: s.integritySubset || 5 } });
    return { operationId: op.id };
  });
  /** Restore drill of one backup now: restored aside and checked, the site is not touched. */
  app.post('/api/backups/:id/verify', async (req) => {
    const a = me(req);
    const b = (await db.query(`SELECT * FROM backups WHERE id=$1`, [pid(req)])).rows[0];
    if (!b) throw notFound(t('Backup'));
    const env = await envFor(db, a, b.environment_id, 'backups.restore');
    if (b.status !== 'succeeded' || !b.snapshot_ref) throw new HttpError(409, t('This backup is not usable'));
    if ((await db.query(`SELECT 1 FROM operations WHERE environment_id=$1 AND kind='backup-verify' AND status IN ('queued','running')`, [env.id])).rows.length) throw new HttpError(409, t('A restore test is already running for this site'));
    const op = await enqueue(db, env.id, 'backup-verify', { backupId: b.id }, a.id);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'backup.verify_requested', details: { backupId: b.id } });
    return { operationId: op.id };
  });

  // ------------------------------------------------------------------ schedule per environment
  const settings = async (env: any, a: Actor) => {
    const plan = (await db.query(`SELECT p.backups_per_day_max, p.backup_retention_days FROM sites s JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE s.id=$1`, [env.site_id])).rows[0];
    const target = (await db.query(env.backup_target_id ? `SELECT provider FROM backup_targets WHERE id=$1` : `SELECT provider FROM backup_targets WHERE is_default LIMIT 1`,
      env.backup_target_id ? [env.backup_target_id] : [])).rows[0];
    const storage = !target || target.provider === 'local' ? 'local' : 'external';
    const policy = await getBackupPolicy(db);
    const max = isStaff(a) ? 24 : plan.backups_per_day_max;
    return { mode: backupMode(env), hours: hoursOf(env, policy, plan.backups_per_day_max), platform_hours: policy.hours.slice(0, plan.backups_per_day_max),
      may_disable: isStaff(a) || policy.clientsMayDisable, platform_enabled: policy.enabled, platform_resume_at: policy.resumeAt,
      keep_last: env.backup_keep_last, target_id: isStaff(a) ? env.backup_target_id : undefined,
      max_per_day: max, retention_days: plan.backup_retention_days,
      storage, rotation: storage === 'local' ? await getLocalRotation(db) : null };
  };
  app.get('/api/environments/:id/backup-settings', async (req) => {
    const a = me(req);
    return settings(await envFor(db, a, pid(req), 'backups.read'), a);
  });
  app.put('/api/environments/:id/backup-settings', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, pid(req), 'backups.restore');
    const cur = await settings(env, a);
    const b = z.object({
      // Left out by callers written before the switch: their hours are the site's own.
      mode: z.enum(['default', 'custom', 'off']).default('custom'),
      hours: hoursSchema.optional(),
      keep_last: z.number().int().min(1).max(500).nullable(),
      target_id: z.number().int().positive().nullable().optional(),
    }).parse(req.body);
    if (b.mode === 'custom' && !b.hours) throw new HttpError(422, t('Choose at least one hour'));
    if (b.mode === 'custom' && b.hours!.length > cur.max_per_day) throw new HttpError(422, t('Your plan allows at most {max_per_day} backup(s) per day', { max_per_day: cur.max_per_day }));
    if (b.mode === 'off' && cur.mode !== 'off' && !cur.may_disable) throw new HttpError(403, t('Your host does not let you switch the automatic backups off'));
    if (b.target_id !== undefined && !isStaff(a)) throw new HttpError(403, t('Only the team chooses the backup destination'));
    if (b.target_id && !(await db.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [b.target_id])).rows.length) throw notFound('Destination');
    // Switched off, a site keeps the hours it had for the day its backups come back.
    const next = b.mode === 'off' ? { backup_off: true, backup_hours: env.backup_hours ?? null, backup_hour: env.backup_hour }
      : { backup_off: false, backup_hours: b.mode === 'custom' ? b.hours! : null, backup_hour: b.mode === 'custom' ? env.backup_hour : 2 };
    await db.query(`UPDATE environments SET backup_hours=$2, backup_keep_last=$3, backup_target_id = CASE WHEN $4::boolean THEN $5::int ELSE backup_target_id END, backup_off=$6, backup_hour=$7 WHERE id=$1`,
      [env.id, next.backup_hours, b.keep_last, b.target_id !== undefined, b.target_id ?? null, next.backup_off, next.backup_hour]);
    if (b.mode === 'off') await cancelWaiting(db, env.id);
    const target_id = b.target_id === undefined ? env.backup_target_id : b.target_id;
    const after = await settings({ ...env, ...next, backup_keep_last: b.keep_last, backup_target_id: target_id }, a);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'backup.schedule_updated', details: { mode: after.mode, hours: after.hours, keep_last: b.keep_last,
      ...auditChanges({ mode: cur.mode, hours: cur.hours, keep_last: cur.keep_last, target_id: env.backup_target_id }, { mode: after.mode, hours: after.hours, keep_last: b.keep_last, target_id }) } });
    return after;
  });

  // ------------------------------------------------------------------ keep or revert a restore
  app.get('/api/environments/:id/restores/open', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, pid(req), 'backups.read');
    return (await db.query(`SELECT r.*, b.created_at AS backup_date, b.kind AS backup_kind FROM restores r LEFT JOIN backups b ON b.id=r.backup_id
                              WHERE r.environment_id=$1 AND r.status IN ('to_decide','reverting','revert_failed') ORDER BY r.id DESC LIMIT 1`, [env.id])).rows[0] ?? null;
  });
  const decide = async (req: FastifyRequest, action: 'keep' | 'revert') => {
    const a = me(req);
    const r = (await db.query(`SELECT * FROM restores WHERE id=$1`, [pid(req)])).rows[0];
    if (!r) throw notFound('Restauration');
    const env = await envFor(db, a, r.environment_id, 'backups.restore');
    if (r.status !== 'to_decide') throw new HttpError(409, t('This restore was already decided'));
    if (action === 'keep') {
      await db.query(`UPDATE restores SET status='kept', decided_by=$2, decided_at=now() WHERE id=$1`, [r.id, a.id]);
    } else {
      await assertNotMoving(db, env.id);
      await db.query(`UPDATE restores SET status='reverting', decided_by=$2 WHERE id=$1`, [r.id, a.id]);
      await enqueue(db, env.id, 'restore-revert', { restoreId: r.id }, a.id);
    }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: action === 'keep' ? 'backup.restore_kept' : 'backup.restore_revert_requested', details: { restoreId: r.id } });
    return { ok: true };
  };
  app.post('/api/restores/:id/keep', (req) => decide(req, 'keep'));
  app.post('/api/restores/:id/revert', (req) => decide(req, 'revert'));

  // ------------------------------------------------------------------ platform-wide backups (staff)
  app.get('/api/platform-backups', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT p.*, t.name AS target_name, u.name AS author,
                                   (SELECT count(*)::int FROM backups b WHERE b.platform_backup_id=p.id) AS sites_total,
                                   (SELECT count(*)::int FROM backups b WHERE b.platform_backup_id=p.id AND b.status='succeeded') AS sites_ok,
                                   (SELECT COALESCE(sum(size_bytes),0)::bigint FROM backups b WHERE b.platform_backup_id=p.id) AS sites_bytes
                              FROM platform_backups p LEFT JOIN backup_targets t ON t.id=p.target_id LEFT JOIN users u ON u.id=p.created_by
                             WHERE p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 50`)).rows;
  });
  app.post('/api/platform-backups', async (req) => {
    const a = me(req); requireStaff(a);
    const b = z.object({ note: z.string().trim().max(200).optional(), target_id: z.number().int().positive().nullable().optional(), scope: z.enum(['all', 'panel']).default('all') }).parse(req.body ?? {});
    if ((await db.query(`SELECT 1 FROM platform_backups WHERE status IN ('queued','running')`)).rows.length) throw new HttpError(409, t('A platform backup is already running'));
    const target = b.target_id ?? (await db.query(`SELECT id FROM backup_targets WHERE is_default`)).rows[0]?.id ?? null;
    const p = (await db.query(`INSERT INTO platform_backups (note, target_id, created_by, scope) VALUES ($1,$2,$3,$4) RETURNING *`, [b.note ?? null, target, a.id, b.scope])).rows[0];
    await db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'platform-backup',$1,$2)`, [JSON.stringify({ platformBackupId: p.id }), a.id]);
    const { nudgeWorker } = await import('../services/operations.js');
    setTimeout(nudgeWorker, 50);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.platform_requested', details: { id: p.id } });
    return p;
  });
  // Nightly backup of the panel (database and secrets): when, where, how long the rows are kept.
  app.get('/api/platform-backups/schedule', async (req) => {
    requireStaff(me(req));
    const { getPanelBackupSchedule } = await import('../services/panel-backup.js');
    const last = (await db.query(`SELECT p.id, p.status, p.created_at, p.finished_at, p.panel_bytes, p.error, t.name AS target_name, t.provider
                                    FROM platform_backups p LEFT JOIN backup_targets t ON t.id=p.target_id WHERE p.deleted_at IS NULL AND (p.panel_ref IS NOT NULL OR p.status='failed')
                                   ORDER BY p.id DESC LIMIT 1`)).rows[0] ?? null;
    return { schedule: await getPanelBackupSchedule(db), last };
  });
  app.put('/api/platform-backups/schedule', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { panelBackupSchema, setPanelBackupSchedule } = await import('../services/panel-backup.js');
    const s = panelBackupSchema.parse(req.body ?? {});
    if (s.targetId && !(await db.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [s.targetId])).rows.length) throw notFound(t('Backup destination'));
    await setPanelBackupSchedule(db, s);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.panel_schedule_changed', details: s });
    return { schedule: s };
  });
  // Restores every site of a platform backup (each with its own safety backup); keep or revert them together.
  app.post('/api/platform-backups/:id/restore', async (req) => {
    const a = me(req); requireStaff(a);
    const b = z.object({ confirm: z.literal('RESTAURER', { message: t('Type RESTAURER to confirm') }) }).parse(req.body ?? {});
    void b;
    const p = (await db.query(`SELECT * FROM platform_backups WHERE id=$1`, [pid(req)])).rows[0];
    if (!p || p.deleted_at) throw notFound('Sauvegarde globale');
    if (!['succeeded', 'partial'].includes(p.status)) throw new HttpError(409, t('This platform backup is not finished'));
    const items = (await db.query(`SELECT b.id, b.environment_id FROM backups b JOIN environments e ON e.id=b.environment_id WHERE b.platform_backup_id=$1 AND b.status='succeeded'
                                    AND NOT EXISTS (SELECT 1 FROM move_items i WHERE i.environment_id=b.environment_id AND i.status IN ('queued','running','waiting','switching'))`, [p.id])).rows;
    if (!items.length) throw new HttpError(409, t('No usable site backup in this set'));
    const pr = (await db.query(`INSERT INTO platform_restores (platform_backup_id, created_by) VALUES ($1,$2) RETURNING id`, [p.id, a.id])).rows[0];
    for (const it of items) await enqueue(db, it.environment_id, 'restore', { backupId: it.id, platformRestoreId: pr.id }, a.id);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'backup.platform_restore_requested', details: { platformBackupId: p.id, sites: items.length } });
    return { platform_restore_id: pr.id, sites: items.length };
  });
  app.get('/api/platform-restores', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT pr.*, count(r.id)::int AS total,
                                   count(r.id) FILTER (WHERE r.status='to_decide')::int AS to_decide,
                                   count(r.id) FILTER (WHERE r.status IN ('reverting','reverted'))::int AS reverted,
                                   min(r.decide_before) AS decide_before
                              FROM platform_restores pr LEFT JOIN restores r ON r.platform_restore_id=pr.id
                             GROUP BY pr.id ORDER BY pr.id DESC LIMIT 20`)).rows;
  });
  app.post('/api/platform-restores/:id/:action', async (req) => {
    const a = me(req); requireStaff(a);
    const action = z.enum(['keep', 'revert']).parse((req.params as any).action);
    const list = (await db.query(`SELECT r.id, r.environment_id FROM restores r WHERE r.platform_restore_id=$1 AND r.status='to_decide'`, [pid(req)])).rows;
    if (!list.length) throw new HttpError(409, t('Nothing to decide for this platform restore'));
    if (action === 'revert') await assertNotMoving(db, ...list.map((r) => r.environment_id as number));
    for (const r of list) {
      if (action === 'keep') await db.query(`UPDATE restores SET status='kept', decided_by=$2, decided_at=now() WHERE id=$1`, [r.id, a.id]);
      else { await db.query(`UPDATE restores SET status='reverting', decided_by=$2 WHERE id=$1`, [r.id, a.id]); await enqueue(db, r.environment_id, 'restore-revert', { restoreId: r.id }, a.id); }
    }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: action === 'keep' ? 'backup.platform_restore_kept' : 'backup.platform_restore_revert_requested', details: { id: pid(req), sites: list.length } });
    return { ok: true, sites: list.length };
  });
}

function recoveryKit(target: any, repoPassword: string) {
  const repo = repositoryOf(target);
  return [
    t('Navirack: backup recovery kit'),
    '=====================================',
    t('Keep this file OFF the server (password manager, vault). Without it, the backups'),
    t('are encrypted and cannot be read if the server is lost.'),
    '',
    `Destination : ${target.name} (${PROVIDERS[target.provider as keyof typeof PROVIDERS]?.label ?? target.provider})`,
    `RESTIC_REPOSITORY=${repo}`,
    `RESTIC_PASSWORD=${repoPassword}`,
    ...(target.provider === 'local' ? [] : [`AWS_ACCESS_KEY_ID=${target.access_key}`, t('AWS_SECRET_ACCESS_KEY=<the secret key entered at creation>'), ...(target.region ? [`AWS_DEFAULT_REGION=${target.region}`] : [])]),
    '',
    t('On a new server: install Navirack, then'),
    t('  navirack restore-platform --kit <this file>      (panel, then every site from its newest backup)'),
    t('or, by hand with restic:'),
    t('  restic snapshots --tag navirack-panel   (panel database backups)'),
    t('  restic snapshots --tag navirack         (site backups)'),
    '',
  ].join('\n');
}
