import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Queryable } from '../db/index.js';
import { t } from './i18n.js';
import { appendAiJournal, isAiAction } from './ai-journal.js';

// ---------- configuration ----------
export interface Config {
  databaseUrl: string;
  appKey: Buffer;            // 32 bytes, encrypts secrets at rest
  /** native: Docker driven by the Navirack agent (install default); kubernetes: a cluster (K8S_* settings);
   *  coolify: optional connector; fake: simulation. */
  orchestrator: 'fake' | 'coolify' | 'native' | 'kubernetes';
  coolifyUrl?: string;
  coolifyToken?: string;
  hookSecret: string;        // shared secret for SFTPGo / ContainerSSH webhooks
  publicUrl: string;
  mailFrom: string;
  smtpUrl?: string;          // e.g. smtp://user:pass@relay:587 ; absent => log transport
  /** Host of the SSH gateway of the sites (ContainerSSH), empty without one: no SSH account is offered then. */
  sshHost: string;
  sftpHost: string;          // empty: the server's public address (see sftpEndpoint in app-context.ts)
  sftpPort: number;          // port of the SFTP gateway (SFTPGo of deploy/stack.yml), 2022 by default (22 is the server's own SSH)
  sessionTtlHours: number;
  /** Proxies whose X-Forwarded-For is believed (addresses or CIDR ranges); anyone else's header is ignored. */
  trustProxy: string[];
  /** The proxies NAVIRACK_TRUST_PROXY lists itself (a Docker gateway listed there stays trusted, lib/client-ip.ts). */
  trustProxyExplicit?: string[];
  /** Addresses never trusted as proxies (default: the container's Docker gateways, read at start). */
  dockerGateways?: string[];
  requireStaff2fa: boolean;  // staff must enroll a second factor before using the panel
  /** AUTH_EMAIL_CODE=on|off: passwordless sign-in with a one-time code sent by e-mail (default on). */
  authEmailCode: boolean;
  /** AUTH_PASSWORD=on|off: sign-in with a password (default on); off refuses password login. */
  authPassword: boolean;
  /** cloud: Navirack operates the hosting itself (compliance always on); self-hosted: the server owner decides. */
  edition: 'self-hosted' | 'cloud';
  /** NAVIRACK_WAF=on once "navirack waf-setup" has installed the shared firewall middleware in the proxy. */
  wafAvailable: boolean;
  anthropicApiKey?: string;  // optional: enables the "Explain this error" assistant
  aiModel: string;
  /** AI_ACCESS=on|off: the MCP server for AI agents (default on). off answers 503 at once, without a restart of the sites. */
  aiAccess: boolean;
  /** OAuth 2.1 for AI assistants (routes/oauth.ts): on by default in the cloud edition, AI_OAUTH=on|off. */
  aiOAuth: boolean;
  /** Per API token: requests per minute (TOKEN_READS_PER_MINUTE) and changes per hour (TOKEN_WRITES_PER_HOUR). */
  tokenReadsPerMinute: number;
  tokenWritesPerHour: number;
  /** Refusals (403/404) per API token within 5 minutes before the token is suspended (TOKEN_FAILURES_MAX). */
  tokenFailuresMax: number;
  /** SSH gateway used by the web terminal (ContainerSSH). Absent: terminal unavailable (demo gateway in development). */
  terminalSshHost?: string;
  terminalSshPort: number;
  /** Expected host key fingerprint of the gateway (SHA256:…); absent: recorded on first connection, then enforced. */
  terminalHostFingerprint?: string;
}

/** Reads an on/off setting; anything other than off/false/0/no keeps it on. */
function onOff(v: string | undefined, dflt: boolean): boolean {
  if (v == null || v.trim() === '') return dflt;
  return !['off', 'false', '0', 'no'].includes(v.trim().toLowerCase());
}

