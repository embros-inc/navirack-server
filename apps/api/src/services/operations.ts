import { followSite, reportPhase } from './op-progress.js';
import { SHARED_DATABASE_HOST } from '../lib/database-address.js';
import { envMiddlewares } from './routes-live.js';
import { claimDatabases, siteDatabase } from './site-database.js';
import type { Queryable } from '../db/index.js';
import type { Ctx } from '../app-context.js';
import { getResources } from '../lib/resources.js';
import { planOf } from '../app-context.js';
import { audit, decryptSecret, HttpError, maskSecrets } from '../lib/core.js';
import { beforeHook } from './modules.js';
import { buildArtifacts } from '../packs.js';
import { operationRecipients, queueMail } from './mail.js';
import { dropUpload } from './uploads.js';
import { agentText } from './agent-text.js';
import type { ImportReport } from '../agent.js';
import { t } from '../lib/i18n.js';
import { awayMessage, isAway } from '../lib/moved.js';
import { CLAIM_LOCK } from './claim-lock.js';
import { assertNotMoving } from './server-move.js';
import type { RestoreScope } from '../agent.js';
import { databaseHostOf } from '../lib/database-address.js';
import { volumePathOf } from '../lib/storage.js';
import { gitSpecFor } from './git-credentials.js';
import { isImageRef, startsWithFrom } from '../lib/image-ref.js';
import { registriesFor } from './registry-credentials.js';
import { magicVariables, withMagic } from './deploy-extras.js';

export type OpKind = 'deploy' | 'start' | 'stop' | 'restart' | 'backup' | 'restore' | 'scan' | 'security-fix' | 'sync' | 'wp-update' | 'app-install' | 'restore-revert' | 'platform-backup' | 'import' | 'restore-path' | 'scan-server' | 'security-tool' | 'backup-verify' | 'backup-integrity' | 'backup-delete' | 'docker-cleanup' | 'disk-analysis' | 'disk-clean' | 'safety-restore' | 'delete' | 'db-import' | 'move-prepare' | 'move-copy' | 'move-switch';

/** What a person asks for that replaces the content of a site. */
const REPLACES = new Set<OpKind>(['restore', 'restore-revert', 'restore-path', 'sync', 'import', 'db-import', 'app-install', 'wp-update']);

export async function enqueue(q: Queryable, envId: number, kind: OpKind, payload: Record<string, unknown>, by: number | null) {
  if (REPLACES.has(kind)) await assertNotMoving(q, envId, ...(typeof payload.fromId === 'number' ? [payload.fromId] : []));
  const { rows } = await q.query(
    `INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES ($1,$2,$3,$4) RETURNING *`,
    [envId, kind, JSON.stringify(payload), by]);
  setTimeout(nudgeWorker, 50); // after the caller's transaction has committed
  return rows[0];
}

export const DEPLOY_STEPS = [t('Preparation'), t('Build and deploy'), t('Health check'), 'Finalisation'];

