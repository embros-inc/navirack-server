/**
 * Web terminal of a site: its sessions. The agent opens the shell (services/agent-terminal.ts) unless an SSH gateway is
 * configured. Through a gateway, no password anywhere: for each session the panel generates a disposable ed25519 key pair,
 * keeps the private key in memory only (single use, 60 seconds to connect), stores the public key, and opens
 * an SSH connection to the gateway as user "t-<session>". The gateway asks the panel (pubkey webhook) whether
 * that key belongs to a pending session, then launches the environment's tool container.
 */
import { randomBytes } from 'node:crypto';
import type { Actor, Ctx } from '../app-context.js';
import { actorFromToken } from './auth.js';
import type { Queryable } from '../db/index.js';
import { t } from '../lib/i18n.js';
import { audit } from '../lib/core.js';
import { fingerprint, generateSshKeyPair, keyBody } from '../lib/sshkeys.js';

const CONNECT_WINDOW_S = 60;
export const IDLE_LIMIT_MS = 15 * 60_000;
export const MAX_DURATION_MS = 4 * 3600_000;
export const MAX_OPEN_PER_USER = 3;
/** Terminals one customer may keep open, so that a single one never takes all those of a server (AGENT_SITE_TERMINALS). */
export const maxOpenPerCustomer = () => Math.max(1, Number(process.env.TERMINAL_MAX_PER_CUSTOMER) || 6);
/** A session t that takes a place: open, or asked for and still in time to connect. */
export const OPEN_SESSION = `(t.status='open' AND t.created_at > now() - interval '4 hours' OR t.status='pending' AND t.created_at > now() - interval '${CONNECT_WINDOW_S} seconds')`;

/** Who holds the panel session behind a terminal as things are now, or why it no longer holds. */
export async function terminalActor(q: Queryable, cookie: string | undefined, ip: string, userId: number | undefined): Promise<Actor | string> {
  const actor = await actorFromToken(q, cookie, ip);
  if (!actor || actor.id !== userId) return t('Not signed in');
  if (actor.impersonation?.readOnly) return t('Read-only support session: changes are not allowed');
  return actor;
}

const pendingKeys = new Map<string, { privateKey: string; expires: number }>();

export async function createTerminalSession(ctx: Ctx, envId: number, userId: number, ip: string | null, gateway: boolean) {
  const id = randomBytes(12).toString('hex');
  const { publicKey, privateKey } = gateway ? await generateSshKeyPair(`navirack-terminal-${id}`) : { publicKey: '', privateKey: '' };
  await ctx.db.query(`INSERT INTO terminal_sessions (id, environment_id, user_id, public_key, ip) VALUES ($1,$2,$3,$4,$5)`, [id, envId, userId, publicKey, ip]);
  if (gateway) pendingKeys.set(id, { privateKey, expires: Date.now() + CONNECT_WINDOW_S * 1000 });
  for (const [k, v] of pendingKeys) if (v.expires < Date.now()) pendingKeys.delete(k);
  return id;
}

/** Opens a pending session of the agent's terminal: true once, within the time to connect. */
export async function openTerminalSession(ctx: Ctx, id: string) {
  return (await ctx.db.query(
    `UPDATE terminal_sessions SET status='open', opened_at=now()
      WHERE id=$1 AND status='pending' AND created_at > now() - interval '${CONNECT_WINDOW_S} seconds' RETURNING id`, [id])).rows.length > 0;
}

/** Private key of a pending session, removed on read (single use). */
export function takePrivateKey(id: string) {
  const k = pendingKeys.get(id);
  pendingKeys.delete(id);
  return k && k.expires > Date.now() ? k.privateKey : null;
}

/**
 * Gateway check (ContainerSSH pubkey webhook, or the demo gateway): is this the key of a pending session?
 * `commit` marks the session open (call it once the gateway has verified the signature).
 */
export async function verifyTerminalKey(ctx: Ctx, username: string, presented: string, commit: boolean) {
  const m = /^t-([0-9a-f]{24})$/.exec(username);
  if (!m) return null;
  const s = (await ctx.db.query(
    `SELECT t.*, e.slug AS env_slug FROM terminal_sessions t JOIN environments e ON e.id=t.environment_id
      WHERE t.id=$1 AND t.status='pending' AND t.created_at > now() - interval '${CONNECT_WINDOW_S} seconds'`, [m[1]])).rows[0];
  if (!s?.public_key || keyBody(s.public_key) !== keyBody(presented)) return null;
  if (commit) await ctx.db.query(`UPDATE terminal_sessions SET status='open', opened_at=now() WHERE id=$1 AND status='pending'`, [s.id]);
  return s;
}

export async function closeTerminalSession(ctx: Ctx, id: string, reason: string, bytesIn: number, bytesOut: number) {
  const s = (await ctx.db.query(
    `UPDATE terminal_sessions SET status=CASE WHEN status='pending' THEN 'expired' ELSE 'closed' END, closed_at=now(), close_reason=$2, bytes_in=$3, bytes_out=$4
      WHERE id=$1 AND status IN ('pending','open') RETURNING *`, [id, reason, bytesIn, bytesOut])).rows[0];
  if (!s) return;
  const env = (await ctx.db.query(`SELECT e.id, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [s.environment_id])).rows[0];
  const seconds = s.opened_at ? Math.round((Date.now() - new Date(s.opened_at).getTime()) / 1000) : 0;
  await audit(ctx.db, { actorId: s.user_id, clientId: env?.client_id, environmentId: s.environment_id, ip: s.ip, action: 'terminal.closed',
    details: { session: id, seconds, bytes_in: bytesIn, bytes_out: bytesOut, reason } });
}

/** Host key check of the gateway: configured fingerprint, or recorded on first use then enforced. */
export async function checkGatewayHostKey(ctx: Ctx, key: Buffer): Promise<boolean> {
  const fp = fingerprint(key);
  const expected = ctx.terminalTarget?.fingerprint ?? ctx.cfg.terminalHostFingerprint;
  if (expected) return expected === fp;
  const row = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='terminal_host_key'`)).rows[0];
  if (!row) { await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('terminal_host_key',$1) ON CONFLICT DO NOTHING`, [fp]); return true; }
  return row.value === fp;
}
