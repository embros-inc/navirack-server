/**
 * IP bans. Repeated failed sign-ins ban the address for a while, on the panel and on every server:
 *
 * - panel: failed password, e-mail code, two-factor code or passkey (recorded where they are audited);
 * - sftp / ssh accounts of the sites: failures seen by the panel's authentication hooks;
 * - ssh to the host: failures read from the host's log (monitoring ingestion);
 * - wordpress: failed logins (POST /wp-login.php answered 200) read by each server's agent from its proxy access log.
 *
 * Each source can be turned off. On a server updated from before the bans, wordpress and ssh to the host start off.
 *
 * A ban lasts the configured time, longer for an address banned again within 7 days (×4 each time, up to a week).
 * Addresses of the allowlist, private ones, those of the servers, of Cloudflare's proxies (a ban there would cut every site behind it) and
 * of a team member who signed in in the last 24 hours are never banned automatically. The panel refuses a banned
 * address at once; each server drops its traffic through an nftables set (agent/bans.go) synchronised every minute.
 */
import { isIP } from 'node:net';
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';
import { isPrivateAddress, NetworkSet, parseNetwork } from '../lib/egress.js';
import { CLOUDFLARE_RANGES } from '../lib/client-ip.js';
import { agentOfServer } from './security-tools.js';

export const BAN_SOURCES = ['panel', 'sftp', 'ssh', 'host-ssh', 'wordpress', 'manual'] as const;
export type BanSource = typeof BAN_SOURCES[number];

const rule = (failures: number, windowMin: number) => z.object({
  on: z.boolean().default(true),
  failures: z.number().int().min(3).max(1000).default(failures),
  windowMin: z.number().int().min(1).max(1440).default(windowMin),
}).default({ on: true, failures, windowMin });

export const banSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  panel: rule(10, 15),
  sftp: rule(10, 15),
  ssh: rule(10, 15),
  'host-ssh': rule(8, 10),
  wordpress: rule(20, 10),
  banMin: z.number().int().min(5).max(10080).default(60),
  maxBanMin: z.number().int().min(60).max(525600).default(10080),
  allowlist: z.array(z.string().trim().refine((s) => !!parseNetwork(s), { message: 'invalid network' })).max(200).default([]),
});
export type BanSettings = z.infer<typeof banSettingsSchema>;
export const BAN_KEY = 'ip-bans';

// Cloudflare's proxy ranges (lib/client-ip.ts): behind Cloudflare, the address a site sees is one of these, shared by
// all its visitors. The panel reads the visitor from CF-Connecting-IP; a site's agent from its proxy log.
export const CLOUDFLARE = CLOUDFLARE_RANGES;

/** Normalises an address (IPv4-mapped IPv6 → IPv4, lower case); null when it is not an address. */
export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v = ip.trim().toLowerCase().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  return isIP(v) ? v : null;
}

const listOf = (nets: string[]) => {
  const b = new NetworkSet();
  for (const n of nets) { const x = parseNetwork(n); if (x) b.add(x.address, x.prefix, x.family); }
  return b;
};
const inList = (b: NetworkSet, ip: string) => b.has(ip);
const cloudflare = listOf(CLOUDFLARE);

// Per-process cache of the active bans and the settings (reloaded every 15 s and at once on a change here).
let settings: BanSettings = banSettingsSchema.parse({});
let allow = new NetworkSet();
let banned = new Map<string, { id: number; until: string | null; source: string }>();
let loadedAt = 0;

export async function getBanSettings(db: Queryable): Promise<BanSettings> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [BAN_KEY])).rows[0]?.value;
  let obj: Record<string, unknown> = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { /* defaults */ }
  const out: Record<string, unknown> = {};
  for (const [k, field] of Object.entries(banSettingsSchema.shape)) {
    const r = (field as z.ZodTypeAny).safeParse(obj[k]);
    out[k] = r.success ? r.data : (field as z.ZodTypeAny).parse(undefined);
  }
  return out as BanSettings;
}

export async function loadIpBans(db: Queryable) {
  settings = await getBanSettings(db);
  allow = listOf(settings.allowlist);
  const rows = (await db.query(`SELECT id, ip, until, source FROM ip_bans WHERE lifted_at IS NULL AND (until IS NULL OR until > now())`)).rows;
  banned = new Map(rows.map((r: any) => [r.ip, { id: r.id, until: r.until, source: r.source }]));
  loadedAt = Date.now();
}
async function fresh(db: Queryable) { if (Date.now() - loadedAt > 15_000) await loadIpBans(db); }

