/**
 * Address of the panel, changed by its owner from the settings: the DNS record is checked here, the change itself runs on
 * the host ("navirack domain", through navirack-agent), outside this process, which it restarts. It is followed like an
 * update (/api/server/update/runs/:id). If the new address does not answer over HTTPS, the host puts the former one back.
 * Former addresses keep leading to the panel until they are removed here.
 */
import { followPanelRun } from '../services/panel-runs.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { assertDomainsFree, formerPanelHosts } from '../lib/domain-claims.js';
import { t } from '../lib/i18n.js';
import { checkDomain, DOMAIN, normalizeDomain, type Resolver } from './domains.js';
import { agentError } from './updates.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

export function registerPanelAddress(app: FastifyInstance, ctx: Ctx, opts: { resolver?: Resolver } = {}) {
  const { db } = ctx;
  const current = () => new URL(ctx.cfg.publicUrl).hostname;
  const body = (req: FastifyRequest) => z.object({ domain: z.string().max(300) }).parse(req.body);

  /** The new name, once it can be the panel's: well formed, not the current one, not a site's. */
  const candidate = async (input: string) => {
    const domain = normalizeDomain(input);
    if (!DOMAIN.test(domain)) throw new HttpError(422, t('Invalid domain: {domain}', { domain: domain || '—' }));
    if (domain === current()) throw new HttpError(409, t('This is already the address of the panel'));
    if (!formerPanelHosts().includes(domain)) await assertDomainsFree(db, ctx.cfg.publicUrl, [domain]);
    return domain;
  };

  /** Passkeys only work at the address they were made on: who has no other second factor, customers included, could not sign in any more. */
  const passkeyOnly = async () => (await db.query(
    `SELECT id, name, email FROM users u WHERE NOT disabled AND NOT totp_confirmed AND EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id=u.id) ORDER BY id`,
  )).rows as { id: number; name: string; email: string }[];

  app.get('/api/server/address', async (req) => {
    requireStaff(me(req));
    return { url: ctx.cfg.publicUrl.replace(/\/+$/, ''), host: current(), former: formerPanelHosts(), server_ip: ctx.dns.target };
  });

  app.post('/api/server/address/check', async (req) => {
    requireSuperadmin(me(req));
    const domain = await candidate(body(req).domain);
    return { ...(await checkDomain(domain, ctx.dns.target ?? undefined, opts.resolver)), target: ctx.dns.target };
  });

  app.post('/api/server/address', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const domain = await candidate(body(req).domain);
    const locked = await passkeyOnly();
    if (locked.some((u) => u.id === a.id)) throw new HttpError(422, t('Your passkey only works at the current address. Turn on the authenticator app in your profile first, or you could not sign in at the new address.'));
    if (locked.length) throw new HttpError(422, t('These accounts only have a passkey, which works at the current address only: {list}. They must turn on the authenticator app first.', { list: locked.map((u) => u.email).join(', ') }));
    const dns = await checkDomain(domain, ctx.dns.target ?? undefined, opts.resolver);
    if (dns.status === 'unresolved') throw new HttpError(422, t('{domain} does not exist yet: create the DNS record first.', { domain }));
    if (dns.status === 'mismatch' && ctx.dns.target) throw new HttpError(422, t('{domain} points to {found}, not to this server ({target}).', { domain, found: dns.found.join(', '), target: ctx.dns.target }));
    const run = await ctx.agent.panelUpdateStart('domain', a.email, domain).catch((e) => { throw agentError(e); });
    followPanelRun(ctx, run);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'panel.address_change_started', details: { run: run.id, from: current(), to: domain } });
    return run;
  });

  app.delete('/api/server/address/former/:host', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const host = normalizeDomain((req.params as { host: string }).host);
    if (!formerPanelHosts().includes(host)) throw new HttpError(404, t('Not a former address of the panel'));
    // Secondary servers call the panel at the address it had when they joined.
    if ((await db.query(`SELECT 1 FROM servers WHERE NOT is_local LIMIT 1`)).rows.length) throw new HttpError(409, t('Your other servers may still reach the panel through this address: it stays as long as they are connected.'));
    const run = await ctx.agent.panelUpdateStart('domain-forget', a.email, host).catch((e) => { throw agentError(e); });
    followPanelRun(ctx, run);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'panel.address_removed', details: { run: run.id, host } });
    return run;
  });
}
