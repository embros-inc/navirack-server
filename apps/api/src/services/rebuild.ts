/**
 * Rebuilding a lost server (`navirack restore-platform`): the panel's database is back on a new server, where none of
 * the sites exists yet. Each site gets back its databases (same names and passwords), its files and data from the
 * backup, then its container: image built again, domains, certificates. A site still there is restored as usual, with
 * a safety backup first.
 */
import { siteDatabase } from './site-database.js';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, decryptSecret } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { DECIDE_DAYS, storedOn } from './backups.js';
import { queueMailRebuild } from './mail-backup.js';

/**
 * Queues the restore of every site of this server from its newest usable backup: one kept off the server first (the
 * others were lost with it). Sites hosted on other servers are alive and stay as they are. What was waiting in the
 * queue when the panel was saved belongs to the lost server: it is taken out.
 */
export async function queueRebuild(db: Queryable) {
  const stale = (await db.query(`UPDATE operations SET status='cancelled', finished_at=now() WHERE status='queued' AND kind <> 'restore' RETURNING id`)).rows.length;
  if (stale) {
    await db.query(`UPDATE backups SET status='failed', finished_at=now(), note=$1 WHERE status='queued'`, [t('Interrupted (server restart).')]);
    await db.query(`UPDATE site_imports SET status='failed', finished_at=now(), error=$1 WHERE status='queued'`, [t('Interrupted (server restart).')]);
    await db.query(`UPDATE deployments SET status='cancelled', finished_at=now() WHERE status='queued'`);
    await db.query(`UPDATE platform_backups SET status='failed', finished_at=now(), error=$1 WHERE status='queued'`, [t('Interrupted (server restart).')]);
  }
  await db.query(`UPDATE move_items SET status = CASE WHEN status='switching' THEN 'copied' ELSE 'failed' END, state='{}', tries=0, error=$1 WHERE status IN ('queued','running','waiting','switching')`, [t('Interrupted (server restart).')]);
  // The panel's copy is taken while its own backup runs: brought back from it, that backup did succeed.
  await db.query(`UPDATE platform_backups p SET error=NULL, finished_at=COALESCE(finished_at, now()),
                         status=CASE WHEN EXISTS (SELECT 1 FROM backups b WHERE b.platform_backup_id=p.id AND b.status='failed') THEN 'partial' ELSE 'succeeded' END
                   WHERE id=(SELECT max(id) FROM platform_backups) AND panel_ref IS NULL AND status IN ('running','failed')`);
  const items = (await db.query(
    `SELECT DISTINCT ON (b.environment_id) b.id, b.environment_id, b.platform_backup_id
       FROM backups b JOIN environments e ON e.id=b.environment_id LEFT JOIN servers s ON s.id=e.server_id LEFT JOIN backup_targets d ON d.id=b.target_id
      WHERE b.status='succeeded' AND b.snapshot_ref IS NOT NULL AND b.kind IN ('scheduled','manual','platform') AND (s.id IS NULL OR s.is_local)
      ORDER BY b.environment_id, (b.verify_status IS DISTINCT FROM 'failed') DESC, (d.id IS NOT NULL AND d.provider <> 'local') DESC, b.id DESC`)).rows;
  const without = (await db.query(
    `SELECT e.slug FROM environments e LEFT JOIN servers s ON s.id=e.server_id
      WHERE e.orchestrator_ref IS NOT NULL AND (s.id IS NULL OR s.is_local) AND NOT (e.id = ANY($1)) ORDER BY e.slug`, [items.map((i: any) => i.environment_id)])).rows.map((r: any) => r.slug as string);
  const mailboxes = await queueMailRebuild(db);
  if (!items.length && !mailboxes) throw new Error(t('no usable backup of the sites'));
  const last = Math.max(0, ...items.map((i: any) => i.platform_backup_id ?? 0)) || null;
  const pr = (await db.query(`INSERT INTO platform_restores (platform_backup_id) VALUES ($1) RETURNING id`, [last])).rows[0];
  for (const it of items) {
    await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES ($1,'restore',$2)`, [it.environment_id, JSON.stringify({ backupId: it.id, platformRestoreId: pr.id, rebuild: true })]);
  }
  return { platformBackupId: last as number | null, platformRestoreId: pr.id as number, sites: items.length, mailboxes, withoutBackup: without };
}

/** The site's files exist on its server. Any other failure (agent stopped…) is not an answer: it is thrown. */
async function hasFiles(ctx: Ctx, slug: string): Promise<boolean> {
  try { await ctx.agent.fsStat(slug, '/'); return true; } catch (e) {
    if (/volume of \S+ not found/.test((e as Error).message)) return false;
    throw e;
  }
}

/** Databases of the site, created again when they are missing, under the names and passwords the site knows. */
async function ensureDatabases(ctx: Ctx, env: any) {
  const d = (await ctx.db.query(`SELECT name, username, password_enc FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  if (d) await ctx.agent.createDatabase(d.name, d.username, decryptSecret(ctx.cfg.appKey, d.password_enc));
  for (const s of (await ctx.db.query(`SELECT id, kind, env_var FROM coolify_services WHERE environment_id=$1 ORDER BY id`, [env.id])).rows) {
    const password = decodeURIComponent(new URL(env.env_vars?.[s.env_var] ?? 'none://').password);
    if (!password || !ctx.orch.createDatabase) throw new Error(t('{kind} database of the site not created again: the variable {envVar} no longer holds its password', { kind: s.kind, envVar: s.env_var }));
    const { SERVICE_KINDS } = await import('../routes/services.js');
    const r = await ctx.orch.createDatabase({ kind: s.kind, projectRef: env.project_ref, serverRef: null, destinationRef: null, name: `navirack-${env.slug}-${s.kind}`.slice(0, 60),
      password, memoryMb: SERVICE_KINDS[s.kind as keyof typeof SERVICE_KINDS].memoryMb, environmentSlug: env.slug });
    await ctx.db.query(`UPDATE coolify_services SET orchestrator_ref=$2 WHERE id=$1`, [s.id, r.ref]);
  }
}

/**
 * The version the site was serving: the last deploy that succeeded or, when that one went back to an older version, the
 * version it went back to. The branch may hold newer commits that were never online, or that failed to deploy.
 */
async function versionOnline(ctx: Ctx, envId: number): Promise<{ git_ref: string | null; commit_sha: string | null } | null> {
  return (await ctx.db.query(
    `WITH RECURSIVE v AS (
       (SELECT id, git_ref, commit_sha, rollback_of FROM deployments WHERE environment_id=$1 AND status='succeeded' ORDER BY id DESC LIMIT 1)
       UNION ALL
       SELECT d.id, d.git_ref, d.commit_sha, d.rollback_of FROM deployments d JOIN v ON d.id=v.rollback_of WHERE v.commit_sha IS NULL)
     SELECT git_ref, commit_sha FROM v ORDER BY id LIMIT 1`, [envId])).rows[0] ?? null;
}

export async function rebuildSite(ctx: Ctx, env: any, backup: any, platformRestoreId: number | null, by: number | null, opId: number) {
  const { createDeployment, markWriting, runBackup, runDeployment, setEnvStatus } = await import('./operations.js');
  const wasStopped = env.status === 'stopped' || (await ctx.db.query(`SELECT status FROM clients WHERE id=$1`, [env.client_id])).rows[0]?.status !== 'active';
  await ensureDatabases(ctx, env);
  const dbName = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0]?.name ?? null;
  let safety: number | null = null;
  if (await hasFiles(ctx, env.slug)) {
    safety = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by, target_id) VALUES ($1,'pre-change',$2,$3,$4) RETURNING id`,
      [env.id, t('Before restoring backup #{backupId}', { backupId: backup.id }), by, backup.target_id])).rows[0].id as number;
    await runBackup(ctx, env, safety);
    await ctx.db.query(`UPDATE backups SET retain_until = GREATEST(retain_until, now() + interval '${DECIDE_DAYS + 7} days') WHERE id=$1`, [safety]);
    await markWriting(ctx, opId, safety);
  }
  await ctx.agent.restore(env.slug, backup.snapshot_ref, await siteDatabase(ctx, dbName), await storedOn(ctx, backup.target_id), { create: true });
  // Nothing to go back to on a new server: the restore is final.
  await ctx.db.query(`UPDATE restores SET status='kept', decided_at=now(), decided_by=$2 WHERE environment_id=$1 AND status='to_decide'`, [env.id, by]);
  const r = (await ctx.db.query(`INSERT INTO restores (environment_id, backup_id, safety_backup_id, platform_restore_id, decide_before, status, decided_at)
                                  VALUES ($1,$2,$3,$4, now() + interval '${DECIDE_DAYS} days', CASE WHEN $3::int IS NULL THEN 'kept' ELSE 'to_decide' END, CASE WHEN $3::int IS NULL THEN now() END) RETURNING id`,
    [env.id, backup.id, safety, platformRestoreId])).rows[0];
  // The data is back and the choice is open: a panel stopped from here on must not undo it (the row above keeps the safety copy).
  await ctx.db.query(`UPDATE operations SET payload = payload - 'safetyBackupId' WHERE id=$1`, [opId]);
  await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'backup.restored', details: { backupId: backup.id, safetyBackupId: safety, restoreId: r.id, rebuilt: !safety } });
  if (env.orchestrator_ref && (await ctx.orch.status(env.orchestrator_ref)) === 'unknown') {
    const last = await versionOnline(ctx, env.id);
    const dep = await createDeployment(ctx, env.id, { trigger: 'manual', authorId: by, gitRef: last?.commit_sha ?? last?.git_ref ?? null, commitSha: last?.commit_sha ?? null, commitMessage: t('Site rebuilt on a new server from backup #{id}', { id: backup.id }), inline: true });
    await runDeployment(ctx, { ...env, status: 'provisioning' }, dep.id);
    if ((await ctx.db.query(`SELECT status FROM deployments WHERE id=$1`, [dep.id])).rows[0].status !== 'succeeded') {
      throw new Error(t('Data restored, but the site could not be deployed (deploy #{number}): correct the cause, then deploy it again', { number: dep.number }));
    }
    const { installCerts } = await import('../routes/certs.js');
    await installCerts(ctx, env);
    if (wasStopped) { await ctx.orch.stop(env.orchestrator_ref); await setEnvStatus(ctx, env, 'stopped'); }
  }
  ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { restoreId: r.id, status: safety ? 'to_decide' : 'kept' } });
}
