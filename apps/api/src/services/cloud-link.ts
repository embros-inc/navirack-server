/**
 * Link to Navirack Cloud. When NAVIRACK_CLOUD_URL and NAVIRACK_CLOUD_TOKEN are set (written by the install command
 * shown in the customer's Navirack Cloud area), the panel reports itself every minute: version, public address and
 * its servers (status, sites, local host load), with a report of the panel (services/cloud-report.ts: health,
 * backups and their checks, security, maintenance; counts only). Navirack Cloud bills the servers it receives and answers with
 * orders, which the panel applies and reports back in the next heartbeat (command_results):
 * - read_only: the account is suspended (unpaid invoice). Sites keep running; every change made through the API is
 *   refused, except signing in and out, the account's own security and taking one's data out. Kept in navirack_meta
 *   so that a restart does not lift it.
 * - upgrade: `navirack update` to the version the Cloud names, when it is the release the installation can reach.
 * - backups: the general switch of the automatic backups, on or off (until a date, or until switched on again).
 * - restart: a graceful stop (operations in progress drain); the container's restart policy starts it again.
 *
 * Nothing is sent when the variables are absent: a self-hosted panel stays fully independent.
 */
import { followPanelRun } from './panel-runs.js';
import type { Ctx } from '../app-context.js';
import { APP_VERSION, type Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';
import { saveBackupPolicy } from './backup-policy.js';
import { cloudReport, forgetCloudReport } from './cloud-report.js';

export interface CloudCommand { id: number; kind: 'upgrade' | 'restart' | 'read_only' | 'backups'; payload: Record<string, unknown>; created_at: string }
export interface CloudLinkState {
  enabled: boolean;
  url: string | null;
  lastAttemptAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  readOnly: boolean;
  commands: CloudCommand[];
  /** Outcome of each order applied, sent with the next heartbeat then forgotten. */
  results: CloudCommandResult[];
}
export interface CloudCommandResult { id: number; kind: CloudCommand['kind']; ok: boolean; message: string | null; at: string }

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export const cloudLinkState: CloudLinkState = { enabled: false, url: null, lastAttemptAt: null, lastOkAt: null, lastError: null, readOnly: false, commands: [], results: [] };

const READ_ONLY_KEY = 'cloud_read_only';

/**
 * Writes still allowed while Navirack Cloud holds the panel read-only: signing in and out, the account's own
 * security and preferences, stopping AI accesses, refusing an AI request, taking mail data out (the data is deleted
 * 90 days after the suspension) and the MCP endpoint itself (its tools re-enter the API and meet this check there).
 */
const READ_ONLY_ALLOWED = /^\/api\/(auth\/[a-z-]+(\/[a-z-]+)?|me\/(profile|email(\/confirm)?|password|2fa\/(setup|enable|disable)|passkeys(\/register\/(options|verify)|\/\d+)?|preferences|notification-prefs|ai-access\/stop-all)|ai-approvals\/\d+\/deny|oauth\/deny|mailboxes\/\d+\/exports|mcp)$/;

/** True when Navirack Cloud's read-only switch refuses this request. */
export function cloudReadOnlyRefuses(method: string, url: string): boolean {
  if (!cloudLinkState.readOnly || method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const path = url.split('?')[0];
  return path.startsWith('/api/') && !path.startsWith('/api/agent/') && !READ_ONLY_ALLOWED.test(path);
}

async function storeReadOnly(db: Queryable, on: boolean) {
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [READ_ONLY_KEY, on ? '1' : '0']);
}

/** Reads the switch kept from the last heartbeat (a restart while suspended stays read-only). */
export async function loadCloudReadOnly(db: Queryable): Promise<boolean> {
  const r = (await db.query<{ value: string }>(`SELECT value FROM navirack_meta WHERE key=$1`, [READ_ONLY_KEY])).rows[0];
  cloudLinkState.readOnly = r?.value === '1';
  return cloudLinkState.readOnly;
}

export interface CloudLinkHooks {
  /** Graceful restart of the panel (default: SIGTERM to itself, a few seconds later). */
  restart?: () => void;
}

const defaultRestart = () => { setTimeout(() => process.kill(process.pid, 'SIGTERM'), 3_000).unref?.(); };

/** Applies one order; never throws (the outcome goes back to the Cloud). */
export async function applyCommand(ctx: Ctx, c: CloudCommand, hooks: CloudLinkHooks = {}): Promise<CloudCommandResult> {
  const done = (ok: boolean, message: string | null = null): CloudCommandResult => ({ id: c.id, kind: c.kind, ok, message, at: new Date().toISOString() });
  try {
    if (c.kind === 'read_only') {
      const on = c.payload?.enabled !== false;
      cloudLinkState.readOnly = on;
      await storeReadOnly(ctx.db, on);
      await audit(ctx.db, { action: on ? 'cloud.read_only_on' : 'cloud.read_only_off', details: { command: c.id } });
      return done(true);
    }
    if (c.kind === 'upgrade') {
      const wanted = String(c.payload?.version ?? '').replace(/^v/, '');
      if (wanted && wanted === APP_VERSION) return done(true, 'already on this version');
      const check = await ctx.agent.panelUpdateCheck();
      if (check.mode !== 'source') return done(false, 'this installation runs a ready-made image: update it from the host');
      // A release installation only moves to the newest release it can reach; a branch installation follows its branch.
      if (check.channel === 'tags' && wanted && check.latest !== wanted) return done(false, `version ${wanted} is not the newest release reachable here (${check.latest || 'none'})`);
      if (check.diverged) return done(false, 'local changes on the sources: the update would lose them');
      const run = await ctx.agent.panelUpdateStart('update', 'Navirack Cloud');
      followPanelRun(ctx, run);
      await audit(ctx.db, { action: 'panel.update_started', details: { run: run.id, from: run.from, via: 'navirack-cloud', command: c.id } });
      return done(true, `update ${run.id} started`);
    }
    if (c.kind === 'backups') {
      if (typeof c.payload?.enabled !== 'boolean') return done(false, 'incomplete order');
      const { policy } = await saveBackupPolicy(ctx.db, { enabled: c.payload.enabled, resumeAt: c.payload.resume_at ?? null });
      forgetCloudReport();
      await audit(ctx.db, { action: policy.enabled ? 'backup.automatic_on' : 'backup.automatic_off', details: { resumeAt: policy.resumeAt, via: 'navirack-cloud', command: c.id } });
      return done(true);
    }
    if (c.kind === 'restart') {
      await audit(ctx.db, { action: 'panel.restart_requested', details: { via: 'navirack-cloud', command: c.id } });
      (hooks.restart ?? defaultRestart)();
      return done(true);
    }
    return done(false, 'unknown order');
  } catch (e) {
    return done(false, (e as Error).message.slice(0, 300));
  }
}

/** A remote server is online when its agent spoke in the last 3 minutes; the local server is online while the panel runs. */
const ONLINE_WINDOW_MS = 3 * 60_000;

export async function buildHeartbeat(ctx: Ctx, now = new Date()) {
  const servers = (await ctx.db.query(
    `SELECT s.id, s.name, s.is_local, s.status, s.agent_version, s.agent_seen_at, s.agent_ip,
            (SELECT count(*)::int FROM environments e WHERE e.server_id=s.id) AS sites
       FROM servers s WHERE s.status <> 'disabled' ORDER BY s.id`)).rows;
  const host = (await ctx.db.query(
    `SELECT cpu_pct, mem_used_mb, mem_total_mb, disk_used_gb, disk_total_gb FROM host_samples WHERE at > now() - interval '10 minutes' ORDER BY at DESC LIMIT 1`)).rows[0];
  const pct = (a: number | null | undefined, b: number | null | undefined) => (a != null && b ? Math.min(100, Math.round((Number(a) / Number(b)) * 1000) / 10) : null);
  return {
    panel_version: APP_VERSION,
    panel_url: /^https?:\/\//.test(ctx.cfg.publicUrl) ? ctx.cfg.publicUrl.replace(/\/+$/, '') : undefined,
    status: 'running' as const,
    servers: servers.map((s: any) => {
      const seen = s.agent_seen_at ? new Date(s.agent_seen_at).getTime() : 0;
      const status = s.is_local ? 'online' : !seen ? 'provisioning' : now.getTime() - seen < ONLINE_WINDOW_MS ? 'online' : 'offline';
      return {
        id: String(s.id), name: String(s.name).slice(0, 120), ip: s.agent_ip ?? null, status,
        agent_version: s.agent_version ?? (s.is_local ? APP_VERSION : null), sites_count: Number(s.sites),
        ...(s.is_local && host ? { cpu_pct: Math.min(100, Number(host.cpu_pct)), mem_pct: pct(host.mem_used_mb, host.mem_total_mb), disk_pct: pct(host.disk_used_gb, host.disk_total_gb) } : {}),
      };
    }),
  };
}

/** One heartbeat. Exported for tests and for a manual "contact Navirack Cloud now". */
export async function sendHeartbeat(ctx: Ctx, env: NodeJS.ProcessEnv = process.env, fetchFn: FetchFn = fetch as unknown as FetchFn, hooks: CloudLinkHooks = {}) {
  const url = (env.NAVIRACK_CLOUD_URL ?? '').replace(/\/+$/, '');
  const token = env.NAVIRACK_CLOUD_TOKEN ?? '';
  if (!url || !token) return null;
  cloudLinkState.enabled = true;
  cloudLinkState.url = url;
  cloudLinkState.lastAttemptAt = new Date().toISOString();
  try {
    const sent = cloudLinkState.results;
    const body = { ...(await buildHeartbeat(ctx)), ...(await cloudReport(ctx)), command_results: sent.map(({ id, ok, message }) => ({ id, ok, message })) };
    const res = await fetchFn(`${url}/api/ingest/heartbeat`, {
      method: 'POST',
      // A product user agent: the Cloud sits behind Cloudflare, which refuses generic script agents.
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': `Navirack-Server/${APP_VERSION}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(res.status === 401 ? 'Navirack Cloud refused the key (401): generate a new install command in your Navirack Cloud area' : `Navirack Cloud answered ${res.status}`);
    cloudLinkState.lastOkAt = new Date().toISOString();
    cloudLinkState.lastError = null;
    // The results were delivered: forget them (new ones may have been added meanwhile).
    cloudLinkState.results = cloudLinkState.results.filter((r) => !sent.includes(r));
    // The state the Cloud holds wins over a missed order (an order lost in transit, a panel restored from a backup).
    if (typeof data?.read_only === 'boolean' && data.read_only !== cloudLinkState.readOnly) {
      cloudLinkState.readOnly = data.read_only;
      await storeReadOnly(ctx.db, data.read_only);
    }
    for (const c of (data?.commands ?? []) as CloudCommand[]) {
      cloudLinkState.commands = [c, ...cloudLinkState.commands].slice(0, 20);
      console.info(`Navirack Cloud command received: ${c.kind} (#${c.id})`);
      const r = await applyCommand(ctx, c, hooks);
      cloudLinkState.results = [...cloudLinkState.results, r].slice(-20);
    }
    return data;
  } catch (e) {
    cloudLinkState.lastError = (e as Error).message;
    return null;
  }
}

/** Starts the minute heartbeat; returns the stop function. Does nothing without the two variables. */
export function startCloudLink(ctx: Ctx, env: NodeJS.ProcessEnv = process.env, intervalMs = 60_000) {
  if (!env.NAVIRACK_CLOUD_URL || !env.NAVIRACK_CLOUD_TOKEN) return () => {};
  // The switch from before the restart applies at once, before the first heartbeat answers.
  void loadCloudReadOnly(ctx.db).catch(() => {}).then(() => sendHeartbeat(ctx, env));
  const timer = setInterval(() => { void sendHeartbeat(ctx, env); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