/** Creates a deployment record (+ its steps) and queues it. A newer deployment cancels queued older ones. */
export async function createDeployment(ctx: Ctx, envId: number, opts: {
  trigger: string; authorId: number | null; gitRef?: string | null; rollbackOf?: number | null; imageTag?: string | null;
  commitSha?: string | null; commitMessage?: string | null;
  /** Run by the caller itself (runDeployment), which already holds the environment: nothing is queued. */
  inline?: boolean;
}) {
  await beforeHook(ctx, 'before:deploy', { environment_id: envId, trigger: opts.trigger, git_ref: opts.gitRef ?? null, commit_sha: opts.commitSha ?? null, rollback_of: opts.rollbackOf ?? null, actor_id: opts.authorId });
  return ctx.db.tx(async (q) => {
    const env = (await q.query(`SELECT * FROM environments WHERE id=$1 FOR UPDATE`, [envId])).rows[0];
    if (env.deploy_frozen) throw new HttpError(409, t('Deploys frozen during a security incident or a cleanup'));
    const cancelled = await q.query(
      `UPDATE deployments SET status='cancelled', finished_at=now() WHERE environment_id=$1 AND status='queued' RETURNING id`, [envId]);
    if (cancelled.rows.length) {
      await q.query(`UPDATE operations SET status='cancelled', finished_at=now() WHERE environment_id=$1 AND kind='deploy' AND status='queued'`, [envId]);
    }
    const num = Number((await q.query(`SELECT COALESCE(MAX(number),0)+1 AS n FROM deployments WHERE environment_id=$1`, [envId])).rows[0].n);
    const dep = (await q.query(
      `INSERT INTO deployments (environment_id, number, trigger, author_id, git_ref, rollback_of, image_tag, commit_sha, commit_message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [envId, num, opts.trigger, opts.authorId, opts.gitRef ?? env.git_branch ?? null, opts.rollbackOf ?? null, opts.imageTag ?? null,
        opts.commitSha ?? null, opts.commitMessage ?? null])).rows[0];
    for (const [i, name] of DEPLOY_STEPS.entries()) {
      await q.query(`INSERT INTO deployment_steps (deployment_id, position, name) VALUES ($1,$2,$3)`, [dep.id, i + 1, name]);
    }
    if (!opts.inline) await enqueue(q, envId, 'deploy', { deploymentId: dep.id }, opts.authorId);
    return dep;
  });
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------
/** Operations that read or write a lot (disk, CPU): never more than one at a time, so the sites keep the machine. */
export const HEAVY = new Set(['backup', 'scan', 'scan-server', 'import', 'db-import', 'sync', 'platform-backup', 'wp-update', 'backup-verify', 'backup-integrity', 'backup-delete', 'docker-cleanup', 'disk-analysis', 'disk-clean', 'move-copy', 'move-switch']);


/** The server that builds an environment, with its limits. */
async function buildServerOf(ctx: Ctx, envId: number): Promise<{ id: number; build_concurrency: number } | null> {
  const r = (await ctx.db.query(
    `SELECT sv.id, sv.build_concurrency FROM environments e JOIN servers sv ON sv.id = COALESCE(e.server_id, (SELECT id FROM servers WHERE is_local)) WHERE e.id=$1`, [envId])).rows[0];
  return r ? { id: r.id, build_concurrency: Math.min(16, Math.max(1, Number(r.build_concurrency) || 2)) } : null;
}
/** Deployments running on one server. */
async function runningBuilds(q: Queryable, serverId: number): Promise<number> {
  return (await q.query(
    `SELECT count(*)::int AS n FROM operations o JOIN environments e ON e.id=o.environment_id
      WHERE o.status='running' AND o.kind='deploy' AND COALESCE(e.server_id, (SELECT id FROM servers WHERE is_local)) = $1`, [serverId])).rows[0].n;
}

/**
 * Whether automatic heavy work waits: processor or load high, or memory almost full (last minute's sample). Returns the
 * minutes to wait before looking again, 0 when the server is quiet.
 * Navirack's own operations raise the same figures. When one ran during what the sample measured, the sample does not say
 * whether the sites need the machine: with that work over, the server is read again, now; with some still running, the next
 * look comes sooner. So it does when work asked for by hand is ready to start (askedFor): it does not wait behind the reading.
 * Operations of a few seconds are left out: they explain nothing. Mailbox exports, imports and backups are not operations:
 * their load counts as the sites'.
 */
export async function busyWait(ctx: Ctx, res: { busyCpuPct: number; busyMemPct: number; hostSampleMin: number }, askedFor = false): Promise<number> {
  const s = (await ctx.db.query(`SELECT at, cpu_pct, load1, mem_used_mb, mem_total_mb FROM host_samples WHERE at > now() - interval '3 minutes' ORDER BY at DESC LIMIT 1`)).rows[0];
  if (!s) return 0;
  const cpus = (await import('node:os')).cpus().length || 1;
  const over = (cpu: number, load: number, memPct: number) => cpu > res.busyCpuPct || load / cpus > 1.5 || memPct > res.busyMemPct;
  if (!over(s.cpu_pct, s.load1, 100 * s.mem_used_mb / Math.max(1, s.mem_total_mb))) return 0;
  // The processor figure covers the minutes since the sample before; the load average remembers about two more.
  const own = async () => (await ctx.db.query(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE status='running')::int AS running FROM operations
      WHERE status='running' OR (finished_at > $1::timestamptz - make_interval(mins => $2::int + 2) AND finished_at - started_at > interval '5 seconds')`, [s.at, res.hostSampleMin])).rows[0];
  const before = await own();
  if (before.running) return 1;
  if (!before.n) return 5;
  if (askedFor) return 1;
  // Cut short when an operation is asked for: it must not wait behind this reading.
  const cut = reading = new AbortController();
  try {
    const now = await (ctx.loadNow ?? (await import('./monitoring.js')).readLoadNow)(cut.signal);
    if (!now || cut.signal.aborted) return 1;
    if (!over(now.cpu_pct, now.load, now.mem_pct)) return 0;
  } finally { if (reading === cut) reading = null; }
  return (await own()).running ? 1 : 5; // something of ours may have started meanwhile
}
/** The reading of the server under way (busyWait), if any. */
let reading: AbortController | null = null;
/**
 * Lanes run side by side: the backups and scans (heavy), the builds, and the rest (start, restart, restore…), so that a
 * site is restarted or restored at once whatever the others are doing.
 */
export type Lane = 'heavy' | 'build' | 'light';
const BUILD = new Set(['deploy']);
/** A copy reads its source environment: neither of the two changes under the other. (o: the operation to start) */
const SOURCE_FREE = `NOT EXISTS (SELECT 1 FROM operations r WHERE r.status='running' AND r.kind='sync' AND (r.payload->>'fromId')::int = o.environment_id)
        AND NOT (o.kind='sync' AND EXISTS (SELECT 1 FROM operations r WHERE r.status='running' AND r.environment_id = (o.payload->>'fromId')::int))`;
/**
 * "navirack update" and "navirack rollback" hold the queue (deploy/navirack, pause_ops) from the moment they wait for the
 * operations in progress until the agent has restarted: one started in between would be cut short. An update that
 * stopped halfway never holds it for more than an hour.
 */
const NOT_PAUSED = `NOT EXISTS (SELECT 1 FROM navirack_meta WHERE key='operations-paused' AND updated_at > now() - interval '1 hour')`;
/** Queued operations are held by an update of the panel (see NOT_PAUSED). */
export const operationsHeld = async (ctx: Ctx): Promise<boolean> => (await ctx.db.query(`SELECT NOT (${NOT_PAUSED}) AS held`)).rows[0].held;
/** An automatic heavy operation waits at most this long for the server to be less busy. */
export const BUSY_WAIT_HOURS = 2;
/** The queued operations put off because the server is busy (moves and safety restores wait for something else). */
export const waitsForQuietServer = (o: { kind: string; status: string; requested_by: number | null; not_before: string | Date | null }) =>
  o.status === 'queued' && o.requested_by == null && HEAVY.has(o.kind) && !o.kind.startsWith('move-') && o.not_before != null && new Date(o.not_before).getTime() > Date.now();
/**
 * x, queued before o, does not hold it: a move waiting for the other server, or automatic heavy work put off once because the
 * server was busy, until it runs. A WordPress update still holds what replaces the site: run after a restore, it would undo it.
 */
const LETS_PASS = `((x.kind IN ('move-prepare','move-copy','move-switch') AND COALESCE(x.not_before > now(), FALSE))
        OR (x.not_before IS NOT NULL AND x.requested_by IS NULL AND x.kind = ANY($2) AND x.kind NOT LIKE 'move-%' AND NOT (x.kind = 'wp-update' AND o.kind = ANY($4))))`;
/** Claims and runs at most one queued operation per environment that has nothing running (of one lane when given). Starts nothing more once stopped. Returns the count run. */
export async function workOnce(ctx: Ctx, lane?: Lane, stopped = () => false): Promise<number> {
  const { rows } = await ctx.db.query(
    `SELECT o.* FROM operations o
      WHERE o.status='queued' AND (o.not_before IS NULL OR o.not_before <= now())
        AND NOT EXISTS (SELECT 1 FROM operations r WHERE (r.environment_id = o.environment_id OR (r.environment_id IS NULL AND o.environment_id IS NULL AND (r.kind = 'security-tool') = (o.kind = 'security-tool'))) AND r.status='running')
        AND NOT EXISTS (SELECT 1 FROM operations x WHERE (x.environment_id = o.environment_id OR (x.environment_id IS NULL AND o.environment_id IS NULL AND (x.kind = 'security-tool') = (o.kind = 'security-tool'))) AND x.status='queued'
                       AND ((x.kind='safety-restore') > (o.kind='safety-restore') OR ((x.kind='safety-restore') = (o.kind='safety-restore') AND x.id < o.id)) -- queued before it
                       AND NOT ${LETS_PASS})
        AND ($1::text IS NULL OR $1 = CASE WHEN o.kind = ANY($2) THEN 'heavy' WHEN o.kind = ANY($3) THEN 'build' ELSE 'light' END)
        AND ${SOURCE_FREE} AND ${NOT_PAUSED}
      ORDER BY o.kind='move-switch' DESC, -- a site closed for its switch goes first
        (o.kind='move-switch' AND EXISTS (SELECT 1 FROM move_items i WHERE i.id=(o.payload->>'itemId')::int AND i.state ? 'closed')) DESC, o.id LIMIT 20
     `, [lane ?? null, [...HEAVY], [...BUILD], [...REPLACES]]);
  let ran = 0;
  const res = rows.some((o: any) => HEAVY.has(o.kind)) ? await getResources(ctx.db) : null;
  let wait: number | null = null; // busyWait, asked once for all the work found waiting, and again after each operation run
  for (const row of rows) {
    if (stopped()) break;
    let op = row;
    if (HEAVY.has(op.kind) && res) {
      // A limited number of heavy jobs at a time (1 by default, set in Resources), and automatic ones wait
      // (up to BUSY_WAIT_HOURS) while the server is busy.
      const running = (await ctx.db.query(`SELECT count(*)::int AS n FROM operations WHERE status='running' AND kind = ANY($1)`, [[...HEAVY]])).rows[0].n;
      if (running >= res.heavyConcurrency) continue;
      if (res.deferWhenBusy && op.requested_by == null && Date.now() - new Date(op.created_at).getTime() < BUSY_WAIT_HOURS * 3600_000 && (wait ??= await busyWait(ctx, res, rows.slice(rows.indexOf(row)).some((o: any) => HEAVY.has(o.kind) && o.requested_by != null))) > 0) {
        await ctx.db.query(`UPDATE operations SET not_before = LEAST(now() + $3::int * interval '1 minute', created_at + $2::int * interval '1 hour') WHERE id=$1 AND status='queued' AND requested_by IS NULL`, [op.id, BUSY_WAIT_HOURS, wait]);
        continue;
      }
      if (stopped()) break; // during the reading
    }
    // Builds: each server runs at most its own number of deployments at the same time (2 by default); the others
    // wait in the queue, in order.
    const buildServer = op.kind === 'deploy' && op.environment_id != null ? await buildServerOf(ctx, op.environment_id) : null;
    if (buildServer && (await runningBuilds(ctx.db, buildServer.id)) >= buildServer.build_concurrency) continue;
    try {
      // Claimed under one lock with the conditions checked again: the row may have been read long ago (the operations
      // before it have run since), and the other lanes, or other panel processes on this database, start theirs too.
      const claimed = await ctx.db.tx(async (q) => {
        await q.query(`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`);
        if (HEAVY.has(op.kind) && res) {
          const n = (await q.query(`SELECT count(*)::int AS n FROM operations WHERE status='running' AND kind = ANY($1)`, [[...HEAVY]])).rows[0].n;
          if (n >= res.heavyConcurrency) return { rows: [] };
        }
        if (buildServer && (await runningBuilds(q, buildServer.id)) >= buildServer.build_concurrency) return { rows: [] };
        return q.query(`UPDATE operations o SET status='running', started_at=now(), attempts=attempts+1 WHERE o.id=$1 AND o.status='queued' AND ${SOURCE_FREE} AND ${NOT_PAUSED} RETURNING o.*`, [op.id]);
      });
      if (!claimed.rows.length) continue;
      op = claimed.rows[0]; // as it is now: it may have changed since it was read ("Clean now")
    } catch {
      continue; // unique index: another operation of this environment just started
    }
    ran++;
    wait = null;
    try {
      const end = (await runOperation(ctx, op)) === 'cancelled' ? 'cancelled' : 'succeeded';
      await ctx.db.query(`UPDATE operations SET status=$2, finished_at=now(), payload = payload - 'safetyBackupId' WHERE id=$1`, [op.id, end]);
    } catch (e) {
      await ctx.db.query(`UPDATE operations SET status='failed', finished_at=now(), error=$2, payload = payload - 'safetyBackupId' WHERE id=$1`, [op.id, String((e as Error).message).slice(0, 1000)]);
    }
  }
  return ran;
}

async function envRow(ctx: Ctx, envId: number) {
  return (await ctx.db.query(
    `SELECT e.*, s.client_id, s.runtime_pack, s.slug AS site_slug, s.name AS site_name, c.slug AS client_slug, c.orchestrator_ref AS project_ref,
            p.php_memory_max, p.memory_mb, p.cpu_limit, p.disk_mb, p.backup_retention_days,
            sv.orchestrator_ref AS server_ref, sv.destination_ref AS server_destination_ref, sv.build_timeout_min
       FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id
       LEFT JOIN servers sv ON sv.id=e.server_id
      WHERE e.id=$1`, [envId])).rows[0];
}

export async function setEnvStatus(ctx: Ctx, env: any, status: string) {
  await ctx.db.query(`UPDATE environments SET status=$2 WHERE id=$1`, [env.id, status]);
  ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id, data: { status } });
}

/** Refused on a site given to another server: it would run in two places. */
const WRITES = new Set(['deploy', 'start', 'restart', 'restore', 'restore-revert', 'restore-path', 'sync', 'import', 'db-import', 'wp-update', 'app-install', 'security-fix', 'safety-restore', 'backup']);

