/**
 * Outgoing mail from sites. The SMTP gateway (mail-gateway.ts, service "mail-gateway" on the sites' network) asks the panel:
 *  - /hooks/mail/auth   → are these SMTP credentials valid?
 *  - /hooks/mail/policy → for each message: accept, capture (non-production), defer (hourly quota) or reject.
 *  - /hooks/mail/relay  → the SMTP relay for an account's server (also returned with an accepting policy; services/mail-relay.ts).
 *  - /hooks/mail/queue/:id → the content of an accepted message, when the server sends by itself (services/mail-direct.ts).
 * The panel keeps quotas per plan, blocks an account on an abnormal spike (likely compromised site),
 * logs sender / recipient count / first recipient / status — never the content (which only stays in the queue of the
 * messages the server delivers itself, until they are delivered or given up).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { promises as dnsp } from 'node:dns';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, forbidden, HttpError, randomPassword, sha256 } from '../lib/core.js';
import { hashPassword, reserveAttempt, verifyPassword } from '../services/auth.js';
import { reservedHosts } from '../lib/domain-claims.js';
import { envRecipients, queueMail } from '../services/mail.js';
import { resolveRelay } from '../services/mail-relay.js';
import { servedNames } from '../services/served-names.js';
import { clearMailQueue, directSender, directSettings, fillMessage, lastDirectCheck, NoRoom, openMessage, publishSendingDns, refusalHint, sendingAllowed, sendingDns } from '../services/mail-direct.js';
import { dnsZoneOf } from './dns.js';
import { t } from '../lib/i18n.js';
import { MessageRefused } from '../lib/mail-message.js';
import { checkDomain, type Resolver } from './domains.js';
import { serverTarget } from './certs.js';

/** SMTP sign-in guesses allowed per sending address, and per account from one address, in the window. */
export const MAIL_AUTH_LIMIT = { perIp: 30, perAccount: 10, windowSeconds: 900 };

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export const gateway = () => ({ host: process.env.MAIL_GATEWAY_HOST ?? 'navirack-smtp-relay', port: Number(process.env.MAIL_GATEWAY_PORT ?? 587) });
/** Variables injected into the site; managed by the platform (see SYSTEM_VARS). */
export const MAIL_VARS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_SECURE', 'MAIL_FROM'];

