import { runDueJobs } from './cron.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';
import { enqueue } from './operations.js';
import { getResources } from '../lib/resources.js';

// ===========================================================================
// TOTP (RFC 6238) — second factor for staff accounts
// ===========================================================================
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, '').toUpperCase().replace(/\s/g, '');
  let bits = 0, value = 0; const out: number[] = [];
  for (const c of clean) { const i = B32.indexOf(c); if (i < 0) throw new Error('base32 invalide'); value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export const newTotpSecret = () => base32Encode(randomBytes(20));
export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
export const currentStep = (now = Date.now()) => Math.floor(now / 30_000);
/** Accepts the current code and ±1 step; returns the matched step (to block replays) or null. */
export function verifyTotp(secret: string, code: string, now = Date.now(), lastStep?: number | null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const s = currentStep(now);
  for (const st of [s - 1, s, s + 1]) {
    if (lastStep != null && st <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(totp(secret, st)), Buffer.from(code))) return st;
  }
  return null;
}
export const otpauthUrl = (email: string, secret: string) =>
  `otpauth://totp/Navirack:${encodeURIComponent(email)}?secret=${secret}&issuer=Navirack&algorithm=SHA1&digits=6&period=30`;

// ===========================================================================
// Git push webhooks (GitHub, Gitea/Forgejo, GitLab, Bitbucket) → deployment
// ===========================================================================
export interface PushEvent { provider: string; branch: string | null; sha: string | null; message: string | null; author: string | null; ping?: boolean }

export function newWebhookSecret() { return randomBytes(24).toString('base64url'); }

/** Verifies the provider signature and extracts the push. Returns null when the signature is invalid. */
export function parsePush(headers: Record<string, unknown>, raw: Buffer, secret: string): PushEvent | null {
  const h = (k: string) => (headers[k] as string | undefined) ?? undefined;
  const hmacHex = createHmac('sha256', secret).update(raw).digest('hex');
  const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  let provider: string;
  if (h('x-github-event')) {
    if (!eq(h('x-hub-signature-256') ?? '', `sha256=${hmacHex}`)) return null;
    provider = 'github';
    if (h('x-github-event') === 'ping') return { provider, branch: null, sha: null, message: null, author: null, ping: true };
    if (h('x-github-event') !== 'push') return { provider, branch: null, sha: null, message: null, author: null, ping: true };
  } else if (h('x-gitea-event') || h('x-forgejo-event')) {
    if (!eq(h('x-gitea-signature') ?? h('x-forgejo-signature') ?? '', hmacHex)) return null;
    provider = 'gitea';
    if ((h('x-gitea-event') ?? h('x-forgejo-event')) !== 'push') return { provider, branch: null, sha: null, message: null, author: null, ping: true };
  } else if (h('x-gitlab-event')) {
    if (!eq(h('x-gitlab-token') ?? '', secret)) return null;
    provider = 'gitlab';
    if (h('x-gitlab-event') !== 'Push Hook') return { provider, branch: null, sha: null, message: null, author: null, ping: true };
  } else if (h('x-event-key')) {
    // Bitbucket Cloud: X-Hub-Signature carries sha256=<HMAC> when the webhook has a secret.
    if (!eq(h('x-hub-signature') ?? '', `sha256=${hmacHex}`)) return null;
    provider = 'bitbucket';
    if (h('x-event-key') !== 'repo:push') return { provider, branch: null, sha: null, message: null, author: null, ping: true };
    const change = JSON.parse(raw.toString('utf8') || '{}')?.push?.changes?.at?.(-1);
    const n = change?.new;
    if (!n || n.type !== 'branch') return { provider, branch: null, sha: null, message: null, author: null, ping: true };
    return { provider, branch: String(n.name), sha: n.target?.hash ?? null, message: n.target?.message?.split('\n')[0]?.slice(0, 200) ?? null, author: n.target?.author?.user?.display_name ?? n.target?.author?.raw ?? null };
  } else return null;
  const p = JSON.parse(raw.toString('utf8') || '{}');
  const ref: string = p.ref ?? '';
  const branch = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
  const sha = p.after ?? p.checkout_sha ?? null;
  const head = p.head_commit ?? (Array.isArray(p.commits) ? p.commits[p.commits.length - 1] : null);
  if (sha && /^0+$/.test(sha)) return { provider, branch, sha: null, message: null, author: null, ping: true }; // branch deleted
  return { provider, branch, sha, message: head?.message?.split('\n')[0]?.slice(0, 200) ?? null, author: head?.author?.name ?? p.user_name ?? null };
}