/** Throws when the work failed: what returns is shown as succeeded, or as cancelled. */
async function runOperation(ctx: Ctx, op: any): Promise<unknown> {
  if (op.environment_id == null) {
    if (op.kind === 'platform-backup') return runPlatformBackup(ctx, op.payload.platformBackupId, op.requested_by);
    if (op.kind === 'backup-integrity') return (await import('./backup-verify.js')).runBackupIntegrity(ctx, op.payload);
    if (op.kind === 'backup-delete') return (await import('./backup-deletion.js')).eraseDeleted(ctx);
    // Security tools have a lane of their own: an install does not wait for a long server scan or backup.
    if (op.kind === 'security-tool') return (await import('./security-tools.js')).runSecurityToolOperation(ctx, op);
    if (op.kind === 'move-prepare') return (await import('./server-move.js')).runMovePrepare(ctx, op);
    if (op.kind === 'docker-cleanup') { await (await import('./docker-cleanup.js')).runDockerCleanup(ctx, op); return; }
    if (op.kind === 'disk-analysis') return (await import('./disk-usage.js')).runDiskAnalysis(ctx, op);
    if (op.kind === 'disk-clean') return (await import('./disk-usage.js')).runDiskClean(ctx, op);
    if (op.kind === 'scan-server') {
      const sec = await import('./security.js');
      await sec.runServerScan(ctx, op.payload.serverId ?? null, op.requested_by, op.payload.envIds ?? undefined);
      return;
    }
    throw new Error(t('unknown platform operation: {kind}', { kind: op.kind }));
  }
  const env = await envRow(ctx, op.environment_id);
  if (isAway(env?.moved) && WRITES.has(op.kind)) {
    if (op.kind === 'deploy') await ctx.db.query(`UPDATE deployments SET status='failed', finished_at=now() WHERE id=$1 AND status IN ('queued','running')`, [op.payload.deploymentId]);
    if (op.kind === 'backup') await ctx.db.query(`UPDATE backups SET status='failed', finished_at=now() WHERE id=$1`, [op.payload.backupId]);
    throw new Error(awayMessage(env.moved));
  }
  switch (op.kind as OpKind) {
    case 'deploy': {
      const error = await runDeployment(ctx, env, op.payload.deploymentId);
      if (error) throw new Error(error);
      return (await ctx.db.query(`SELECT status FROM deployments WHERE id=$1`, [op.payload.deploymentId])).rows[0]?.status; // 'cancelled' by a user while it ran
    }
    case 'start':
    case 'stop':
    case 'restart': {
      if (!env.orchestrator_ref) throw new Error(t('environment never deployed'));
      await ctx.orch[op.kind as 'start' | 'stop' | 'restart'](env.orchestrator_ref);
      await setEnvStatus(ctx, env, op.kind === 'stop' ? 'stopped' : 'running');
      await audit(ctx.db, { actorId: op.requested_by, clientId: env.client_id, environmentId: env.id, action: `environment.${op.kind}` });
      return;
    }
    case 'backup': return runBackup(ctx, env, op.payload.backupId, op.id, false);
    case 'backup-verify': return (await import('./backup-verify.js')).runBackupVerify(ctx, env, op.payload, op.requested_by);
    case 'restore': return runRestore(ctx, env, op.id, op.payload.backupId, op.requested_by, op.payload.platformRestoreId ?? null, { scope: op.payload.scope ?? 'all', tables: op.payload.tables ?? [] }, op.payload.rebuild === true);
    case 'restore-revert': return runRestoreRevert(ctx, env, op.id, op.payload.restoreId, op.requested_by);
    case 'safety-restore': return runSafetyRestore(ctx, env, op.payload as { backupId: number; tries?: number });
    case 'sync': return runSync(ctx, env, op.id, op.payload, op.requested_by);
    case 'wp-update': return runWpUpdate(ctx, env, op.id, op.payload, op.requested_by);
    case 'app-install': return runAppInstall(ctx, env, op, op.requested_by);
    case 'import': return runImport(ctx, env, op);
    case 'move-switch': return (await import('./server-switch.js')).runMoveSwitch(ctx, env, op);
    case 'move-copy': return (await import('./server-move.js')).runMoveCopy(ctx, env, op);
    case 'db-import': return (await import('./db-import.js')).runDatabaseImport(ctx, env, op);
    case 'restore-path': return runRestorePath(ctx, env, op.id, op.payload as { backupId: number; path: string; paths?: string[] }, op.requested_by);
    case 'scan': {
      const sec = await import('./security.js');
      // The inventory is WordPress's: a PHP site without WordPress has none, and one WordPress cannot list (broken
      // plugin) needs the malware scan all the more. That scan always runs, then the inventory's failure is reported.
      let inventoryError: Error | null = null;
      if (env.runtime_pack === 'php') {
        try { await sec.refreshInventory(ctx, env); await sec.matchFindings(ctx, [env.id]); } catch (e) {
          if (!/does not seem to be a WordPress install/.test((e as Error).message)) inventoryError = e as Error;
        }
      }
      try { await sec.runMalwareScan(ctx, env, op.requested_by); } catch (e) {
        // ClamAV is optional (install.sh --with-antivirus): the nightly scan of a server without it is not a failure.
        if (!/clamscan.*executable file not found/.test((e as Error).message)) throw e;
        if (op.requested_by != null) throw new Error(t('No antivirus on this server: install ClamAV (install.sh --with-antivirus) to scan the files'));
      }
      await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1, now()) ON CONFLICT (job) DO UPDATE SET last_run=now()`, [`scan:${env.id}`]);
      if (inventoryError) throw inventoryError;
      return;
    }
    case 'security-fix': {
      const sec = await import('./security.js');
      const r = await sec.fixFinding(ctx, op.payload.findingId, op.requested_by, op.id);
      if (!r.ok) throw new Error(r.reason);
      return;
    }
  }
}

// ---------- deployment ----------
async function log(ctx: Ctx, env: any, depId: number, step: number, line: string, level = 'info', secrets: string[] = []) {
  const masked = maskSecrets(line, secrets);
  const { rows } = await ctx.db.query(
    `INSERT INTO deployment_logs (deployment_id, step, level, line) VALUES ($1,$2,$3,$4) RETURNING id, at`, [depId, step, level, masked]);
  ctx.bus.publish({ type: 'deployment.log', clientId: env.client_id, environmentId: env.id, deploymentId: depId,
    data: { id: rows[0].id, at: rows[0].at, step, level, line: masked } });
}

async function setStep(ctx: Ctx, env: any, depId: number, pos: number, status: string) {
  const ts = status === 'running' ? 'started_at' : 'finished_at';
  await ctx.db.query(`UPDATE deployment_steps SET status=$3, ${ts}=now() WHERE deployment_id=$1 AND position=$2`, [depId, pos, status]);
  ctx.bus.publish({ type: 'deployment.updated', clientId: env.client_id, environmentId: env.id, deploymentId: depId, data: { step: pos, status } });
}

async function setDeployment(ctx: Ctx, env: any, depId: number, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  await ctx.db.query(`UPDATE deployments SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1`, [depId, ...keys.map((k) => fields[k])]);
  ctx.bus.publish({ type: 'deployment.updated', clientId: env.client_id, environmentId: env.id, deploymentId: depId, data: fields });
}

/** Returns why the deployment failed (it does not throw), null when it did not. */
export async function runDeployment(ctx: Ctx, env: any, depId: number): Promise<string | null> {
  const dep = (await ctx.db.query(`SELECT * FROM deployments WHERE id=$1`, [depId])).rows[0];
  if (!dep || dep.status !== 'queued') return null;
  const secrets = Object.values(env.env_vars ?? {}).map(String);
  // What the site goes back to when nothing new is put online: the previous container keeps serving traffic.
  const back = env.status === 'deploying' || env.status === 'provisioning' ? 'error' : env.status;
  await setDeployment(ctx, env, depId, { status: 'running', started_at: new Date().toISOString() });
  await setEnvStatus(ctx, env, 'deploying');
  let step = 1;
  let engineJob: string | null = null;
  const fail = async (msg: string) => {
    // Never left running behind a deployment shown as failed: it would put its version online later on.
    if (engineJob) await ctx.orch.cancelDeployment(engineJob).catch(() => { /* unreachable, or already over */ });
    await log(ctx, env, depId, step, msg, 'error', secrets);
    await setStep(ctx, env, depId, step, 'failed');
    // Cancelled by a user just before: it stays so, and nobody is told of a failure.
    if ((await ctx.db.query(`SELECT status FROM deployments WHERE id=$1`, [depId])).rows[0]?.status === 'cancelled') { await setEnvStatus(ctx, env, back); return null; }
    for (let s = step + 1; s <= DEPLOY_STEPS.length; s++) await setStep(ctx, env, depId, s, 'skipped');
    await setDeployment(ctx, env, depId, { status: 'failed', finished_at: new Date().toISOString() });
    await setEnvStatus(ctx, env, back);
    await audit(ctx.db, { actorId: dep.author_id, clientId: env.client_id, environmentId: env.id, action: 'deployment.failed', details: { number: dep.number } });
    for (const to of await operationRecipients(ctx.db, env.client_id, dep.author_id)) {
      await queueMail(ctx.db, to, 'deployment.failed', { number: dep.number, env: env.slug, link: `${ctx.cfg.publicUrl}/environments/${env.id}/deployments/${depId}` });
    }
    return msg;
  };
  try {
    // 1. Preparation: generate the image definition and runtime configuration from the pack.
    await setStep(ctx, env, depId, 1, 'running');
    const pack = ctx.packs.get(env.runtime_pack);
    if (!pack) return fail(t('Runtime pack “{runtime_pack}” not found', { runtime_pack: env.runtime_pack }));
    const art = buildArtifacts(pack, planOf(env), env);
    // Build mode « dockerfile »: the project's own Dockerfile replaces the pack's (native engine, Git source only).
    const ownDockerfile = env.build_mode === 'dockerfile' ? (env.dockerfile_path || 'Dockerfile') : null;
    // Build modes « image » (a ready-made image) and « inline » (a Dockerfile written in the panel): the pack only
    // gives the plan limits; the image decides what runs, as with a project Dockerfile.
    const custom = env.build_mode === 'image' || env.build_mode === 'inline';
    if (custom) {
      if (ctx.cfg.orchestrator !== 'native' && ctx.cfg.orchestrator !== 'fake') return fail(t('This build mode needs the Navirack engine'));
      if (env.build_mode === 'image') {
        if (!env.source_image || !isImageRef(env.source_image)) return fail(t('Invalid image reference'));
        art.dockerfile = `FROM ${env.source_image}\n`;
      } else {
        if (!env.inline_dockerfile || !startsWithFrom(env.inline_dockerfile)) return fail(t('The Dockerfile must start with FROM'));
        art.dockerfile = env.inline_dockerfile;
      }
      art.files = [];
      delete art.iniFile;
      delete art.healthcheck;
      if (env.app_port) art.env.PORT = String(env.app_port);
      art.imageTag = `navirack/${env.build_mode}:${env.slug}`;
    }
    if (ownDockerfile) {
      if (!env.git_repo) return fail(t('The project Dockerfile mode needs a Git repository'));
      if (ctx.cfg.orchestrator !== 'native' && ctx.cfg.orchestrator !== 'fake') return fail(t('The project Dockerfile mode needs the Navirack engine'));
      art.dockerfile = '';
      art.files = [];
      delete art.iniFile;
      delete art.healthcheck;
      if (env.app_port) art.env.PORT = String(env.app_port);
      art.imageTag = `navirack/dockerfile:${env.slug}`;
    }
    const imageTag = dep.image_tag ?? art.imageTag;
    await log(ctx, env, depId, 1, env.build_mode === 'image' ? t('Ready-made image {image}', { image: env.source_image }) : env.build_mode === 'inline' ? t('Build from the Dockerfile written in the panel') : ownDockerfile ? t('Build from the project Dockerfile ({path})', { path: ownDockerfile }) : `Runtime ${pack.name} ${env.runtime_branch} (${env.runtime_variant}), image ${imageTag}`);
    if (art.iniFile) await log(ctx, env, depId, 1, t('PHP configuration generated ({value} directives)', { value: art.iniFile.content.split('\n').length - 2 }));
    if (env.git_repo) await log(ctx, env, depId, 1, `Source : ${env.git_repo} @ ${dep.git_ref ?? env.git_branch ?? 'main'}`);
    const projectRef = await ctx.orch.ensureProject(env.client_slug, env.project_ref);
    if (projectRef !== env.project_ref) await ctx.db.query(`UPDATE clients SET orchestrator_ref=$2 WHERE id=$1`, [env.client_id, projectRef]);
    await setStep(ctx, env, depId, 1, 'succeeded');

    // 2. Build & deploy on the engine, streaming its log.
    step = 2;
    await setStep(ctx, env, depId, 2, 'running');
    const handle = dep.rollback_of && env.orchestrator_ref
      ? await ctx.orch.rollback(env.orchestrator_ref, imageTag)
      : await ctx.orch.deploy({
          environmentSlug: env.slug, projectRef, resourceRef: env.orchestrator_ref, dockerfile: art.dockerfile, projectDockerfile: ownDockerfile, imageTag,
          env: withMagic(art.env, magicVariables(env, dep.commit_sha ?? null)), files: [...(art.iniFile ? [art.iniFile] : []), ...(art.files ?? [])], domains: env.domains ?? [], healthcheck: art.healthcheck ?? null,
          git: env.build_mode === 'image' ? null : await gitSpecFor(ctx, env, dep.git_ref ?? env.git_branch ?? 'main'),
          registries: await registriesFor(ctx, env),
          releaseCommand: env.release_command ?? null, postDeployCommand: env.post_deploy_command ?? null,
          limits: { cpu: Number(env.cpu_limit), memoryMb: env.memory_mb }, sleepAfterMin: env.sleep_after_min,
          middlewares: await envMiddlewares(ctx, env),
          serverRef: env.server_ref ?? null, destinationRef: env.server_destination_ref ?? null,
          port: (ownDockerfile || custom ? env.app_port : null) || Number(art.env.PORT) || pack.contract?.default_port,
          volumePath: volumePathOf(pack, env),
          runAsUser: ownDockerfile || custom ? undefined : pack.contract?.user,
        });
    await ctx.db.query(`UPDATE environments SET orchestrator_ref=$2 WHERE id=$1`, [env.id, handle.resourceRef]);
    engineJob = handle.deploymentRef;
    await setDeployment(ctx, env, depId, { orchestrator_ref: handle.deploymentRef, image_tag: handle.imageTag ?? imageTag });
    let seen = 0;
    // Longest build allowed on this server (45 min by default).
    const timeoutMin = Math.min(240, Math.max(5, Number(env.build_timeout_min) || 45));
    const deadline = Date.now() + timeoutMin * 60_000;
    let lostSince = 0;
    for (;;) {
      const cur = (await ctx.db.query(`SELECT status FROM deployments WHERE id=$1`, [depId])).rows[0];
      if (cur.status === 'cancelled') { await ctx.orch.cancelDeployment(handle.deploymentRef); await log(ctx, env, depId, 2, t('Deploy cancelled by a user'), 'warn'); await setStep(ctx, env, depId, 2, 'failed'); await setEnvStatus(ctx, env, back); return null; }
      let d: Awaited<ReturnType<typeof ctx.orch.getDeployment>>;
      try { d = await ctx.orch.getDeployment(handle.deploymentRef); lostSince = 0; } catch (e) {
        // The engine goes on without the panel: a moment without an answer (agent restarting) is not a failure.
        lostSince ||= Date.now();
        if (Date.now() - lostSince >= (ctx.pollMs ?? 0) * 60) throw e;
        await new Promise((r) => setTimeout(r, ctx.pollMs));
        continue;
      }
      for (const line of d.logs.slice(seen)) await log(ctx, env, depId, 2, line, /erreur|error/i.test(line) ? 'error' : 'info', secrets);
      seen = d.logs.length;
      if (d.status === 'succeeded') { if (d.commitSha && !dep.commit_sha) await setDeployment(ctx, env, depId, { commit_sha: d.commitSha, commit_message: d.commitMessage ?? null }); break; }
      if (d.status === 'failed' || d.status === 'cancelled') { engineJob = null; return fail(t('The engine reported a failure; the previous version stays online.')); }
      if (Date.now() > deadline) return fail(t('Timed out ({value} min)', { value: timeoutMin }));
      if (ctx.pollMs) await new Promise((r) => setTimeout(r, ctx.pollMs));
    }
    await setStep(ctx, env, depId, 2, 'succeeded');

    // 3. Health check.
    step = 3;
    await setStep(ctx, env, depId, 3, 'running');
    const st = await ctx.orch.status(handle.resourceRef);
    if (st !== 'running') return fail(t('Health check: the container is “{st}”', { st }));
    await log(ctx, env, depId, 3, t('Health check succeeded'));
    await setStep(ctx, env, depId, 3, 'succeeded');

    // 4. Finalize.
    step = 4;
    await setStep(ctx, env, depId, 4, 'running');
    await setDeployment(ctx, env, depId, { status: 'succeeded', finished_at: new Date().toISOString() });
    await setEnvStatus(ctx, env, 'running');
    await audit(ctx.db, { actorId: dep.author_id, clientId: env.client_id, environmentId: env.id, action: dep.rollback_of ? 'deployment.rollback' : 'deployment.succeeded', details: { number: dep.number, imageTag } });
    await log(ctx, env, depId, 4, t('Deploy #{number} online', { number: dep.number }));
    await setStep(ctx, env, depId, 4, 'succeeded');
    return null;
  } catch (e) {
    // The detail stays in the log, which has a permission of its own.
    return (await fail(`Erreur interne : ${(e as Error).message}`)) && t('Internal error: see the log of the deploy');
  }
}

// ---------- backups ----------
/** opId: the operation to report the progress on; safety: the backup is its first step, not the whole of it. */
export async function runBackup(ctx: Ctx, env: any, backupId: number, opId?: number, safety = true) {
  if (opId) await reportPhase(ctx.db, opId, safety ? 'safety' : 'dump');
  await ctx.db.query(`UPDATE backups SET status='running' WHERE id=$1`, [backupId]);
  ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { id: backupId, status: 'running' } });
  const db = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  const row = (await ctx.db.query(`SELECT target_id, platform_backup_id FROM backups WHERE id=$1`, [backupId])).rows[0];
  try {
    const targetId = row?.target_id ?? env.backup_target_id ?? null;
    const { targetSpec } = await import('./backups.js');
    const target = await targetSpec(ctx, targetId);
    await ctx.db.query(`UPDATE backups SET target_id=$2 WHERE id=$1`, [backupId, target?.id ?? null]);
    const r = await followSite(ctx, opId, env.slug, ctx.agent.backup(env.slug, db?.name ?? null, target), (p) => (safety ? 'safety' : p));
    await ctx.db.query(
      `UPDATE backups SET status='succeeded', snapshot_ref=$2, size_bytes=$3, finished_at=now(), added_bytes=$5,
              retain_until = COALESCE(retain_until, now() + ($4 || ' days')::interval) WHERE id=$1`,
      [backupId, r.snapshotRef, r.sizeBytes, String(env.backup_retention_days), r.addedBytes ?? null]);
    ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { id: backupId, status: 'succeeded' } });
  } catch (e) {
    await ctx.db.query(`UPDATE backups SET status='failed', finished_at=now(), note=$2 WHERE id=$1`, [backupId, (e as Error).message]);
    ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { id: backupId, status: 'failed' } });
    for (const to of await operationRecipients(ctx.db, env.client_id, null)) await queueMail(ctx.db, to, 'backup.failed', { env: env.slug, error: (e as Error).message });
    throw e;
  } finally {
    // The last site of a platform backup hands over to the panel at once.
    if (row?.platform_backup_id) await (await import('./backups.js')).finalizePlatformBackups(ctx).catch(() => { /* the scheduler tries again */ });
  }
}

/**
 * Puts an environment back as its safety backup recorded it, after an operation that failed. The snapshot is read from
 * the destination it was written to (the default one may be external storage), never from the agent's local repository.
 */
export async function restoreSafety(ctx: Ctx, slug: string, backupId: number, dbName: string | null) {
  const b = (await ctx.db.query(`SELECT snapshot_ref, target_id FROM backups WHERE id=$1`, [backupId])).rows[0];
  if (!b?.snapshot_ref) return;
  const { storedOn } = await import('./backups.js');
  await ctx.agent.restore(slug, b.snapshot_ref, await siteDatabase(ctx, dbName), await storedOn(ctx, b.target_id));
}

/** From here on the operation rewrites the site: if the panel or the server stops, the next start puts this backup back. */
export async function markWriting(ctx: Ctx, opId: number, safetyBackupId: number) {
  await ctx.db.query(`UPDATE operations SET payload = payload || jsonb_build_object('safetyBackupId', $2::int) WHERE id=$1`, [opId, safetyBackupId]);
}

/**
 * restoreSafety, tried again later when it cannot be done now (agent restarting…): a site is never left half written.
 * Returns what to add to the error shown when it is not done yet.
 */
export async function putBack(ctx: Ctx, env: { id: number; slug: string }, safetyBackupId: number, dbName: string | null): Promise<string> {
  try { await restoreSafety(ctx, env.slug, safetyBackupId, dbName); return ''; } catch (e) {
    console.error(`${env.slug}: safety backup ${safetyBackupId} not restored, trying again`, e);
    await enqueue(ctx.db, env.id, 'safety-restore', { backupId: safetyBackupId }, null);
    return ` (${t('return to the previous state still in progress')})`;
  }
}

const SAFETY_RETRY_SEC = [30, 60, 120, 300, 600];
/** Puts a site back as it was before an operation that was cut short. Runs before anything else queued for this site. */
async function runSafetyRestore(ctx: Ctx, env: any, p: { backupId: number; tries?: number }) {
  const tries = p.tries ?? 0;
  const db = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  try { await restoreSafety(ctx, env.slug, p.backupId, db?.name ?? null); } catch (e) {
    if (tries < SAFETY_RETRY_SEC.length) {
      const again = await enqueue(ctx.db, env.id, 'safety-restore', { backupId: p.backupId, tries: tries + 1 }, null);
      await ctx.db.query(`UPDATE operations SET not_before = now() + make_interval(secs => $2) WHERE id=$1`, [again.id, SAFETY_RETRY_SEC[tries]]);
    } else {
      for (const to of await operationRecipients(ctx.db, env.client_id, null)) {
        await queueMail(ctx.db, to, 'backup.failed', { env: env.slug, error: t('Previous state not put back after an interrupted operation, restore backup #{id}: {error}', { id: p.backupId, error: (e as Error).message }) });
      }
    }
    throw e;
  }
  await audit(ctx.db, { clientId: env.client_id, environmentId: env.id, action: 'operation.reverted', details: { safetyBackupId: p.backupId } });
  ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
}

async function runRestore(ctx: Ctx, env: any, opId: number, backupId: number, by: number | null, platformRestoreId: number | null = null, part: { scope: RestoreScope; tables: string[] } = { scope: 'all', tables: [] }, rebuild = false) {
  const b = (await ctx.db.query(`SELECT * FROM backups WHERE id=$1 AND environment_id=$2`, [backupId, env.id])).rows[0];
  if (!b || b.status !== 'succeeded') throw new Error('sauvegarde inutilisable');
  if (rebuild) return (await import('./rebuild.js')).rebuildSite(ctx, env, b, platformRestoreId, by, opId);
  // A previous restore still to decide is kept: the new one starts from the current state.
  await ctx.db.query(`UPDATE restores SET status='kept', decided_at=now(), decided_by=$2 WHERE environment_id=$1 AND status='to_decide'`, [env.id, by]);
  // Safety net: snapshot the current state first. It is what "revert" brings back.
  const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by, target_id) VALUES ($1,'pre-change',$2,$3,$4) RETURNING id`,
    [env.id, part.scope === 'all' ? t('Before restoring backup #{backupId}', { backupId }) : t('Before restoring backup #{backupId} ({part})', { backupId, part: partLabel(part) }), by, b.target_id])).rows[0];
  await runBackup(ctx, env, pre.id, opId);
  const { DECIDE_DAYS, storedOn } = await import('./backups.js');
  await ctx.db.query(`UPDATE backups SET retain_until = GREATEST(retain_until, now() + interval '${DECIDE_DAYS + 7} days') WHERE id=$1`, [pre.id]);
  const db = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  await markWriting(ctx, opId, pre.id);
  try { await followSite(ctx, opId, env.slug, ctx.agent.restore(env.slug, b.snapshot_ref, await siteDatabase(ctx, db?.name), await storedOn(ctx, b.target_id), part)); } catch (e) {
    const pending = await putBack(ctx, env, pre.id, db?.name ?? null);
    throw new Error(t('Restore cancelled, previous state restored: {value}', { value: (e as Error).message }) + pending);
  }
  const r = (await ctx.db.query(`INSERT INTO restores (environment_id, backup_id, safety_backup_id, platform_restore_id, decide_before, scope, tables)
                                  VALUES ($1,$2,$3,$4, now() + interval '${DECIDE_DAYS} days', $5, $6) RETURNING id`, [env.id, backupId, pre.id, platformRestoreId, part.scope, JSON.stringify(part.tables)])).rows[0];
  ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { restoreId: r.id, status: 'to_decide' } });
  await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'backup.restored', details: { backupId, safetyBackupId: pre.id, restoreId: r.id, scope: part.scope, tables: part.tables } });
}

