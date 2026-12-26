/**
 * Network security of the platform:
 *
 * - outgoing requests (webhooks, notification channels, forges, uptime checks, OAuth clients): which private
 *   networks users' addresses may reach, hosts always refused, an optional list of the only hosts customers may target;
 * - IP bans: the active and recent bans, banning or lifting by hand, the thresholds and the allowlist, and the last
 *   synchronisation with the servers.
 *
 * The team reads; the platform owner changes. Every change is audited.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { checkTarget, EGRESS_KEY, egressPolicy, egressSchema, EgressRefused, loadEgressPolicy, setEgressPolicy } from '../lib/egress.js';
import { securityAdvice } from '../services/security-advisor.js';
import { BAN_KEY, banIp, banSettingsSchema, getBanSettings, liftBan, loadIpBans, normalizeIp, protectedAddress, syncBansToServers } from '../services/ip-bans.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

const storeMeta = (ctx: Ctx, key: string, value: unknown) => ctx.db.query(
  `INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, JSON.stringify(value)]);

const manualBan = z.object({
  ip: z.string().trim().min(2).max(64),
  // Minutes; null = until lifted by hand.
  minutes: z.number().int().min(1).max(525600).nullable().default(60),
  reason: z.string().trim().max(300).optional(),
}).strict();

const testTarget = z.object({ url: z.string().trim().min(1).max(2000), scope: z.enum(['customer', 'team']).default('customer') }).strict();

export function registerNetworkSecurity(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  // Bans are pushed to the servers in the background: a server that does not answer must not hold the request.
  const syncSoon = () => { void syncBansToServers(ctx).catch(() => undefined); };

  app.get('/api/settings/egress', async (req) => {
    requireStaff(me(req));
    return { policy: await loadEgressPolicy(db) };
  });

  app.put('/api/settings/egress', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const policy = egressSchema.parse(req.body ?? {});
    await storeMeta(ctx, EGRESS_KEY, policy);
    setEgressPolicy(policy);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'security.egress_changed', details: policy });
    return { policy };
  });

  // Says whether an address would be reached, and through which address, without sending anything to it.
  app.post('/api/settings/egress/test', async (req) => {
    requireStaff(me(req));
    const b = testTarget.parse(req.body ?? {});
    await loadEgressPolicy(db);
    try {
      const r = await checkTarget(b.url, { scope: b.scope, httpsOnly: false });
      return { allowed: true, address: r.address, policy: egressPolicy() };
    } catch (e) {
      if (e instanceof EgressRefused) return { allowed: false, reason: e.message };
      throw e;
    }
  });

  app.get('/api/security/advisor', async (req) => {
    requireStaff(me(req));
    return securityAdvice(ctx);
  });

  app.get('/api/security/ip-bans', async (req) => {
    requireStaff(me(req));
    const active = (await db.query(
      `SELECT b.id, b.ip, b.source, b.reason, b.hits, b.until, b.created_at, u.email AS created_by
         FROM ip_bans b LEFT JOIN users u ON u.id=b.created_by
        WHERE b.lifted_at IS NULL AND (b.until IS NULL OR b.until > now()) ORDER BY b.id DESC LIMIT 500`)).rows;
    const recent = (await db.query(
      `SELECT b.id, b.ip, b.source, b.reason, b.until, b.created_at, b.lifted_at, u.email AS lifted_by
         FROM ip_bans b LEFT JOIN users u ON u.id=b.lifted_by
        WHERE b.lifted_at IS NOT NULL OR (b.until IS NOT NULL AND b.until <= now()) ORDER BY b.id DESC LIMIT 50`)).rows;
    const failures = (await db.query(
      `SELECT ip, source, sum(count)::int AS count, max(at) AS last FROM ip_failures WHERE at > now() - interval '1 hour'
        GROUP BY ip, source ORDER BY count DESC LIMIT 50`)).rows;
    const syncRaw = (await db.query(`SELECT value FROM navirack_meta WHERE key='ip-bans-sync'`)).rows[0]?.value;
    let sync: unknown = null;
    try { sync = syncRaw ? JSON.parse(syncRaw) : null; } catch { /* none */ }
    return { active, recent, failures, settings: await getBanSettings(db), sync, yourIp: normalizeIp(req.ip) };
  });

  app.post('/api/security/ip-bans', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = manualBan.parse(req.body ?? {});
    const ip = normalizeIp(b.ip);
    if (!ip) throw new HttpError(400, t('invalid address'));
    if (ip === normalizeIp(req.ip)) throw new HttpError(409, t('This is your own address: banning it would lock you out'));
    const why = await protectedAddress(db, ip);
    if (why === 'cloudflare') throw new HttpError(409, t("This address is one of Cloudflare's proxies: banning it would cut every site behind Cloudflare"));
    if (why === 'server') throw new HttpError(409, t('This address is one of your servers'));
    if (why === 'allowlist') throw new HttpError(409, t('This address is in the allowlist'));
    const row = await banIp(db, ip, 'manual', { minutes: b.minutes, reason: b.reason, by: a.id });
    if (!row) throw new HttpError(409, t('This address is already banned'));
    syncSoon();
    return { ban: row };
  });

  app.delete('/api/security/ip-bans/:id', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const row = await liftBan(db, id, a.id);
    if (!row) throw new HttpError(404, t('This ban is no longer active'));
    syncSoon();
    return { ok: true };
  });

  app.put('/api/security/ip-bans/settings', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const s = banSettingsSchema.parse(req.body ?? {});
    await storeMeta(ctx, BAN_KEY, s);
    await loadIpBans(db);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'security.ip_bans_settings_changed', details: s });
    syncSoon();
    return { settings: s };
  });

  app.post('/api/security/ip-bans/sync', async (req) => {
    const a = me(req); requireSuperadmin(a);
    return { servers: await syncBansToServers(ctx) };
  });
}