/**
 * Addresses never banned automatically: the allowlist, the servers, Cloudflare's proxies, and private ones. Docker shows
 * every IPv6 visitor, and the sites themselves, as the gateway of a private network: a ban there would cut them all.
 */
export async function protectedAddress(db: Queryable, ip: string): Promise<string | null> {
  if (inList(allow, ip)) return 'allowlist';
  if (inList(cloudflare, ip)) return 'cloudflare';
  if (isPrivateAddress(ip)) return 'private';
  if ((await db.query(`SELECT 1 FROM servers WHERE agent_ip=$1 LIMIT 1`, [ip])).rows.length) return 'server';
  return null;
}

/** Whether the panel must refuse this address now. */
export async function isBanned(db: Queryable, rawIp: string | null | undefined): Promise<boolean> {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  await fresh(db);
  const b = banned.get(ip);
  if (!b) return false;
  if (b.until && new Date(b.until) <= new Date()) { banned.delete(ip); return false; }
  return !inList(allow, ip);
}

/** Bans an address now. Returns the ban, or null when it is protected or already banned. */
export async function banIp(db: Queryable, rawIp: string, source: BanSource, opts: { reason?: string; minutes?: number | null; by?: number | null; hits?: number } = {}) {
  const ip = normalizeIp(rawIp);
  if (!ip) return null;
  await fresh(db);
  const current = (await db.query(`SELECT id FROM ip_bans WHERE ip=$1 AND lifted_at IS NULL AND (until IS NULL OR until > now())`, [ip])).rows[0];
  if (current) return null;
  let minutes = opts.minutes;
  if (minutes === undefined) {
    // Banned again within 7 days: 4 times longer each time, up to the maximum.
    const prior = (await db.query(`SELECT count(*)::int AS n FROM ip_bans WHERE ip=$1 AND created_at > now() - interval '7 days'`, [ip])).rows[0].n;
    minutes = Math.min(settings.maxBanMin, settings.banMin * 4 ** prior);
  }
  const row = (await db.query(
    `INSERT INTO ip_bans (ip, source, reason, hits, until, created_by) VALUES ($1,$2,$3,$4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(mins => $5::int) END, $6)
     RETURNING id, ip, source, until`, [ip, source, opts.reason?.slice(0, 300) ?? null, opts.hits ?? 0, minutes, opts.by ?? null])).rows[0];
  banned.set(ip, { id: row.id, until: row.until, source });
  await audit(db, { actorId: opts.by ?? null, action: 'security.ip_banned', details: { ip, source, minutes, reason: opts.reason ?? null } });
  return row;
}

export async function liftBan(db: Queryable, id: number, by: number | null) {
  const row = (await db.query(`UPDATE ip_bans SET lifted_at=now(), lifted_by=$2 WHERE id=$1 AND lifted_at IS NULL RETURNING ip, source`, [id, by])).rows[0];
  if (row) {
    banned.delete(row.ip);
    // Its failures are forgotten too, or the next one would ban it again at once.
    await db.query(`DELETE FROM ip_failures WHERE ip=$1`, [row.ip]);
    // …and so is the sign-in cap of that address (services/auth.ts), or it would still be refused for a while.
    await db.query(`DELETE FROM auth_throttle WHERE kind='login_fail_ip' AND key=$1`, [row.ip]);
    await audit(db, { actorId: by, action: 'security.ip_unbanned', details: { ip: row.ip, source: row.source } });
  }
  return row ?? null;
}

/**
 * Records failed sign-ins of an address and bans it once it passes the source's limit within its window.
 * Returns the ban when one was made.
 */