/** Short name of the part restored, for the notes of the backups. */
const partLabel = (p: { scope: RestoreScope; tables: string[] }) =>
  p.scope === 'files' ? t('files only') : p.tables.length ? t('tables {value}', { value: p.tables.slice(0, 5).join(', ') + (p.tables.length > 5 ? '…' : '') }) : t('database only');

/** Self-service restore of one file or folder: the current state is backed up first (incremental, cheap), then only that path is put back. */
async function runRestorePath(ctx: Ctx, env: any, opId: number, p: { backupId: number; path: string; paths?: string[] }, by: number | null) {
  const b = (await ctx.db.query(`SELECT * FROM backups WHERE id=$1 AND environment_id=$2`, [p.backupId, env.id])).rows[0];
  if (!b || b.status !== 'succeeded') throw new Error('sauvegarde inutilisable');
  const paths = p.paths?.length ? p.paths : [p.path];
  const label = paths.length === 1 ? paths[0].slice(0, 150) : t('{count} paths', { count: paths.length });
  const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by, target_id) VALUES ($1,'pre-change',$2,$3,$4) RETURNING id`,
    [env.id, t('Before restoring {value}', { value: label }), by, b.target_id])).rows[0];
  await runBackup(ctx, env, pre.id, opId);
  const { storedOn } = await import('./backups.js');
  const db = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  const target = await storedOn(ctx, b.target_id);
  await markWriting(ctx, opId, pre.id);
  try {
    for (const [i, path] of paths.entries()) {
      await reportPhase(ctx.db, opId, 'files', paths.length > 1 ? (i / paths.length) * 100 : null);
      await ctx.agent.restorePath(env.slug, b.snapshot_ref, path, target);
    }
  } catch (e) {
    await putBack(ctx, env, pre.id, db?.name ?? null);
    throw e;
  }
  await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'backup.path_restored', details: { backupId: b.id, path: paths[0], paths, safetyBackupId: pre.id } });
}

/** Undo a restore: the state restored is saved (in case), then the safety snapshot taken just before is restored. */
async function runRestoreRevert(ctx: Ctx, env: any, opId: number, restoreId: number, by: number | null) {
  const r = (await ctx.db.query(`SELECT r.*, b.snapshot_ref, b.target_id FROM restores r JOIN backups b ON b.id=r.safety_backup_id WHERE r.id=$1 AND r.environment_id=$2`, [restoreId, env.id])).rows[0];
  if (!r || r.status !== 'reverting') throw new Error(t('restore not found or already decided'));
  try {
    const keep = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by, target_id) VALUES ($1,'pre-change',$2,$3,$4) RETURNING id`,
      [env.id, t('Restored state discarded (restore #{restoreId})', { restoreId }), by, r.target_id])).rows[0];
    await runBackup(ctx, env, keep.id, opId);
    const { storedOn } = await import('./backups.js');
    const db = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
    await markWriting(ctx, opId, keep.id);
    // The same part as the restore: a database-only restore gives the database back, the files stay as they are now.
    try { await followSite(ctx, opId, env.slug, ctx.agent.restore(env.slug, r.snapshot_ref, await siteDatabase(ctx, db?.name), await storedOn(ctx, r.target_id), { scope: r.scope ?? 'all', tables: r.tables ?? [] })); } catch (e) {
      await putBack(ctx, env, keep.id, db?.name ?? null);
      throw e;
    }
    await ctx.db.query(`UPDATE restores SET status='reverted', decided_at=now() WHERE id=$1`, [restoreId]);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'backup.restore_reverted', details: { restoreId } });
  } catch (e) {
    await ctx.db.query(`UPDATE restores SET status='revert_failed' WHERE id=$1`, [restoreId]);
    throw e;
  } finally {
    ctx.bus.publish({ type: 'backup.updated', clientId: env.client_id, environmentId: env.id, data: { restoreId } });
  }
}