/** Creates the SMTP account of an environment if missing and injects its variables. Returns the password when created. */
export async function ensureMailAccount(q: Queryable, env: { id: number; name: string; slug: string; domains: string[] }): Promise<string | null> {
  if ((await q.query(`SELECT 1 FROM mail_accounts WHERE environment_id=$1`, [env.id])).rows.length) return null;
  const password = randomPassword(24);
  const username = `smtp-${env.id}-${randomPassword(6).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
  const mode = env.name === 'production' ? 'deliver' : 'capture';
  await q.query(`INSERT INTO mail_accounts (environment_id, username, password_hash, mode) VALUES ($1,$2,$3,$4)`, [env.id, username, await hashPassword(password), mode]);
  await setMailVars(q, env, username, password);
  return password;
}

async function setMailVars(q: Queryable, env: { id: number; domains: string[] }, username: string, password: string) {
  const g = gateway();
  const domain = env.domains.find((d) => !d.endsWith('.localhost')) ?? env.domains[0];
  await q.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify({
    SMTP_HOST: g.host, SMTP_PORT: String(g.port), SMTP_USER: username, SMTP_PASSWORD: password, SMTP_SECURE: 'none', MAIL_FROM: `no-reply@${domain}`,
  })]);
}

type TxtResolver = { resolveTxt(h: string): Promise<string[][]> };
/** Inserts our include into an existing SPF record, before its final "all" (a domain must have one SPF record only). */
export function mergeSpf(existing: string | undefined, include: string): string {
  if (!existing) return `v=spf1 ${include} ~all`;
  if (existing.includes(include)) return existing;
  const parts = existing.trim().split(/\s+/);
  const allIdx = parts.findIndex((p) => /^[-~+?]?all$/i.test(p));
  if (allIdx === -1) return `${parts.join(' ')} ${include} ~all`;
  parts.splice(allIdx, 0, include);
  return parts.join(' ');
}

export async function checkMailDns(domain: string, resolver: TxtResolver = dnsp) {
  const txt = async (h: string) => { try { return (await resolver.resolveTxt(h)).map((r) => r.join('')); } catch { return []; } };
  const spfInclude = process.env.MAIL_SPF_INCLUDE; // e.g. include:spf.provider.example
  const selector = process.env.MAIL_DKIM_SELECTOR;
  const spfs = (await txt(domain)).filter((r) => r.toLowerCase().startsWith('v=spf1'));
  const spf = spfs[0];
  const dkim = selector ? (await txt(`${selector}._domainkey.${domain}`)).find((r) => /p=/.test(r)) : undefined;
  const dmarc = (await txt(`_dmarc.${domain}`)).find((r) => r.toLowerCase().startsWith('v=dmarc1'));
  const include = spfInclude ?? "include:<fournisseur d'envoi>";
  return {
    domain,
    spf: spfs.length > 1
      ? { ok: false, found: spfs.join(' | '), expected: t('a single SPF record: merge them into {value}', { value: mergeSpf(spfs[0], include) }), duplicate: true }
      : { ok: !!spf && (!spfInclude || spf.includes(spfInclude)), found: spf ?? null, expected: spf ? t('replace the existing SPF record with: {value}', { value: mergeSpf(spf, include) }) : mergeSpf(undefined, include) },
    dkim: { ok: !!dkim, found: dkim ? t('present') : null, expected: selector ? t('{selector}._domainkey: public key provided by the sending provider', { selector }) : t('DKIM selector not configured (MAIL_DKIM_SELECTOR)') },
    dmarc: { ok: !!dmarc, found: dmarc ?? null, expected: `_dmarc : v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}` },
  };
}

export function registerMail(app: FastifyInstance, ctx: Ctx, opts: { txtResolver?: TxtResolver; resolver?: Resolver } = {}) {

  /**
   * The relay sends as the operator: a site may only send as a domain its owner has proven. With MAIL_SPF_INCLUDE the
   * domain's SPF record must carry the operator's include (only the domain's owner can publish it); otherwise the domain
   * must point to this platform. Cached 10 minutes when proven, 1 minute when not.
   */
  const proven = new Map<string, { ok: boolean; at: number }>();
  async function domainProven(envId: number, clientId: number, domain: string, direct: boolean) {
    const key = `${envId}|${clientId}|${domain}|${direct}`;
    const hit = proven.get(key);
    if (hit && Date.now() - hit.at < (hit.ok ? 600_000 : 60_000)) return hit.ok;
    let ok = false;
    try {
      if (direct) {
        // Sent from this server's own address: the domain points straight here, or its owner published this customer's key.
        // Behind Cloudflare's proxy the address proves nothing, so the key is needed.
        const target = (await serverTarget(ctx.db, envId, ctx.dns?.target ?? null)) ?? undefined;
        ok = (await checkDomain(domain, target, opts.resolver)).status === 'ok'
          || await sendingAllowed(ctx.db, ctx.cfg.appKey, domain, clientId);
      } else if (process.env.MAIL_SPF_INCLUDE) ok = (await checkMailDns(domain, opts.txtResolver)).spf.ok;
      else {
        const target = (await serverTarget(ctx.db, envId, ctx.dns?.target ?? null)) ?? undefined;
        ok = ['ok', 'cloudflare'].includes((await checkDomain(domain, target, opts.resolver)).status);
      }
    } catch { ok = false; }
    if (proven.size > 5000) proven.clear();
    proven.set(key, { ok, at: Date.now() });
    return ok;
  }
  const { db } = ctx;
  /** The address this server's mail leaves from. */
  const directIp = async () => { const ip = (await lastDirectCheck(db))?.ip ?? ctx.dns?.target ?? ''; return isIP(ip) === 4 ? ip : null; };

  const checkHookSecret = (req: FastifyRequest) => {
    const got = Buffer.from(String(req.headers['x-navirack-hook-secret'] ?? req.headers['x-gsm-hook-secret'] ?? (req.params as { key?: string })?.key ?? ''));
    const want = Buffer.from(ctx.cfg.hookSecret);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'hook secret invalide');
  };
  const hook = (path: string, h: (req: FastifyRequest) => Promise<unknown>) => { app.post(`/hooks${path}`, h); app.post(`/hooks/k/:key${path}`, h); };

  /**
   * A site on the domain above the panel's, or beside someone else's mailboxes, does not write in their name: an
   * invitation from the panel's address would be believed.
   */
  async function namesSomeoneElse(sender: string, senderDomain: string, ownDomain: string, clientId: number, direct: boolean) {
    const own = directSender(ctx.cfg, await directSettings(db));
    if (direct && own && sender.toLowerCase() === own.address.toLowerCase()) return true;
    const within = (d: string, h: string) => d === h || d.endsWith(`.${h}`);
    if ([...reservedHosts(ctx.cfg.publicUrl), ...(own ? [own.domain] : [])].some((h) => within(senderDomain, h) && h !== ownDomain && within(h, ownDomain))) return true;
    return direct && (await db.query(`SELECT 1 FROM mail_domains WHERE client_id<>$1 AND ($2=domain OR $2 LIKE '%.' || domain) AND (domain=$3 OR domain LIKE '%.' || $3)`, [clientId, senderDomain, ownDomain])).rows.length > 0;
  }

  const usage = async (envId: number, q: Queryable = db) => (await q.query(
    // Quotas count recipients, not messages: one mail to 500 people weighs 500.
    `SELECT COALESCE(sum(recipients) FILTER (WHERE created_at > now() - interval '1 hour'),0)::int AS hour, COALESCE(sum(recipients),0)::int AS day
       FROM mail_log WHERE environment_id=$1 AND action IN ('accept','capture') AND created_at > now() - interval '24 hours'`, [envId])).rows[0];

  async function accountRow(username: string) {
    return (await db.query(
      `SELECT m.*, e.id AS env_id, e.server_id, e.name AS env_name, e.domains, e.status AS env_status, s.client_id, s.name AS site_name, c.status AS client_status,
              p.mail_per_hour, p.mail_per_day
         FROM mail_accounts m JOIN environments e ON e.id=m.environment_id JOIN sites s ON s.id=e.site_id
         JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE m.username=$1`, [username])).rows[0];
  }

  // ---------------------------------------------------------------- gateway hooks
  // Any site on the sites' network can talk to the gateway: guesses are limited per sending address (the SMTP client,
  // as the gateway saw it) and per account from that address, reserved before the password is checked so that parallel
  // bursts cannot pass the limit. Per account AND address: another site cannot lock a site out of its own mail.
  hook('/mail/auth', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string().max(200), password: z.string().max(1000), ip: z.string().max(64).optional() }).parse(req.body);
    const ip = b.ip?.trim().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1') || 'unknown';
    let attempt: { release(): Promise<void> };
    try {
      attempt = await reserveAttempt(db, [
        { kind: 'mail_auth_ip', key: ip, max: MAIL_AUTH_LIMIT.perIp },
        { kind: 'mail_auth_account', key: sha256(`${b.username.toLowerCase()}|${ip}`), max: MAIL_AUTH_LIMIT.perAccount },
      ], MAIL_AUTH_LIMIT.windowSeconds);
    } catch (e) {
      if (e instanceof HttpError && e.status === 429) return { ok: false, throttled: true };
      throw e;
    }
    const acc = await accountRow(b.username);
    const ok = !!acc && acc.client_status === 'active' && await verifyPassword(acc.password_hash, b.password);
    if (ok) {
      await attempt.release();
      await db.query(`DELETE FROM auth_throttle WHERE kind='mail_auth_account' AND key=$1`, [sha256(`${b.username.toLowerCase()}|${ip}`)]);
    }
    return { ok };
  });

  hook('/mail/policy', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string(), sender: z.string().max(320), recipients: z.array(z.string().max(320)).min(1).max(1000), size: z.number().int().min(0).optional() }).parse(req.body);
    const acc = await accountRow(b.username);
    if (!acc) return { action: 'reject', message: 'Compte inconnu' };
    let logId = 0;
    const log = async (action: string, reason: string | null, q: Queryable = db) => {
      const row = (await q.query(`INSERT INTO mail_log (environment_id, sender, recipients, first_rcpt, size_bytes, action, reason) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [acc.env_id, b.sender.toLowerCase(), b.recipients.length, b.recipients[0].toLowerCase(), b.size ?? null, action, reason])).rows[0];
      logId = Number(row.id);
      return { action, message: reason ?? 'OK' };
    };
    if (acc.client_status !== 'active') return log('reject', 'Client suspendu');
    if (acc.status === 'blocked') return log('reject', t('Sending blocked: {blocked_reason}', { blocked_reason: acc.blocked_reason }));
    if (acc.mode === 'disabled') return log('reject', t('Sending turned off for this environment'));
    // Anti-spoofing: the sender must belong to one of the environment's domains (or a subdomain of one), never to a parent
    // domain: a site on shop.example.ci does not own example.ci.
    const senderDomain = b.sender.split('@')[1]?.toLowerCase() ?? '';
    const domains: string[] = acc.domains;
    const ownDomain = domains.filter((d) => senderDomain === d || senderDomain.endsWith(`.${d}`)).sort((x, y) => x.length - y.length)[0];
    if (!ownDomain) {
      return log('reject', t('Sender not allowed: use an address of {value}', { value: domains.filter((d) => !d.endsWith('.localhost')).join(', ') || 'votre domaine' }));
    }
    // What takes time is looked at first: the quota is read and counted in one go, or parallel messages would all pass it.
    const { relay, source } = await resolveRelay(db, ctx.cfg, acc.server_id);
    const direct = source === 'direct';
    if (await namesSomeoneElse(b.sender, senderDomain, ownDomain, acc.client_id, direct)) return log('reject', t('Sender not allowed: this address belongs to the hosting team or to another customer'));
    const notYet = async (): Promise<string | null> => {
      if (!(await domainProven(acc.env_id, acc.client_id, ownDomain, direct))) {
        return direct ? t('Domain {value} not verified for sending yet: publish its DKIM record (E-mails page of the site) or point it to this server', { value: ownDomain }) : t('Domain {value} not verified for sending yet: publish its SPF record (Mail tab) or point it to this server', { value: ownDomain });
      }
      if (direct) return (await lastDirectCheck(db))?.port25 === 'blocked' ? t('This server cannot send e-mail: its hosting provider closes port 25. Ask the administrator (Settings > E-mail)') : null;
      return relay ? null : t('No outgoing relay configured yet: ask the administrator (Settings > E-mail)');
    };
    const reason = acc.mode === 'capture' ? null : await notYet();
    const answer = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('navirack_mail_quota'), $1::int)`, [acc.env_id]);
      const u = await usage(acc.env_id, q);
      if (u.day + b.recipients.length > acc.mail_per_day) return { spent: u.day };
      if (u.hour + b.recipients.length > acc.mail_per_hour) return log('defer', t('Hourly quota reached ({mail_per_hour}/h): try again later', { mail_per_hour: acc.mail_per_hour }), q);
      if (acc.mode === 'capture') return log('capture', t('Captured (non-production environment, not delivered)'), q);
      return reason ? log('defer', reason, q) : log('accept', null, q);
    });
    if ('spent' in answer) {
      // Daily quota blown in one go is the classic sign of a compromised site sending spam: block and alert, once.
      const blocked = await db.query(`UPDATE mail_accounts SET status='blocked', blocked_reason=$2, blocked_at=now() WHERE environment_id=$1 AND status<>'blocked' RETURNING environment_id`, [acc.env_id, t('daily quota exceeded ({mail_per_day})', { mail_per_day: acc.mail_per_day })]);
      if (blocked.rows.length) {
        for (const to of await envRecipients(db, acc.client_id)) await queueMail(db, to, 'mail.blocked', { site: acc.site_name, environment: acc.env_name, limit: acc.mail_per_day });
        await audit(db, { clientId: acc.client_id, environmentId: acc.env_id, action: 'mail.blocked', details: { sentToday: answer.spent, limit: acc.mail_per_day } });
      }
      return log('reject', t('Daily quota exceeded: sending blocked, contact support'));
    }
    if (answer.action !== 'accept') return answer;
    if (!direct) return { ...answer, relay };
    // The mail leaves from this server's own address: it is signed and delivered by the panel.
    try {
      return { ...answer, queue: await openMessage(db, { environmentId: acc.env_id, logId, sender: b.sender, signAs: ownDomain, recipients: b.recipients, size: b.size }) };
    } catch (e) {
      if (!(e instanceof NoRoom)) throw e;
      const action = e.forever ? 'reject' : 'defer';
      await db.query(`UPDATE mail_log SET action=$2, reason=$3 WHERE id=$1`, [logId, action, e.message]);
      return { action, message: e.message };
    }
  });

  // The content of a message the policy accepted: taken once, signed, then delivered by the panel (mail-direct.ts).
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    const bodyLimit = (Number(process.env.MAIL_GATEWAY_MAX_MB) || 25) * 1024 * 1024 + 1024;
    // Contents being taken in are in memory: a few large ones at a time, the others are asked to come back.
    let taking = 0;
    const room = Math.max(64 * 1024 * 1024, bodyLimit);
    scope.post('/hooks/mail/queue/:id', { bodyLimit, onRequest: async (req, reply) => {
      checkHookSecret(req);
      const size = Number(req.headers['content-length']) || bodyLimit;
      if (taking + size > room) throw new HttpError(503, t('Too many e-mails are waiting to be delivered: try again later'));
      taking += size;
      reply.raw.once('close', () => { taking -= size; });
    } }, async (req) => {
      if (!Buffer.isBuffer(req.body)) throw new HttpError(422, t('Invalid data'));
      try {
        return { ok: await fillMessage(db, ctx.cfg, id.parse((req.params as { id: string }).id), req.body) };
      } catch (e) { if (e instanceof MessageRefused) return { ok: false, refused: e.message }; throw e; }
    });
  });

  // The relay the gateway hands accepted mail to (null: none configured, the gateway defers the mail).
  hook('/mail/relay', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string().optional() }).parse(req.body ?? {});
    const acc = b.username ? await accountRow(b.username) : null;
    return { relay: (await resolveRelay(db, ctx.cfg, acc?.server_id)).relay };
  });

  // ---------------------------------------------------------------- panel
  app.get('/api/environments/:id/mail', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    await ensureMailAccount(db, env);
    const acc = (await db.query(`SELECT username, mode, status, blocked_reason, blocked_at FROM mail_accounts WHERE environment_id=$1`, [env.id])).rows[0];
    const plan = (await db.query(`SELECT p.mail_per_hour, p.mail_per_day FROM plans p JOIN clients c ON c.plan_id=p.id WHERE c.id=$1`, [env.client_id])).rows[0];
    const log = (await db.query(`SELECT id, sender, recipients, first_rcpt, action, reason, created_at FROM mail_log WHERE environment_id=$1 ORDER BY id DESC LIMIT 50`, [env.id])).rows;
    // Mail sent by the server itself: what became of each message, as the recipients' servers answered.
    const outcomes = new Map((await db.query(
      `SELECT m.mail_log_id AS id, count(*) FILTER (WHERE r.status='sent')::int AS sent, count(*) FILTER (WHERE r.status IN ('queued','waiting'))::int AS queued,
              count(*) FILTER (WHERE r.status='failed')::int AS failed, max(r.error) FILTER (WHERE r.status <> 'sent') AS error
         FROM mail_queue m JOIN mail_queue_recipients r ON r.queue_id=m.id WHERE m.mail_log_id = ANY($1::bigint[]) GROUP BY m.mail_log_id`, [log.map((l: any) => l.id)])).rows
      .map((r: any) => [String(r.id), { sent: r.sent, queued: r.queued, failed: r.failed, error: r.error, hint: refusalHint(r.error) }]));
    for (const l of log) l.delivery = outcomes.get(String(l.id)) ?? null;
    const direct = (await resolveRelay(db, ctx.cfg, env.server_id)).source === 'direct';
    const sendingDomain = (env.domains as string[]).find((d) => !d.endsWith('.localhost')) ?? null;
    return {
      account: acc, gateway: gateway(), usage: await usage(env.id), limits: { hour: plan.mail_per_hour, day: plan.mail_per_day },
      log, direct, ...(direct ? { dns: null, sending: sendingDomain ? await sendingView(a, env, sendingDomain) : null }
        : { dns: sendingDomain ? await checkMailDns(sendingDomain, opts.txtResolver) : null, sending: null }),
    };
  });

  /** The records of the site's domain, and whether the panel can publish them (a DNS zone the person manages here). */
  async function sendingView(a: Actor, env: { client_id: number }, domain: string) {
    const ip = await directIp();
    const dns = ip ? await sendingDns(db, ctx.cfg.appKey, domain, ip, env.client_id, await servedNames(db, ctx.cfg.publicUrl)).catch(() => null) : null;
    return { domain, ip, dns, can_publish: !!dns && !dns.ready && !!(await dnsZoneOf(ctx, a, domain, env.client_id)) };
  }
  app.post('/api/environments/:id/mail/publish-dns', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const domain = (env.domains as string[]).find((d) => !d.endsWith('.localhost'));
    const ip = await directIp(), z = domain ? await dnsZoneOf(ctx, a, domain, env.client_id) : null;
    if (!domain || !ip || !z) throw new HttpError(409, t('This domain is not managed in the panel: publish the records at its DNS provider'));
    const served = await servedNames(db, ctx.cfg.publicUrl, z.clientId);
    const published = await publishSendingDns(z.provider, z.zone, await sendingDns(db, ctx.cfg.appKey, domain, ip, env.client_id, served), ip, served).catch((e) => { throw e instanceof HttpError ? e : new HttpError(502, (e as Error).message); });
    proven.clear();
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'mail.dns_published', details: { domain, records: published } });
    return { published };
  });

  app.put('/api/environments/:id/mail', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ mode: z.enum(['deliver', 'capture', 'disabled']) }).parse(req.body);
    await ensureMailAccount(db, env);
    await db.query(`UPDATE mail_accounts SET mode=$2 WHERE environment_id=$1`, [env.id, b.mode]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'mail.mode', details: b });
    return { ok: true };
  });

  /** Forgets the messages that still wait (a form abused by robots, a site that was hacked). */
  app.post('/api/environments/:id/mail/clear-queue', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const removed = await clearMailQueue(db, env.id);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'mail.queue_cleared', details: { removed } });
    return { removed };
  });

  /** Unblocking is reserved to staff: the cause (compromised site?) must be checked first. */
  app.post('/api/environments/:id/mail/unblock', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    if (!isStaff(a)) throw forbidden();
    await db.query(`UPDATE mail_accounts SET status='active', blocked_reason=NULL, blocked_at=NULL WHERE environment_id=$1`, [env.id]);
    await audit(db, { actorId: a.id, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'mail.unblocked' });
    return { ok: true };
  });

  app.post('/api/environments/:id/mail/reset-password', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    await ensureMailAccount(db, env);
    const acc = (await db.query(`SELECT username FROM mail_accounts WHERE environment_id=$1`, [env.id])).rows[0];
    const password = randomPassword(24);
    await db.query(`UPDATE mail_accounts SET password_hash=$2 WHERE environment_id=$1`, [env.id, await hashPassword(password)]);
    await setMailVars(db, env, acc.username, password);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'mail.password_reset' });
    return { username: acc.username, password, note: t('The site\'s SMTP variables are updated: redeploy to apply.') };
  });
}