export async function recordFailure(db: Queryable, source: Exclude<BanSource, 'manual'>, rawIp: string | null | undefined, count = 1, detail?: string) {
  const ip = normalizeIp(rawIp);
  if (!ip) return null;
  await fresh(db);
  if (!settings.enabled) return null;
  await db.query(`INSERT INTO ip_failures (ip, source, count, detail) VALUES ($1,$2,$3,$4)`, [ip, source, Math.max(1, Math.min(10_000, count)), detail?.slice(0, 200) ?? null]);
  const r = settings[source];
  const n = (await db.query(`SELECT COALESCE(sum(count),0)::int AS n FROM ip_failures WHERE ip=$1 AND source=$2 AND at > now() - make_interval(mins => $3::int)`, [ip, source, r.windowMin])).rows[0].n;
  if (!r.on || n < r.failures) return null;
  if (await protectedAddress(db, ip)) return null;
  // Sign-ins on the sites: every visitor of a site just moved here comes from the old server until its DNS is changed.
  // The panel and the file accounts are not reached through it: they stay guarded.
  if (source === 'wordpress' && (await db.query(`SELECT 1 FROM environments WHERE moved->'from' ? $1 LIMIT 1`, [ip])).rows.length) return null;
  // A team member signed in from this address in the last 24 hours (the office, a shared connection): no automatic
  // ban, so the team cannot be locked out by someone else's mistakes. A customer's sign-in does not count: on a
  // public panel anyone can have an account.
  const signedIn = (await db.query(
    `SELECT 1 FROM audit_events a JOIN users u ON u.id=a.actor_id
      WHERE a.ip=$1 AND a.action='auth.login' AND a.at > now() - interval '24 hours' AND (u.role IN ('superadmin','technician') OR u.staff_role IS NOT NULL) LIMIT 1`, [ip])).rows.length;
  if (signedIn) return null;
  return banIp(db, ip, source, { reason: `${n} failures in ${r.windowMin} min`, hits: n });
}

/** Failed web logins read by each server's agent (WordPress), turned into failures. */
export async function ingestServerFailures(ctx: Ctx, now: Date) {
  const servers = (await ctx.db.query(`SELECT id, name, is_local FROM servers WHERE status <> 'disabled' ORDER BY id`)).rows;
  let n = 0;
  for (const s of servers) {
    if (!s.is_local && !ctx.hub.online(s.id)) continue;
    const key = `cursor:web-auth:${s.id}`;
    const cur = (await ctx.db.query(`SELECT last_run FROM scheduler_runs WHERE job=$1`, [key])).rows[0];
    // After a long stop, what happened meanwhile is not taken for failures of this minute.
    const oldest = now.getTime() - settings.wordpress.windowMin * 60_000;
    const since = new Date(cur ? Math.max(oldest, new Date(cur.last_run).getTime()) : now.getTime() - 5 * 60_000);
    const list = await agentOfServer(ctx, s).webAuthFailures(since).catch(() => null);
    if (!list) continue;
    for (const f of list) { await recordFailure(ctx.db, 'wordpress', f.ip, f.count, f.host); n++; }
    await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=$2`, [key, now.toISOString()]);
  }
  return n;
}

/** The active bans as the servers apply them: address and seconds left (0 = until lifted). */
export async function bansForServers(db: Queryable) {
  const rows = (await db.query(
    `SELECT ip, CASE WHEN until IS NULL THEN 0 ELSE GREATEST(1, ceil(extract(epoch FROM until - now())))::int END AS seconds
       FROM ip_bans WHERE lifted_at IS NULL AND (until IS NULL OR until > now()) ORDER BY id LIMIT 5000`)).rows;
  const allowed = (await getBanSettings(db)).allowlist;
  const a = listOf(allowed);
  return rows.filter((r: any) => !inList(a, r.ip)).map((r: any) => ({ ip: r.ip as string, seconds: Number(r.seconds) }));
}

/** Pushes the active bans to every reachable server (each replaces its own set). */
export async function syncBansToServers(ctx: Ctx) {
  const list = await bansForServers(ctx.db);
  const servers = (await ctx.db.query(`SELECT id, name, is_local FROM servers WHERE status <> 'disabled' ORDER BY id`)).rows;
  const result: Record<string, string> = {};
  for (const s of servers) {
    if (!s.is_local && !ctx.hub.online(s.id)) { result[s.name] = 'offline'; continue; }
    try { const r = await agentOfServer(ctx, s).applyBans(list); result[s.name] = r.applied ? `${r.count}` : r.reason ?? 'not applied'; }
    catch (e) { result[s.name] = (e as Error).message.slice(0, 200); }
  }
  await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('ip-bans-sync',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [JSON.stringify({ at: new Date().toISOString(), servers: result })]);
  return result;
}

/** Failures older than a day and bans ended more than 30 days ago are forgotten. */
export async function purgeIpBans(db: Queryable, now: Date) {
  await db.query(`DELETE FROM ip_failures WHERE at < $1::timestamptz - interval '1 day'`, [now.toISOString()]);
  await db.query(`DELETE FROM ip_bans WHERE (lifted_at IS NOT NULL AND lifted_at < $1::timestamptz - interval '30 days') OR (until IS NOT NULL AND until < $1::timestamptz - interval '30 days')`, [now.toISOString()]);
}