/**
 * Platform backup: one backup per environment, then the panel (database and secrets). The panel goes last, once every
 * site is done (finalizePlatformBackups queues this again): its copy must know the backups it will restore the sites
 * from. A backup of the panel alone (scope panel) has a single step.
 */
async function runPlatformBackup(ctx: Ctx, id: number, by: number | null) {
  const p = (await ctx.db.query(`SELECT * FROM platform_backups WHERE id=$1`, [id])).rows[0];
  if (!p || !['queued', 'running'].includes(p.status)) return;
  if (p.status === 'queued' && p.scope === 'all') {
    // All or nothing: a restart in the middle never leaves a set that lacks some sites without saying so.
    const n = await ctx.db.tx(async (q) => {
      await q.query(`UPDATE platform_backups SET status='running' WHERE id=$1`, [id]);
      const envs = (await q.query(`SELECT e.id FROM environments e WHERE e.orchestrator_ref IS NOT NULL AND COALESCE(e.moved->>'state','') NOT IN ('closing','relay') ORDER BY e.id`)).rows;
      for (const e of envs) {
        const b = (await q.query(`INSERT INTO backups (environment_id, kind, note, created_by, target_id, platform_backup_id) VALUES ($1,'platform',$2,$3,$4,$5) RETURNING id`,
          [e.id, `Sauvegarde globale #${id}`, by, p.target_id, id])).rows[0];
        await enqueue(q, e.id, 'backup', { backupId: b.id }, by);
      }
      return envs.length;
    });
    await audit(ctx.db, { actorId: by, action: 'backup.platform_started', details: { id, environments: n } });
    if (n) return;
  }
  await ctx.db.query(`UPDATE platform_backups SET status='running' WHERE id=$1`, [id]);
  const sites = (await ctx.db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='failed')::int AS failed FROM backups WHERE platform_backup_id=$1`, [id])).rows[0];
  const failedSites = sites.failed ? t('{n} site(s) failed', { n: sites.failed }) : null;
  try {
    const { targetSpec } = await import('./backups.js');
    const panel = await ctx.agent.backupPanel(await targetSpec(ctx, p.target_id));
    await ctx.db.query(`UPDATE platform_backups SET panel_ref=$2, panel_bytes=$3, status=$4, error=$5, finished_at=now() WHERE id=$1`,
      [id, panel.snapshotRef, panel.sizeBytes, !sites.failed ? 'succeeded' : 'partial', failedSites]);
  } catch (e) {
    const error = (e as Error).message;
    await ctx.db.query(`UPDATE platform_backups SET status=$2, error=$3, finished_at=now() WHERE id=$1`,
      [id, sites.total > sites.failed ? 'partial' : 'failed', [failedSites, t('Panel not saved: {error}', { error })].filter(Boolean).join(' ; ').slice(0, 500)]);
    const { mailTeam } = await import('./mail.js');
    await mailTeam(ctx.db, 'backup.failed', { env: t('Panel'), error });
    throw e;
  }
  // The panel is saved, some sites are not: shown as failed, with how many.
  if (failedSites) throw new Error(failedSites);
}

/**
 * WordPress updates (all available, or the listed items): safety backup, updates, health check;
 * on failure everything is restored from the backup. Inventory and vulnerability matches are refreshed.
 */
async function runWpUpdate(ctx: Ctx, env: any, opId: number, p: { items?: { type: string; slug: string }[]; scope?: 'all' | 'minor'; trigger?: string }, by: number | null) {
  const available = await ctx.agent.wpAvailableUpdates(env.slug);
  const minorOnly = (c: string, l: string) => c.split('.').slice(0, 2).join('.') === l.split('.').slice(0, 2).join('.');
  const todo = available.filter((u) => (p.items ? p.items.some((i) => i.type === u.type && i.slug === u.slug) : true) && (p.scope !== 'minor' || minorOnly(u.current, u.latest)));
  if (!todo.length) return;
  const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change',$2,$3) RETURNING id`,
    [env.id, t('Before WordPress update ({length} item(s))', { length: todo.length }), by])).rows[0];
  await runBackup(ctx, env, pre.id, opId);
  const dbName = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0]?.name ?? null;
  // A site that is already down may well need the update: only a site that worked is put back.
  const worked = await ctx.agent.healthCheck(env.slug);
  const failed: { item: string; error: string }[] = [];
  await markWriting(ctx, opId, pre.id);
  try {
    for (const [i, u] of todo.entries()) {
      await reportPhase(ctx.db, opId, 'update', todo.length > 1 ? (i / todo.length) * 100 : null);
      try { await ctx.agent.wpUpdate(env.slug, u.type as any, u.slug, u.latest); } catch (e) {
        // One component that cannot be updated (expired licence, unreachable vendor) and is still there, at its former
        // version, must not undo the others.
        const now = (await ctx.agent.wpInventory(env.slug)).find((c) => c.type === u.type && c.slug === u.slug);
        if (now?.version !== u.current) throw e;
        failed.push({ item: `${u.type}:${u.slug}`, error: (e as Error).message });
      }
    }
    await reportPhase(ctx.db, opId, 'check');
    if (worked && !(await ctx.agent.healthCheck(env.slug))) throw new Error(t('the site no longer answers after the update'));
  } catch (e) {
    const pending = await putBack(ctx, env, pre.id, dbName);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'wordpress.update_rolled_back', details: { items: todo.map((u) => `${u.type}:${u.slug}`), error: (e as Error).message } });
    throw new Error(t('Update cancelled, previous state restored: {value}', { value: (e as Error).message }) + pending);
  }
  const { refreshInventory, matchFindings } = await import('./security.js');
  await refreshInventory(ctx, env);
  await matchFindings(ctx, [env.id]);
  (await import('../routes/wordpress.js')).dropWordpressLive(env.id);
  const done = todo.filter((u) => !failed.some((f) => f.item === `${u.type}:${u.slug}`));
  if (done.length) {
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'wordpress.updated',
      details: { items: done.map((u) => `${u.type}:${u.slug} ${u.current} → ${u.latest}`), trigger: p.trigger ?? 'manual' } });
  }
  if (failed.length) {
    throw new Error(t('{done} update(s) installed. Not updated, left as they were: {list}', { done: done.length, list: failed.map((f) => `${f.item} (${f.error})`).join(' ; ') }));
  }
}

