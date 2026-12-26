/**
 * Monitoring of an environment: availability check interval, failures before an alert, and the notification
 * channels that receive its alerts (services/notifications.ts). Reading: 'view'; changing: 'settings'.
 * Secrets (webhook signing secret, Telegram bot token) are stored encrypted and never sent back.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, encryptSecret, HttpError, notFound } from '../lib/core.js';
import { getResources } from '../lib/resources.js';
import { t } from '../lib/i18n.js';
import { CHANNEL_KINDS, checkTarget, newChannelSecret, NOTIFY_EVENTS } from '../services/notifications.js';
import { throttleIp } from '../services/auth.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
/** Minutes between two checks; 0: the site is not watched. */
export const UPTIME_INTERVALS = [1, 2, 3, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 0];

const publicChannel = (c: any) => ({ id: c.id, kind: c.kind, label: c.label, target: c.kind === 'telegram' || c.kind === 'email' ? c.target : maskUrl(c.target),
  events: c.events, active: c.active, last_status: c.last_status, last_error: c.last_error, last_at: c.last_at, created_at: c.created_at });
/** Webhook addresses often carry their own secret in the path (Slack, Discord, Apps Script): only the start is shown. */
function maskUrl(u: string) { try { const x = new URL(u); const p = x.pathname; return `${x.origin}${p.length > 16 ? p.slice(0, 16) + '…' : p}`; } catch { return '…'; } }

export function registerMonitoring(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const envOf = (req: FastifyRequest, perm: 'view' | 'settings') => envFor(db, me(req), id.parse((req.params as { id: string }).id), perm);
  const log = (a: Actor, env: any, action: string, details: Record<string, unknown>) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: `monitoring.${action}`, details });

  app.get('/api/environments/:id/monitoring', async (req) => {
    const env = await envOf(req, 'view');
    const res = await getResources(db);
    const channels = (await db.query(`SELECT * FROM notification_channels WHERE environment_id=$1 ORDER BY id`, [env.id])).rows.map(publicChannel);
    return {
      uptime_interval_min: env.uptime_interval_min, default_interval_min: res.uptimeMin, intervals: UPTIME_INTERVALS,
      uptime_fail_threshold: env.uptime_fail_threshold, last_check: env.uptime_last_check,
      channels, events: NOTIFY_EVENTS, kinds: CHANNEL_KINDS,
    };
  });

  app.put('/api/environments/:id/monitoring', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = z.object({
      uptime_interval_min: z.number().int().refine((n) => UPTIME_INTERVALS.includes(n), t('unsupported interval')).nullable().optional(),
      uptime_fail_threshold: z.number().int().min(1).max(5).optional(),
    }).parse(req.body);
    const interval = b.uptime_interval_min === undefined ? env.uptime_interval_min : b.uptime_interval_min;
    const threshold = b.uptime_fail_threshold ?? env.uptime_fail_threshold;
    // A shorter interval applies at once: the next check runs within a minute.
    await db.query(`UPDATE environments SET uptime_interval_min=$2, uptime_fail_threshold=$3, uptime_last_check = CASE WHEN $2::int IS DISTINCT FROM uptime_interval_min THEN NULL ELSE uptime_last_check END WHERE id=$1`,
      [env.id, interval, threshold]);
    await log(a, env, 'updated', { uptime_interval_min: interval, uptime_fail_threshold: threshold });
    return { ok: true, uptime_interval_min: interval, uptime_fail_threshold: threshold };
  });

  const channelBody = z.object({
    kind: z.enum(CHANNEL_KINDS),
    label: z.string().trim().max(60).optional(),
    target: z.string().trim().min(1).max(1000),
    /** Telegram bot token (from @BotFather). */
    token: z.string().trim().regex(/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/, t('invalid Telegram bot token')).optional(),
    events: z.array(z.enum(NOTIFY_EVENTS)).min(1).max(NOTIFY_EVENTS.length),
  });

  app.post('/api/environments/:id/notifications', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = channelBody.parse(req.body);
    if ((await db.query(`SELECT count(*)::int AS n FROM notification_channels WHERE environment_id=$1`, [env.id])).rows[0].n >= 10) throw new HttpError(422, t('Ten channels at most per environment'));
    let target: string;
    try { target = await checkTarget(b.kind, b.target); } catch (e) { throw new HttpError(422, t('Address refused: {value}', { value: (e as Error).message })); }
    if (b.kind === 'telegram' && !b.token) throw new HttpError(422, t('invalid Telegram bot token'));
    const secret = b.kind === 'webhook' ? newChannelSecret() : b.kind === 'telegram' ? b.token! : null;
    const row = (await db.query(`INSERT INTO notification_channels (environment_id, kind, label, target, secret_enc, events, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [env.id, b.kind, b.label || null, target, secret ? encryptSecret(ctx.cfg.appKey, secret) : null, b.events, a.id])).rows[0];
    await log(a, env, 'channel_created', { kind: b.kind, events: b.events });
    return { channel: publicChannel(row), secret: b.kind === 'webhook' ? secret : null };
  });

  const owned = async (req: FastifyRequest) => {
    me(req); // signed in first: an anonymous call must not learn which channel ids exist
    const c = (await db.query(`SELECT * FROM notification_channels WHERE id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!c) throw notFound(t('Channel'));
    const env = await envFor(db, me(req), c.environment_id, 'settings');
    return { c, env };
  };

  app.patch('/api/notifications/:id', async (req) => {
    const a = me(req);
    const { c, env } = await owned(req);
    const b = z.object({ active: z.boolean().optional(), events: channelBody.shape.events.optional(), label: channelBody.shape.label }).parse(req.body);
    const row = (await db.query(`UPDATE notification_channels SET active=COALESCE($2, active), events=COALESCE($3, events), label=CASE WHEN $4::boolean THEN $5 ELSE label END WHERE id=$1 RETURNING *`,
      [c.id, b.active ?? null, b.events ?? null, b.label !== undefined, b.label || null])).rows[0];
    await log(a, env, 'channel_updated', { kind: c.kind, fields: Object.keys(b) });
    return publicChannel(row);
  });

  app.delete('/api/notifications/:id', async (req) => {
    const a = me(req);
    const { c, env } = await owned(req);
    await db.query(`DELETE FROM notification_channels WHERE id=$1`, [c.id]);
    await log(a, env, 'channel_deleted', { kind: c.kind });
    return { ok: true };
  });

  /** Sends a test message through the channel (within a few seconds, by the worker). */
  app.post('/api/notifications/:id/test', async (req) => {
    const { c, env } = await owned(req);
    // A test reaches any address or URL the customer typed: few per channel and per environment, so the platform's relay
    // and outgoing requests cannot be used to flood someone.
    await throttleIp(db, 'notification_test', `channel:${c.id}`, 3, 600);
    await throttleIp(db, 'notification_test_env', `env:${env.id}`, 10, 3600);
    await db.query(`INSERT INTO notification_deliveries (channel_id, event, payload) VALUES ($1,'notification.test',$2)`,
      [c.id, JSON.stringify({ event: 'notification.test', at: new Date().toISOString(), environment_id: env.id, details: {} })]);
    return { ok: true };
  });
}