export function loadConfig(env = process.env): Config {
  if (env.NODE_ENV === 'production') {
    const missing = ['APP_KEY', 'HOOK_SECRET', 'DATABASE_URL', 'PUBLIC_URL'].filter((k) => !env[k]);
    if (missing.length) throw new Error(`Missing required settings in production: ${missing.join(', ')}`);
    if (env.APP_KEY!.length < 32) throw new Error('APP_KEY must be at least 32 characters');
    if (env.ORCHESTRATOR === 'coolify' && (!env.COOLIFY_URL || !env.COOLIFY_TOKEN)) throw new Error('COOLIFY_URL and COOLIFY_TOKEN are required when ORCHESTRATOR=coolify');
  }
  if (env.ORCHESTRATOR && !['fake', 'coolify', 'native', 'kubernetes'].includes(env.ORCHESTRATOR)) throw new Error(`ORCHESTRATOR must be native, kubernetes, coolify or fake (got ${env.ORCHESTRATOR})`);
  if (env.NODE_ENV === 'production' && env.ORCHESTRATOR === 'kubernetes' && !env.K8S_REGISTRY) throw new Error('K8S_REGISTRY is required when ORCHESTRATOR=kubernetes');
  const key = env.APP_KEY ?? 'dev-only-insecure-key-change-me!!';
  return {
    databaseUrl: env.DATABASE_URL ?? 'pglite:./.data/navirack',
    appKey: createHash('sha256').update(key).digest(),
    orchestrator: (env.ORCHESTRATOR as Config['orchestrator']) ?? 'fake',
    coolifyUrl: env.COOLIFY_URL,
    coolifyToken: env.COOLIFY_TOKEN,
    hookSecret: env.HOOK_SECRET ?? 'dev-hook-secret',
    publicUrl: env.PUBLIC_URL ?? 'http://localhost:5173',
    mailFrom: env.MAIL_FROM || '',
    smtpUrl: env.SMTP_URL || undefined,
    sshHost: env.SSH_HOST?.trim() || (env.NODE_ENV === 'production' ? '' : 'ssh.localhost'),
    sftpHost: env.SFTP_HOST?.trim() ?? '',
    sftpPort: Number(env.SFTP_PORT || env.NAVIRACK_SFTP_PORT) || 2022,
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    edition: env.NAVIRACK_EDITION === 'cloud' ? 'cloud' : 'self-hosted',
    wafAvailable: env.NAVIRACK_WAF === 'on',
    trustProxy: parseTrustProxy(env.NAVIRACK_TRUST_PROXY),
    trustProxyExplicit: (env.NAVIRACK_TRUST_PROXY ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    requireStaff2fa: (env.REQUIRE_STAFF_2FA ?? (env.NODE_ENV === 'production' ? 'true' : 'false')) === 'true',
    authEmailCode: onOff(env.AUTH_EMAIL_CODE, true),
    authPassword: onOff(env.AUTH_PASSWORD, true),
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    aiModel: env.AI_MODEL ?? 'claude-sonnet-5-5',
    aiAccess: onOff(env.AI_ACCESS, true),
    aiOAuth: onOff(env.AI_OAUTH, env.NAVIRACK_EDITION === 'cloud'),
    tokenReadsPerMinute: Number(env.TOKEN_READS_PER_MINUTE ?? 120),
    tokenWritesPerHour: Number(env.TOKEN_WRITES_PER_HOUR ?? 60),
    tokenFailuresMax: Number(env.TOKEN_FAILURES_MAX ?? 20),
    terminalSshHost: env.TERMINAL_SSH_HOST,
    terminalSshPort: Number(env.TERMINAL_SSH_PORT ?? 2222),
    terminalHostFingerprint: env.TERMINAL_HOST_FINGERPRINT,
  };
}

/**
 * By default only a proxy on the same machine or a private network (the Navirack or Coolify proxy, through Docker)
 * may say who the client is. A panel published straight on a public port (installed without a domain) then sees
 * the real address, and nobody can pick theirs with an X-Forwarded-For header to dodge the per-address limits.
 * NAVIRACK_TRUST_PROXY lists other proxies (comma separated), e.g. an outside load balancer.
 */
export const DEFAULT_TRUSTED_PROXIES = ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'];
export function parseTrustProxy(v: string | undefined): string[] {
  const extra = (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return [...DEFAULT_TRUSTED_PROXIES, ...extra];
}

// ---------- secrets ----------
export function encryptSecret(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

export function decryptSecret(key: Buffer, blob: string): string {
  const [v, iv, tag, enc] = blob.split(':');
  if (v !== 'v1') throw new Error('unknown secret format');
  // A full 16-byte tag only: a truncated tag would make a forged secret far easier to guess.
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), { authTagLength: 16 });
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function randomPassword(len = 20): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(len);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function slugify(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'site';
}

/** Mask anything that looks like a secret before it reaches a log or an AI model. */
export function maskSecrets(line: string, secrets: string[] = []): string {
  let out = line;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('••••');
  return out
    .replace(/(password|passwd|secret|token|api[_-]?key)(["'\s:=]+)([^\s"',\]}]+)/gi, '$1$2••••')
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/g, '$1$2:••••@');
}

// ---------- live events (server-sent events fan-out) ----------
export interface LiveEvent {
  type: string;              // e.g. environment.updated, deployment.log
  clientId: number | null;   // null => staff only
  environmentId?: number;
  deploymentId?: number;
  data?: unknown;
}

export class EventBus extends EventEmitter {
  publish(e: LiveEvent) { this.emit('event', e); }
}

// ---------- errors ----------
export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}
export const notFound = (what = 'Ressource') => new HttpError(404, `${what} introuvable`);
export const forbidden = (message = t('Access refused')) => new HttpError(403, message);

// ---------- audit ----------
export interface AuditInput {
  actorId?: number | null;
  impersonatorId?: number | null;
  clientId?: number | null;
  environmentId?: number | null;
  action: string;
  details?: Record<string, unknown>;
  ip?: string | null;
}

/** Audit actions that are failed sign-ins to the panel. */
const FAILED_SIGN_INS = new Set(['auth.login_failed', 'auth.totp_failed', 'auth.email_code_failed', 'auth.passkey_failed']);

export async function audit(q: Queryable, a: AuditInput): Promise<void> {
  // A failed sign-in to the panel counts towards banning its address (services/ip-bans.ts).
  if (a.ip && FAILED_SIGN_INS.has(a.action)) {
    const { recordFailure } = await import('../services/ip-bans.js');
    await recordFailure(q, 'panel', a.ip, 1, a.action);
  }
  const { rows } = await q.query(
    `INSERT INTO audit_events (actor_id, impersonator_id, client_id, environment_id, action, details, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, at`,
    [a.actorId ?? null, a.impersonatorId ?? null, a.clientId ?? null, a.environmentId ?? null, a.action,
      JSON.stringify(a.details ?? {}), a.ip ?? null],
  );
  // A webhook of the team hears nothing of a private customer but the life of its account, as in the audit log.
  // Outgoing webhooks: queued in the same transaction (outbox), delivered by the worker. Client webhooks only
  // receive their own client's events; the actor's IP address is never sent.
  const payload = { id: Number(rows[0].id), event: a.action, at: rows[0].at, client_id: a.clientId ?? null, environment_id: a.environmentId ?? null, actor_id: a.actorId ?? null, details: a.details ?? {} };
  await q.query(
    `INSERT INTO webhook_deliveries (webhook_id, event, payload)
     SELECT w.id, $1, $3::jsonb FROM webhooks w
      WHERE w.active AND (w.client_id = $2::int OR (w.client_id IS NULL AND (($4::boolean AND $1 LIKE 'client.%') OR NOT EXISTS (SELECT 1 FROM clients c WHERE c.id = $2::int AND c.private))))
        AND EXISTS (SELECT 1 FROM unnest(w.events) e WHERE e = '*' OR e = $1 OR $1 LIKE e || '.%')`,
    [a.action, a.clientId ?? null, JSON.stringify(payload), !a.environmentId]);
  // Notification channels of the environment (services/notifications.ts): same outbox principle.
  if (a.environmentId) {
    await q.query(
      `INSERT INTO notification_deliveries (channel_id, event, payload)
       SELECT n.id, $1, $3::jsonb FROM notification_channels n WHERE n.active AND n.environment_id = $2::int AND $1 = ANY(n.events)`,
      [a.action, a.environmentId, JSON.stringify(payload)]);
  }
  // AI activity is also kept in the user's chained journal (lib/ai-journal.ts).
  if (a.actorId && isAiAction(a.action)) {
    await appendAiJournal(q, a.actorId, { action: a.action, environment_id: a.environmentId ?? null, details: a.details ?? {}, ip: a.ip ?? null });
  }
}