/**
 * One-click application install (WordPress) into a PHP environment (new, or existing after a safety backup). The administrator password
 * travels encrypted in the operation payload and is erased from it once the run ends, success or not.
 */
async function runAppInstall(ctx: Ctx, env: any, op: any, by: number | null) {
  const p = op.payload as { app: 'wordpress'; title: string; locale: string; admin_user: string; admin_email: string; table_prefix?: string; password_enc?: string; backup?: boolean };
  try {
    if (!p.password_enc) throw new Error(t('admin password missing (operation already run)'));
    let safety: number | null = null;
    if (p.backup) {
      // Existing environment: keep what is there (the WordPress download writes index.php at the web root).
      const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change',$2,$3) RETURNING id`,
        [env.id, t('Before WordPress install'), by])).rows[0];
      await runBackup(ctx, env, pre.id, op.id);
      safety = pre.id;
    }
    const dbRow = (await ctx.db.query(`SELECT name, username, password_enc FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
    if (!dbRow) throw new Error(t('no database for this environment'));
    const host = (env.domains as string[])[0];
    if (safety) await markWriting(ctx, op.id, safety);
    await reportPhase(ctx.db, op.id, 'install');
    const { version } = await ctx.agent.installApp(env.slug, {
      app: p.app, url: `https://${host}`, title: p.title, locale: p.locale, adminUser: p.admin_user, adminEmail: p.admin_email, tablePrefix: p.table_prefix ?? 'wp_',
      adminPassword: decryptSecret(ctx.cfg.appKey, p.password_enc),
      db: { host: databaseHostOf(env), name: dbRow.name, user: dbRow.username, password: decryptSecret(ctx.cfg.appKey, dbRow.password_enc) },
    }).catch(async (e) => { if (safety) await putBack(ctx, env, safety, dbRow.name); throw e; });
    await reportPhase(ctx.db, op.id, 'check');
    const { refreshInventory, matchFindings } = await import('./security.js');
    await refreshInventory(ctx, env);
    await matchFindings(ctx, [env.id]);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'app.installed', details: { app: p.app, version, admin_user: p.admin_user } });
  } finally {
    await ctx.db.query(`UPDATE operations SET payload = payload - 'password_enc' WHERE id=$1`, [op.id]);
  }
}