// ===========================================================================
// Runtime catalog sync (endoflife.date API v1)
// ===========================================================================
export type Fetcher = (url: string) => Promise<any>;
export const httpFetcher: Fetcher = async (url) => {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r.json();
};

/** Pulls branches of every pack from endoflife.date and upserts runtime_branches. New branches arrive as candidates. */
export async function syncCatalog(ctx: Ctx, fetcher: Fetcher = httpFetcher): Promise<{ pack: string; added: string[]; updated: number; error?: string }[]> {
  const report = [];
  for (const pack of ctx.packs.values()) {
    try {
      const data = await fetcher(`https://endoflife.date/api/v1/products/${pack.upstream.eol_product}`);
      const releases: any[] = data?.result?.releases ?? [];
      const known = new Set(pack.branches.map((b) => b.branch));
      const existing = new Set((await ctx.db.query(`SELECT branch FROM runtime_branches WHERE pack=$1`, [pack.id])).rows.map((r) => r.branch));
      const added: string[] = []; let updated = 0;
      const newestKnown = pack.branches.map((b) => b.released_at ?? '').sort().pop() ?? '';
      for (const r of releases) {
        if (!r?.name) continue;
        const isNewer = (r.releaseDate ?? '') >= newestKnown;
        if (!known.has(r.name) && !existing.has(r.name) && !isNewer) continue; // ignore very old branches
        const status = r.isEol ? 'eol' : 'managed';
        const isNewRow = !known.has(r.name) && !existing.has(r.name);
        await ctx.db.query(
          `INSERT INTO runtime_branches (pack, branch, latest_patch, released_at, eol_at, lts, status, published)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (pack, branch) DO UPDATE SET latest_patch=EXCLUDED.latest_patch, released_at=EXCLUDED.released_at,
             eol_at=EXCLUDED.eol_at, lts=EXCLUDED.lts, updated_at=now()`,
          [pack.id, r.name, r.latest?.name ?? null, r.releaseDate ?? null, typeof r.eolFrom === 'string' ? r.eolFrom : null, !!r.isLts,
            isNewRow ? 'candidate' : status, known.has(r.name)]);
        if (isNewRow) added.push(r.name); else updated++;
      }
      if (added.length) await audit(ctx.db, { action: 'catalog.new_branch', details: { pack: pack.id, branches: added } });
      report.push({ pack: pack.id, added, updated });
    } catch (e) {
      report.push({ pack: pack.id, added: [], updated: 0, error: (e as Error).message });
    }
  }
  await applyCatalogOverrides(ctx);
  return report;
}

/** Merges synced upstream data into the in-memory packs (latest patch, EOL, published candidates). */
export async function applyCatalogOverrides(ctx: Ctx) {
  const { rows } = await ctx.db.query(`SELECT * FROM runtime_branches`);
  for (const r of rows) {
    const pack = ctx.packs.get(r.pack);
    if (!pack) continue;
    const iso = (d: any) => (d ? new Date(d).toISOString().slice(0, 10) : undefined);
    let b = pack.branches.find((x) => x.branch === r.branch);
    if (!b) {
      b = { branch: r.branch, candidate: !r.published };
      pack.branches.push(b);
    }
    b.latest_patch = r.latest_patch ?? b.latest_patch;
    b.released_at = iso(r.released_at) ?? b.released_at;
    b.eol_at = iso(r.eol_at) ?? b.eol_at;
    b.lts = r.lts || b.lts;
    if (r.published) b.candidate = false;
  }
  await retainUsedBranches(ctx);
  for (const p of ctx.packs.values()) p.branches.sort((a, b) => (b.released_at ?? '9999').localeCompare(a.released_at ?? '9999'));
}

/** Number of environments on each runtime version, keyed "pack/branch". */
export async function branchUsage(ctx: Ctx, clientId?: number): Promise<Map<string, number>> {
  const { rows } = await ctx.db.query(
    `SELECT s.runtime_pack AS pack, e.runtime_branch AS branch, count(*)::int AS n FROM environments e JOIN sites s ON s.id=e.site_id
      ${clientId !== undefined ? 'WHERE s.client_id=$1' : ''} GROUP BY 1, 2`, clientId !== undefined ? [clientId] : []);
  return new Map(rows.map((r: any) => [`${r.pack}/${r.branch}`, r.n]));
}

/**
 * A runtime version still used by a site or an app is never dropped from the catalogue: if a pack update or
 * the upstream catalogue no longer lists it, it stays as an end-of-life entry until the last environment moves off it.
 */
