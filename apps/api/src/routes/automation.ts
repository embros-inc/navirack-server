import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { LOGIN_LIMIT, reserveAttempt, verifyPassword } from '../services/auth.js';
import { createDeployment } from '../services/operations.js';
import { cloudLinkState } from '../services/cloud-link.js';
import { newTotpSecret, newWebhookSecret, otpauthUrl, parsePush, syncCatalog, verifyTotp } from '../services/automation.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerAutomation(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  // ------------------------------------------------------------------ 2FA
  app.post('/api/me/2fa/setup', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, t('Not possible during an impersonation'));
    const u = (await db.query(`SELECT totp_confirmed FROM users WHERE id=$1`, [a.id])).rows[0];
    if (u.totp_confirmed) throw new HttpError(409, t('Two-factor authentication already on'));
    const secret = newTotpSecret();
    await db.query(`UPDATE users SET totp_secret=$2 WHERE id=$1`, [a.id, secret]);
    const url = otpauthUrl(a.email, secret);
    return { secret, otpauthUrl: url, qr: await (await import('qrcode')).default.toDataURL(url, { margin: 1, width: 200 }) };
  });

  app.post('/api/me/2fa/enable', async (req) => {
    const a = me(req);
    const { code } = z.object({ code: z.string() }).parse(req.body);
    const u = (await db.query(`SELECT totp_secret, totp_confirmed FROM users WHERE id=$1`, [a.id])).rows[0];
    if (!u.totp_secret) throw new HttpError(409, t('Start by generating a secret'));
    const step = verifyTotp(u.totp_secret, code);
    if (step == null) throw new HttpError(422, t('Invalid code: check your phone\'s time'));
    await db.query(`UPDATE users SET totp_confirmed=TRUE, totp_last_step=$2 WHERE id=$1`, [a.id, step]);
    await audit(db, { actorId: a.id, clientId: a.clientId, action: 'auth.totp_enabled', ip: a.ip });
    return { ok: true };
  });

  app.post('/api/me/2fa/disable', async (req) => {
    const a = me(req);
    const { password } = z.object({ password: z.string() }).parse(req.body);
    // Staff keep a second factor: TOTP can only be turned off when a passkey remains.
    if (ctx.cfg.requireStaff2fa && a.role !== 'client' && !(await db.query(`SELECT 1 FROM passkeys WHERE user_id=$1 LIMIT 1`, [a.id])).rows.length) throw new HttpError(403, t('Required for staff'));
    const u = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [a.id])).rows[0];
    const attempt = await reserveAttempt(db, [{ kind: 'reauth_user', key: String(a.id), max: LOGIN_LIMIT.perAccount }], LOGIN_LIMIT.windowSeconds);
    if (!(await verifyPassword(u.password_hash, password))) throw new HttpError(401, t('Incorrect password'));
    await attempt.release();
    await db.query(`UPDATE users SET totp_secret=NULL, totp_confirmed=FALSE, totp_last_step=NULL WHERE id=$1`, [a.id]);
    await audit(db, { actorId: a.id, clientId: a.clientId, action: 'auth.totp_disabled', ip: a.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ Git webhook settings (per environment)
  app.get('/api/environments/:id/webhook', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'deploy');
    let secret = env.webhook_secret;
    if (!secret) {
      secret = newWebhookSecret();
      await db.query(`UPDATE environments SET webhook_secret=$2 WHERE id=$1`, [env.id, secret]);
    }
    return { url: `${ctx.cfg.publicUrl.replace(/\/$/, '')}/hooks/git/${env.slug}`, secret, branch: env.git_branch ?? 'main', contentType: 'application/json', events: ['push'] };
  });

  app.post('/api/environments/:id/webhook/rotate', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'deploy');
    const secret = newWebhookSecret();
    await db.query(`UPDATE environments SET webhook_secret=$2 WHERE id=$1`, [env.id, secret]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'webhook.rotated' });
    return { secret };
  });

  // ------------------------------------------------------------------ Git push receiver (raw body needed for signatures)
  app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.post('/hooks/git/:slug', async (req, reply) => {
      const slug = z.string().max(80).parse((req.params as any).slug);
      const env = (await db.query(
        `SELECT e.*, s.client_id, c.status AS client_status FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE e.slug=$1`, [slug])).rows[0];
      // Same answer for unknown environment and bad signature: never confirm what exists.
      if (!env?.webhook_secret) return reply.code(401).send({ error: 'signature invalide' });
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
      const push = parsePush(req.headers as Record<string, unknown>, raw, env.webhook_secret);
      if (!push) return reply.code(401).send({ error: 'signature invalide' });
      if (push.ping) return { ok: true, ignored: t('non-triggering event') };
      if (env.client_status !== 'active') return reply.code(409).send({ error: 'client suspendu' });
      if (cloudLinkState.readOnly) return reply.code(423).send({ error: t('Account suspended by Navirack Cloud: the panel is read-only') });
      if (push.branch !== (env.git_branch ?? 'main')) return { ok: true, ignored: `branche ${push.branch} non suivie` };
      const dep = await createDeployment(ctx, env.id, { trigger: 'push', authorId: null, gitRef: push.sha ?? push.branch, commitSha: push.sha, commitMessage: push.message });
      await audit(db, { clientId: env.client_id, environmentId: env.id, action: 'deployment.push', details: { provider: push.provider, sha: push.sha, author: push.author }, ip: req.ip });
      return { ok: true, deployment: dep.number };
    });
  });

  // ------------------------------------------------------------------ Catalog administration
  app.post('/api/catalog/sync', async (req) => {
    const a = me(req); requireStaff(a);
    const report = await syncCatalog(ctx);
    await audit(db, { actorId: a.id, action: 'catalog.synced', details: { report } });
    return report;
  });

  app.post('/api/catalog/:pack/:branch/publish', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { pack, branch } = z.object({ pack: z.string(), branch: z.string() }).parse(req.params);
    const r = await db.query(`UPDATE runtime_branches SET published=TRUE WHERE pack=$1 AND branch=$2 RETURNING *`, [pack, branch]);
    if (!r.rows.length) throw notFound('Branche');
    const b = ctx.packs.get(pack)?.branches.find((x) => x.branch === branch);
    if (b) b.candidate = false;
    await audit(db, { actorId: a.id, action: 'catalog.published', details: { pack, branch } });
    return { ok: true };
  });
}