/**
 * Imports a cPanel backup or a site archive into an environment. A safety backup is taken first;
 * if the import fails, the environment is put back as it was.
 */
async function runImport(ctx: Ctx, env: any, op: any) {
  const p = op.payload as { importId: number; source_enc?: string; dbSource?: string; uploads?: string[] };
  const by = op.requested_by;
  const setImport = (fields: string, vals: unknown[]) => ctx.db.query(`UPDATE site_imports SET ${fields} WHERE id=$1`, [p.importId, ...vals]);
  try {
    if (!p.source_enc) throw new Error(t('source missing (operation already run)'));
    const source = decryptSecret(ctx.cfg.appKey, p.source_enc);
    await setImport(`status='running'`, []);
    const dbRow = (await ctx.db.query(`SELECT name, username, password_enc FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
    const main = (env.domains as string[]).find((d) => !d.endsWith('.localhost')) ?? env.domains[0];
    const spec = {
      source, dbSource: p.dbSource, url: `https://${main}`,
      // The host itself may go over a plan; a customer may not.
      maxBytes: await requestedByStaff(ctx, by) ? undefined : env.disk_mb * 1048576,
      db: dbRow ? { host: databaseHostOf(env), name: dbRow.name, user: dbRow.username, password: decryptSecret(ctx.cfg.appKey, dbRow.password_enc) } : null,
    };
    // A file that will not do is refused here: nothing was changed, there is nothing to put back.
    await reportPhase(ctx.db, op.id, p.uploads?.length ? 'extract' : 'fetch');
    await followSite(ctx, op.id, env.slug, ctx.agent.importCheck(env.slug, spec));
    const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change','Avant import de site',$2) RETURNING id`, [env.id, by])).rows[0];
    await runBackup(ctx, env, pre.id, op.id);
    await setImport(`safety_backup_id=$2`, [pre.id]);
    await markWriting(ctx, op.id, pre.id);
    let report: ImportReport;
    try {
      await reportPhase(ctx.db, op.id, 'files');
      report = await followSite(ctx, op.id, env.slug, ctx.agent.importSite(env.slug, spec));
      await reportPhase(ctx.db, op.id, 'check');
      if (!(await ctx.agent.healthCheck(env.slug))) report.warnings.push(t('The site does not answer correctly yet: check the error log (PHP extensions, PHP version).'));
      await setImport(`status='succeeded', report=$2, finished_at=now()`, [JSON.stringify(report)]);
    } catch (e) {
      const pending = await putBack(ctx, env, pre.id, dbRow?.name ?? null);
      throw new Error(t('Import cancelled, previous state restored: {value}', { value: agentText((e as Error).message) }) + pending);
    }
    // The site is in place: nothing below undoes it.
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'site.imported',
      details: { kind: report.kind, files: report.files, sql: !!report.sqlFile, replacements: report.replacements, safetyBackupId: pre.id } });
    // The files sent are kept when the import fails: only the wrong one has to be sent again.
    for (const id of p.uploads ?? []) await dropUpload(ctx, env.slug, { id }).catch((e) => console.error(`${env.slug}: file sent for the import not removed`, e));
    if (report.tablePrefix) {
      // A plugin that stops WordPress makes the list impossible: the next scan tries again.
      try {
        const { refreshInventory, matchFindings } = await import('./security.js');
        await refreshInventory(ctx, env);
        await matchFindings(ctx, [env.id]);
      } catch (e) { console.warn(`${env.slug}: plugins not listed after the import: ${(e as Error).message}`); }
    }
  } catch (e) {
    (e as Error).message = agentText((e as Error).message);
    await setImport(`status='failed', error=$2, finished_at=now()`, [String((e as Error).message).slice(0, 1000)]);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'site.import_failed', details: { error: (e as Error).message } });
    throw e;
  } finally {
    await ctx.agent.importForget(env.slug).catch(() => { /* the agent clears its working copies when it starts */ });
    await ctx.db.query(`UPDATE operations SET payload = payload - 'source_enc' WHERE id=$1`, [op.id]);
  }
}

/**
 * Copies another environment of the same site into this one: safety backup of the target, copy,
 * WordPress URL replacement, health check; on failure the target is restored from the safety backup.
 */
async function runSync(ctx: Ctx, target: any, opId: number, p: { fromId: number; files: boolean; database: boolean }, by: number | null) {
  const source = await envRow(ctx, p.fromId);
  if (!source || source.site_id !== target.site_id) throw new Error('source invalide');
  const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change',$2,$3) RETURNING id`,
    [target.id, t('Before copying from “{name}”', { name: source.name }), by])).rows[0];
  await runBackup(ctx, target, pre.id, opId);
  const dbOf = async (id: number) => (await ctx.db.query(`SELECT name, username, password_enc FROM databases WHERE environment_id=$1`, [id])).rows[0] ?? null;
  const [srcRow, dstRow] = [await dbOf(source.id), await dbOf(target.id)];
  const [srcDb, dstDb]: (string | null)[] = [srcRow?.name ?? null, dstRow?.name ?? null];
  const main = (d: string[]) => d.find((x) => !x.endsWith('.localhost')) ?? d[0];
  const [from, to] = [main(source.domains), main(target.domains)];
  const database = p.database && !!srcDb && !!dstDb;
  await markWriting(ctx, opId, pre.id);
  try {
    await reportPhase(ctx.db, opId, 'copy');
    await ctx.agent.syncEnvironment({ slug: source.slug, db: srcDb }, { slug: target.slug, db: dstDb }, { files: p.files, database },
      dstRow ? { dbHost: SHARED_DATABASE_HOST, dbUser: dstRow.username, dbPassword: decryptSecret(ctx.cfg.appKey, dstRow.password_enc), fromUrl: from && to ? `https://${from}` : '', toUrl: from && to ? `https://${to}` : '' } : undefined);
    let replaced = 0;
    if (database && from && to && from !== to && target.runtime_pack === 'php' && await ctx.agent.fsStat(target.slug, '/wp-config.php')) {
      // WordPress: the copied database still contains the source URLs, rewritten to the target's main domain.
      await reportPhase(ctx.db, opId, 'addresses');
      replaced = await ctx.agent.wpSearchReplace(target.slug, `https://${from}`, `https://${to}`);
    }
    await reportPhase(ctx.db, opId, 'check');
    // A source that is down itself is often copied to be repaired.
    if (!(await ctx.agent.healthCheck(target.slug)) && await ctx.agent.healthCheck(source.slug)) throw new Error(t('the site no longer answers after the copy'));
    await audit(ctx.db, { actorId: by, clientId: target.client_id, environmentId: target.id, action: 'environment.synced',
      details: { from: source.name, files: p.files, database, urlReplacements: replaced, safetyBackupId: pre.id } });
  } catch (e) {
    const pending = await putBack(ctx, target, pre.id, dstDb);
    await audit(ctx.db, { actorId: by, clientId: target.client_id, environmentId: target.id, action: 'environment.sync_rolled_back', details: { from: source.name, error: (e as Error).message } });
    throw new Error(t('Copy cancelled, previous state restored: {value}', { value: (e as Error).message }) + pending);
  }
}

/**
 * One panel process runs the worker, so anything still "running" when it starts was cut short by a restart
 * (update, crash, reboot). Left as is, such an operation would block its environment's queue, and a heavy one
 * (backup, scan…) every heavy operation of the platform, for good. They are closed as failed, with their records; one
 * that was rewriting its site is followed by the return of the safety backup it had taken (safety-restore).
 */