export async function retainUsedBranches(ctx: Ctx) {
  for (const key of (await branchUsage(ctx)).keys()) {
    const cut = key.indexOf('/');
    const pack = ctx.packs.get(key.slice(0, cut));
    const branch = key.slice(cut + 1);
    if (pack && branch && !pack.branches.some((b) => b.branch === branch)) pack.branches.push({ branch, retired: true });
  }
}

// ===========================================================================
// Scheduler: periodic jobs, each guarded by its own interval
// ===========================================================================
/**
 * Claims a periodic job in one statement: true for the single caller that moved its last run forward.
 * Several panel processes can share one database: only one of them runs each job.
 */
async function due(q: Queryable, job: string, everyMs: number, now: Date) {
  const r = await q.query(
    `INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=EXCLUDED.last_run
      WHERE scheduler_runs.last_run <= $2::timestamptz - make_interval(secs => $3::double precision / 1000) RETURNING job`,
    [job, now.toISOString(), everyMs]);
  return r.rows.length > 0;
}

export async function schedulerTick(ctx: Ctx, now = new Date(), opts: { fetcher?: Fetcher; awaitCron?: boolean; background?: Map<string, Promise<unknown>> } = {}) {
  const ran: string[] = [];
  // Jobs that wait for the backup destination (hours, behind a long backup): in the background when the caller keeps
  // track of them, so that cron jobs and uptime checks go on. Never twice at once.
  const slow = async (job: string, run: () => Promise<unknown>) => {
    if (!opts.background) { await run(); return; }
    if (opts.background.has(job)) return;
    opts.background.set(job, run().catch((e) => console.error(`${job} failed`, e)).finally(() => opts.background!.delete(job)));
  };
  const res = await getResources(ctx.db);
  const min = 60_000;
  // Other panel processes may have changed the allowed network targets or the bans.
  const { refreshEgressPolicy } = await import('../lib/egress.js');
  await refreshEgressPolicy(ctx.db);
  // IP bans: failed sign-ins on each server (SFTP, WordPress) every minute, active bans pushed to the servers.
  if (await due(ctx.db, 'ip-bans', min, now)) {
    ran.push('ip-bans');
    const bans = await import('./ip-bans.js');
    await bans.ingestServerFailures(ctx, now);
    await bans.syncBansToServers(ctx);
    await bans.purgeIpBans(ctx.db, now);
  }
  // Scheduled tasks: checked on every tick (cheap indexed query); runs start in the background.
  if (await runDueJobs(ctx, now, { await: opts.awaitCron })) ran.push('cron');
  // Scheduled backups: each environment's hours (1 to 24 a day), one per hour slot.
  if (await due(ctx.db, 'backups', res.backupsCheckMin * min, now)) {
    ran.push('backups');
    const { scheduleBackups } = await import('./backups.js');
    await scheduleBackups(ctx, now, enqueue);
  }
  // Backups of the mailboxes, at their own hours.
  if (await due(ctx.db, 'mail-backups', res.backupsCheckMin * min, now)) {
    const { scheduleMailBackups } = await import('./mail-backup.js');
    if (await scheduleMailBackups(ctx, now)) ran.push('mail-backups');
  }
  // Restore drills (each night at the chosen hour) and the weekly integrity check of the destinations.
  if (await due(ctx.db, 'backup-drills', 50 * min, now)) {
    const { scheduleDrills } = await import('./backup-verify.js');
    if (await scheduleDrills(ctx, now)) ran.push('backup-drills');
  }
  if (await due(ctx.db, 'backup-integrity', 7 * 24 * 60 * min, now)) {
    const { scheduleIntegrity } = await import('./backup-verify.js');
    if (await scheduleIntegrity(ctx, now)) ran.push('backup-integrity');
  }
  // Maintenance windows that reached their end: the site is served again (checked every minute).
  if (await due(ctx.db, 'maintenance-end', min, now)) {
    const { endExpiredMaintenance } = await import('./maintenance.js');
    if (await endExpiredMaintenance(ctx, now)) ran.push('maintenance-end');
  }
  // Sites given to another server: opened again when it says nothing more; brought from one: settled once the DNS has moved.
  if (await due(ctx.db, 'moved-sites', 30 * min, now)) {
    const sw = await import('./server-switch.js');
    const apps = await import('./server-move-apps.js');
    if (await sw.reopenAbandoned(ctx, now) + await sw.settleSwitched(ctx, now) + await apps.settleApps(ctx, now)) ran.push('moved-sites');
  }
  // Mailboxes brought from another server: the next look at the old ones, until the DNS leads here.
  if (await due(ctx.db, 'moved-mail', min, now)) {
    ran.push('moved-mail');
    const { runMailMoves } = await import('./server-move-mail.js');
    await slow('moved-mail', () => runMailMoves(ctx, now));
  }
  // Applications brought from another server: copies and switches due, taken up again after a restart.
  if (await due(ctx.db, 'moved-apps', min, now)) {
    ran.push('moved-apps');
    const { runAppMoves } = await import('./server-move-apps.js');
    await slow('moved-apps', () => runAppMoves(ctx, now, 'switches'));
    await slow('moved-apps-copies', () => runAppMoves(ctx, now, 'copies'));
  }
  // Panel backup (database and secrets): checked every 10 minutes so that its hour is never missed.
  if (await due(ctx.db, 'panel-backup', 10 * min, now)) {
    ran.push('panel-backup');
    const pb = await import('./panel-backup.js');
    await pb.schedulePanelBackup(ctx, now);
    await slow('panel-backup', () => pb.purgePanelBackups(ctx, now));
  }
  // Sites or panel no longer saved: one mail a day to the team, in the morning.
  if (now.getUTCHours() === 7 && await due(ctx.db, 'backup-health', 20 * 60 * min, now)) {
    ran.push('backup-health');
    const { reportStaleBackups } = await import('./backups.js');
    await reportStaleBackups(ctx, now);
  }
  // New version of the panel on the branch it follows: checked every 6 hours (the Updates page and the menu badge show it).
  if (await due(ctx.db, 'panel-update-check', 6 * 60 * min, now)) {
    ran.push('panel-update-check');
    const { checkForUpdate } = await import('../routes/updates.js');
    await checkForUpdate(ctx).catch(() => { /* no agent, no network: the page says so when opened */ });
  }
  // Database managers: idle sessions end, containers nobody uses are removed (every minute).
  if (ctx.dbToolsIdle && await due(ctx.db, 'db-tools-idle', min, now)) {
    if ((await ctx.dbToolsIdle(now)).length) ran.push('db-tools-idle');
  }
  if (ctx.servicesTick && await due(ctx.db, 'services-tick', min, now)) await slow('services-tick', () => ctx.servicesTick!());
  if (ctx.servicesDisk && await due(ctx.db, 'services-disk', 60 * min, now)) await slow('services-disk', () => ctx.servicesDisk!(now));
  // Retention (count or days), freeing space on the destination; undecided restores kept after the deadline.
  if (await due(ctx.db, 'retention', 60 * 60_000, now)) {
    ran.push('retention');
    const { applyRetention } = await import('./backups.js');
    await slow('retention', async () => {
      await applyRetention(ctx, now);
      await (await import('./mail-backup.js')).applyMailRetention(ctx, now);
    });
  }
  {
    const { finalizePlatformBackups } = await import('./backups.js');
    await finalizePlatformBackups(ctx);
  }
  // Reconciliation: the engine is the truth for container state.
  if (await due(ctx.db, 'reconcile', res.reconcileMin * min, now)) {
    ran.push('reconcile');
    const { rows } = await ctx.db.query(
      `SELECT e.id, e.status, e.orchestrator_ref, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id
        WHERE e.orchestrator_ref IS NOT NULL AND e.status IN ('running','stopped')
          AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.environment_id=e.id AND o.status IN ('queued','running'))`);
    for (const e of rows) {
      let actual: string;
      try { actual = await ctx.orch.status(e.orchestrator_ref); } catch { continue; }
      if ((actual === 'running' || actual === 'stopped') && actual !== e.status) {
        // Unless an operation has started since: the status is then its own to write.
        const set = await ctx.db.query(`UPDATE environments SET status=$2 WHERE id=$1 AND status=$3
          AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.environment_id=environments.id AND o.status IN ('queued','running')) RETURNING id`, [e.id, actual, e.status]);
        if (!set.rows.length) continue;
        await audit(ctx.db, { clientId: e.client_id, environmentId: e.id, action: 'environment.drift', details: { expected: e.status, actual } });
        ctx.bus.publish({ type: 'environment.updated', clientId: e.client_id, environmentId: e.id, data: { status: actual } });
      }
    }
  }
  // Scheduled antivirus scans (inventory + vulnerabilities + malware): the platform's hours, at least one a day, or
  // each environment's own; the environments due in the same hour share one server-wide operation, so that ClamAV
  // loads its signatures once per server instead of once per site.
  if (await due(ctx.db, 'scans-check', min, now)) {
    const { scheduleScans } = await import('../lib/scan-schedule.js');
    if (await scheduleScans(ctx.db, now)) ran.push('scans');
  }
  // Grouped security digest (one mail per client).
  if (await due(ctx.db, 'security-digest', 5 * 60_000, now)) {
    ran.push('security-digest');
    const { notifyFindings } = await import('./security.js');
    await notifyFindings(ctx);
  }
  // Retention of personal data in logs (controls C1, C3, C6): audit 13 months, connection data 1 year.
  if (await due(ctx.db, 'log-retention', 24 * 3600_000, now)) {
    ran.push('log-retention');
    await ctx.db.query(`DELETE FROM audit_events WHERE at < $1::timestamptz - interval '13 months'`, [now.toISOString()]);
    await ctx.db.query(`DELETE FROM access_sessions WHERE at < $1::timestamptz - interval '1 year'`, [now.toISOString()]);
    await ctx.db.query(`DELETE FROM sessions WHERE expires_at < now()`);
    // Send log holds recipient addresses (personal data): 30 days is enough to investigate abuse.
    await ctx.db.query(`DELETE FROM mail_log WHERE created_at < $1::timestamptz - interval '30 days'`, [now.toISOString()]);
    await (await import('./mail-direct.js')).purgeMailQueue(ctx.db, now);
  }
  // WordPress automatic updates: looked at every quarter of an hour; each environment runs once a day at its own hour
  // (default: 04:00 UTC, after the 03:00 security scan; set in Resources).
  if (await due(ctx.db, 'wp-auto-update', 15 * min, now)) {
    ran.push('wp-auto-update');
    const { autoUpdateWordpress } = await import('../routes/wordpress.js');
    await autoUpdateWordpress(ctx, now, res.wpUpdateHourUtc);
  }
  // Uptime: looked at every minute; each environment is checked at its own interval (default: Resources, 5 minutes).
  if (await due(ctx.db, 'uptime', min - 5_000, now)) {
    ran.push('uptime');
    const { checkUptime, defaultProbe } = await import('./uptime.js');
    await checkUptime(ctx, ctx.probe ?? defaultProbe, now, res.uptimeMin);
  }
  // Certificates: daily, warns 14 days before expiry.
  if (await due(ctx.db, 'certificates', 24 * 3600_000, now)) {
    ran.push('certificates');
    const { checkCertificates, defaultHttpChecker } = await import('./httpcheck.js');
    await checkCertificates(ctx, ctx.httpChecker ?? defaultHttpChecker, now);
  }
  // Let's Encrypt certificates of the sites (DNS-01): renewed 30 days before expiry, checked twice a day.
  if (await due(ctx.db, 'cert-renew', 12 * 3600_000, now)) {
    ran.push('cert-renew');
    const { renewLetsEncrypt } = await import('../routes/certs.js');
    await renewLetsEncrypt(ctx, now);
  }
  // Server monitoring: host sample and SSH events every minute, hourly rollup, daily compressed archives.
  if (await due(ctx.db, 'host-sample', res.hostSampleMin * min, now)) {
    ran.push('host-sample');
    const m = await import('./monitoring.js');
    await m.recordSample(ctx, new Date(Math.floor(now.getTime() / 60_000) * 60_000), await m.readHost());
    await m.resourceAlerts(ctx, now);
    await m.ingestHostAuth(ctx, now);
  }
  if (await due(ctx.db, 'host-rollup', 3600_000, now)) {
    ran.push('host-rollup');
    const { rollupHost } = await import('./monitoring.js');
    await rollupHost(ctx, now);
    const { rollupUsage } = await import('./usage.js');
    await rollupUsage(ctx, now);
  }
  // Docker disk space of each server: checked every hour, cleaned when above the server's threshold.
  if (await due(ctx.db, 'docker-cleanup', 3600_000, now)) {
    ran.push('docker-cleanup');
    const { scheduleDockerCleanups } = await import('./docker-cleanup.js');
    await scheduleDockerCleanups(ctx);
  }
  if (await due(ctx.db, 'log-archive', 3600_000, now)) {
    ran.push('log-archive');
    const { archiveYesterday } = await import('./monitoring.js');
    await archiveYesterday(ctx, now).catch(() => []);
  }
  // Resource usage: every 5 minutes by default (also raises disk quota alerts).
  if (await due(ctx.db, 'usage', res.usageMin * min, now)) {
    ran.push('usage');
    const { sampleUsage } = await import('./usage.js');
    await sampleUsage(ctx, now);
  }
  // Catalog sync: daily.
  if (await due(ctx.db, 'catalog', 24 * 3600_000, now)) {
    ran.push('catalog');
    await syncCatalog(ctx, opts.fetcher).catch(() => undefined);
  }
  return ran;
}
