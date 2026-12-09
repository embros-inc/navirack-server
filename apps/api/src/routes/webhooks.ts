/** Outgoing webhooks: platform-wide (staff) or per client (owner). Secret shown once, stored encrypted. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError } from '../lib/core.js';
import { assertPublicHttps } from '../services/webhooks.js';
import { requireFeature } from './api.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerWebhooks(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  // Staff manage platform-wide webhooks; a client owner manages their client's webhooks.
  const scope = async (a: Actor) => {
    if (isStaff(a)) return null;
    if (a.clientRole !== 'owner' || !a.clientId) throw forbidden();
    await requireFeature(db, a.clientId, 'webhooks');
    return a.clientId;
  };
  const owned = async (a: Actor, wid: number) => {
    const client = await scope(a);
    const w = (await db.query(`SELECT * FROM webhooks WHERE id=$1 AND client_id IS NOT DISTINCT FROM $2::int`, [wid, client])).rows[0];
    if (!w) throw new HttpError(404, 'Webhook introuvable');
    return w;
  };
  app.get('/api/webhooks', async (req) => {
    const client = await scope(me(req));
    return (await db.query(`SELECT w.id, w.url, w.events, w.active, w.created_at, w.last_status, w.last_delivery_at,
                                   (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id=w.id AND d.status='failed') AS failed,
                                   (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id=w.id AND d.status='queued') AS queued
                              FROM webhooks w WHERE w.client_id IS NOT DISTINCT FROM $1::int ORDER BY w.id`, [client])).rows;
  });
  app.post('/api/webhooks', async (req) => {
    const a = me(req);
    const client = await scope(a);
    const b = z.object({ url: z.string().url().max(500), events: z.array(z.string().regex(/^(\*|[a-z_]+(\.[a-z_]+)*)$/)).min(1).max(30).default(['*']) }).parse(req.body);
    if (client) { try { await assertPublicHttps(b.url); } catch (e) { throw new HttpError(422, t('Address refused: {value}', { value: (e as Error).message })); } }
    if ((await db.query(`SELECT count(*)::int AS n FROM webhooks WHERE client_id IS NOT DISTINCT FROM $1::int`, [client])).rows[0].n >= 10) throw new HttpError(422, t('Limit of 10 webhooks reached'));
    const secret = 'whsec_' + randomBytes(24).toString('base64url');
    const row = (await db.query(`INSERT INTO webhooks (client_id, url, secret_enc, events, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, url, events, active, created_at`,
      [client, b.url, encryptSecret(ctx.cfg.appKey, secret), b.events, a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: client, action: 'webhook.created', details: { url: b.url, events: b.events } });
    return { ...row, secret };
  });
  app.post('/api/webhooks/:id/test', async (req) => {
    const a = me(req);
    const w = await owned(a, id.parse((req.params as any).id));
    await db.query(`INSERT INTO webhook_deliveries (webhook_id, event, payload) VALUES ($1,'webhook.test',$2)`,
      [w.id, JSON.stringify({ event: 'webhook.test', at: new Date().toISOString(), client_id: w.client_id, details: { message: t('Test event') } })]);
    return { ok: true };
  });
  app.patch('/api/webhooks/:id', async (req) => {
    const a = me(req);
    const w = await owned(a, id.parse((req.params as any).id));
    const b = z.object({ active: z.boolean() }).parse(req.body);
    await db.query(`UPDATE webhooks SET active=$2 WHERE id=$1`, [w.id, b.active]);
    return { ok: true };
  });
  app.delete('/api/webhooks/:id', async (req) => {
    const a = me(req);
    const w = await owned(a, id.parse((req.params as any).id));
    await db.query(`DELETE FROM webhooks WHERE id=$1`, [w.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: w.client_id, action: 'webhook.deleted', details: { url: w.url } });
    return { ok: true };
  });
}