export async function recoverInterrupted(ctx: Ctx): Promise<number> {
  const why = t('Interrupted (server restart).');
  const ops = (await ctx.db.query(
    `UPDATE operations SET status='failed', finished_at=now(), error=$1 WHERE status='running' RETURNING id, kind, environment_id, payload`, [why])).rows;
  if (!ops.length) return 0;
  const deps = (await ctx.db.query(`UPDATE deployments SET status='failed', finished_at=now() WHERE status='running' RETURNING id, orchestrator_ref`)).rows;
  if (deps.length) {
    // The agent may have gone on without the panel: a deployment shown as failed must not put its version online later.
    for (const d of deps) if (d.orchestrator_ref) await ctx.orch.cancelDeployment(d.orchestrator_ref).catch(() => { /* already over */ });
    const ids = deps.map((d: { id: number }) => d.id);
    await ctx.db.query(`UPDATE deployment_steps SET status='failed', finished_at=now() WHERE status='running' AND deployment_id = ANY($1)`, [ids]);
    await ctx.db.query(`INSERT INTO deployment_logs (deployment_id, level, line) SELECT unnest($1::int[]), 'error', $2`, [ids, why]);
  }
  await ctx.db.query(`UPDATE backups SET status='failed', finished_at=now(), note=$1 WHERE status='running'`, [why]);
  await ctx.db.query(`UPDATE site_imports SET status='failed', finished_at=now(), error=$1 WHERE status='running'`, [why]);
  // The previous container keeps serving during a deployment: the periodic check aligns the status with reality.
  await ctx.db.query(`UPDATE environments SET status = CASE WHEN orchestrator_ref IS NULL THEN 'error' ELSE 'running' END WHERE status='deploying'`);
  for (const op of ops) {
    if (op.kind === 'import' && op.environment_id) {
      // The agent goes on with what the former panel asked: it drops its working copies once done.
      const slug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [op.environment_id])).rows[0]?.slug;
      if (slug) void ctx.agent.importForget(slug).catch(() => { /* cleared when the agent starts */ });
    }
    if (op.kind === 'restore-revert') await ctx.db.query(`UPDATE restores SET status='to_decide' WHERE id=$1 AND status='reverting'`, [op.payload.restoreId]);
    // The return itself may be what was cut short.
    const safety = op.environment_id && (op.payload?.safetyBackupId ?? (op.kind === 'safety-restore' ? op.payload.backupId : null));
    if (safety) {
      await enqueue(ctx.db, op.environment_id, 'safety-restore', { backupId: safety }, null);
      await ctx.db.query(`UPDATE operations SET error=$2, payload = payload - 'safetyBackupId' WHERE id=$1`, [op.id, `${why} ${t('The state before this operation is put back.')}`]);
    }
    await audit(ctx.db, { action: 'operation.interrupted', environmentId: op.environment_id, details: { operation_id: op.id, kind: op.kind } });
  }
  console.warn(`${ops.length} operation(s) interrupted by the restart closed as failed`);
  return ops.length;
}

/** Work asked by the team that runs the server, not by one of its customers. */
export async function requestedByStaff(ctx: Ctx, by: number | null): Promise<boolean> {
  return by != null && ((await ctx.db.query(`SELECT role FROM users WHERE id=$1`, [by])).rows[0]?.role ?? '') !== 'client';
}

/** Wakes every idle operation lane. */
const wakeLanes = new Set<() => void>();
let nudges = 0; // a lane at work when called looks again before it sleeps
/** Called after enqueueing: the worker starts the operation at once instead of waiting for its next poll. */
export function nudgeWorker() { nudges++; reading?.abort(); for (const wake of [...wakeLanes]) wake(); }

/**
 * Background loops, independent of each other so that a long operation (build, backup, restore) never holds the rest:
 *  - one loop per lane of operations. Busy: back-to-back. Idle: sleeps (1 s, doubling to idleMaxMs) unless woken by nudgeWorker();
 *  - deliveries: notifications, e-mails (sign-in codes expire after 10 minutes) and webhooks, every deliveryMs;
 *  - the scheduler (customers' cron jobs, uptime, backups…), every schedulerTickSec; its long jobs run in the background.
 * An idle panel still makes a few queries every few seconds only.
 */
export function startWorker(ctx: Ctx, defaults: { intervalMs?: number; idleMaxMs?: number; deliveryMs?: number; tickMs?: number } = {}) {
  // Pauses come from the Resources settings (read through a short cache), unless the caller fixes them.
  let intervalMs = defaults.intervalMs ?? 1000, idleMaxMs = defaults.idleMaxMs ?? 8000, tickMs = defaults.tickMs ?? 15_000;
  const deliveryMs = defaults.deliveryMs ?? 5_000;
  let stopped = false;
  const sleepers = new Set<() => void>();
  const tune = async () => {
    const r = await getResources(ctx.db).catch(() => null);
    if (!r) return;
    intervalMs = defaults.intervalMs ?? r.workerIntervalMs; idleMaxMs = defaults.idleMaxMs ?? r.workerIdleMaxMs; tickMs = defaults.tickMs ?? r.schedulerTickSec * 1000;
  };
  /** Resolves after ms, or at once when woken (true) by a stop or, for the lanes, by nudgeWorker(). */
  const sleep = (ms: number, lane = false) => new Promise<boolean>((resolve) => {
    if (stopped) return resolve(true);
    const end = (woken: boolean) => { clearTimeout(timer); sleepers.delete(wake); wakeLanes.delete(wake); resolve(woken); };
    const wake = () => end(true);
    const timer = setTimeout(() => end(false), ms);
    sleepers.add(wake);
    if (lane) wakeLanes.add(wake);
  });

  const operations = async (lane: Lane) => {
    let idle = intervalMs;
    while (!stopped) {
      try {
        await tune();
        // Mail jobs run on their own (one at a time, not awaited): a long export never delays site operations.
        if (lane === 'light') { (await import('./mailjobs.js')).kickMailJobs(ctx); (await import('./mail-migration.js')).kickMailMigrations(ctx); }
        const seen = nudges;
        if (await workOnce(ctx, lane, () => stopped)) { idle = intervalMs; nudgeWorker(); continue; }
        if (nudges !== seen) { idle = intervalMs; continue; }
        idle = await sleep(idle, true) ? intervalMs : Math.min(idleMaxMs, idle * 2);
      } catch (e) {
        console.error('worker error', e);
        await sleep(intervalMs);
      }
    }
  };
  const deliveries = async () => {
    const { flushNotifications } = await import('./notifications.js');
    const { flushOutbox } = await import('./mail.js');
    const { flushWebhooks } = await import('./webhooks.js');
    const { directMailIdle, kickDirectMail } = await import('./mail-direct.js');
    const { resolveRelay } = await import('./mail-relay.js');
    while (!stopped) {
      // Notification channels first: their e-mails then leave in the same turn. One that fails never holds the others.
      for (const flush of [() => flushNotifications(ctx), () => flushOutbox(ctx.db, ctx.mailer, 20, ctx.cfg.publicUrl), () => flushWebhooks(ctx)]) {
        if (stopped) break;
        await flush().catch((e) => console.error('delivery error', e));
      }
      // Not awaited: a slow mail server on the other side holds nothing here.
      const way = await resolveRelay(ctx.db, ctx.cfg).catch(() => null);
      if (way && !stopped) kickDirectMail(ctx.db, ctx.cfg, ctx.dns.target, way.source === 'direct', () => stopped);
      await sleep(deliveryMs);
    }
    await directMailIdle();
  };
  /** Until every database has answered: after a minute, then less and less often, at most once an hour. */
  const databaseOwners = async () => {
    for (let wait = 60_000; !stopped; wait = Math.min(3_600_000, wait * 2)) {
      try {
        const { moved, left } = await claimDatabases(ctx, () => stopped);
        if (moved) console.log(`${moved} database object(s) given back to their site's account`);
        if (!left) return;
      } catch (e) { console.error('database owners not checked', e); }
      await sleep(wait);
    }
  };
  const scheduler = async () => {
    const { schedulerTick } = await import('./automation.js');
    const background = new Map<string, Promise<unknown>>();
    while (!stopped) {
      // One tick at a time: most jobs must never run beside themselves.
      await schedulerTick(ctx, new Date(), { background }).catch((e) => console.error('scheduler error', e));
      await sleep(tickMs);
    }
    await Promise.all(background.values());
  };
  const run = async () => {
    await (await import('./mailjobs.js')).requeueStaleMailJobs(ctx).catch(() => undefined);
    await (await import('./mail-migration.js')).requeueStaleMigrations(ctx).catch(() => undefined);
    // Before any lane starts: whatever is "running" now was cut short by the last stop.
    await recoverInterrupted(ctx).catch((e) => console.error('recovery of interrupted operations failed', e));
    await import('./server-move.js').then((m) => m.resumeMoves(ctx)).catch((e) => console.error('transfers not resumed', e));
    await tune();
    await Promise.all([operations('light'), operations('build'), operations('heavy'), deliveries(), scheduler(), databaseOwners()]);
  };
  const done = run();
  // Stops taking new work and resolves once what is in progress (if any) has finished.
  return () => { stopped = true; reading?.abort(); for (const wake of [...sleepers]) wake(); return done; };
}
