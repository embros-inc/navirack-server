/**
 * Link to Navirack Cloud. When NAVIRACK_CLOUD_URL and NAVIRACK_CLOUD_TOKEN are set (written by the install command
 * shown in the customer's Navirack Cloud area), the panel reports itself every minute: version, public address and
 * its servers (status, sites, local host load). Navirack Cloud bills the servers it receives and answers with
 * orders (read-only switch, update, restart), which are recorded here and shown to the administrator.
 *
 * Nothing is sent when the variables are absent: a self-hosted panel stays fully independent.
 */
import type { Ctx } from '../app-context.js';
import { APP_VERSION } from '../db/index.js';

export interface CloudCommand { id: number; kind: 'upgrade' | 'restart' | 'read_only'; payload: Record<string, unknown>; created_at: string }
export interface CloudLinkState {
  enabled: boolean;
  url: string | null;
  lastAttemptAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  readOnly: boolean;
  commands: CloudCommand[];
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export const cloudLinkState: CloudLinkState = { enabled: false, url: null, lastAttemptAt: null, lastOkAt: null, lastError: null, readOnly: false, commands: [] };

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
export async function sendHeartbeat(ctx: Ctx, env: NodeJS.ProcessEnv = process.env, fetchFn: FetchFn = fetch as unknown as FetchFn) {
  const url = (env.NAVIRACK_CLOUD_URL ?? '').replace(/\/+$/, '');
  const token = env.NAVIRACK_CLOUD_TOKEN ?? '';
  if (!url || !token) return null;
  cloudLinkState.enabled = true;
  cloudLinkState.url = url;
  cloudLinkState.lastAttemptAt = new Date().toISOString();
  try {
    const body = await buildHeartbeat(ctx);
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
    cloudLinkState.readOnly = !!data?.read_only;
    for (const c of (data?.commands ?? []) as CloudCommand[]) {
      cloudLinkState.commands = [c, ...cloudLinkState.commands].slice(0, 20);
      console.info(`Navirack Cloud command received: ${c.kind} (#${c.id})`);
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
  void sendHeartbeat(ctx, env);
  const timer = setInterval(() => { void sendHeartbeat(ctx, env); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
