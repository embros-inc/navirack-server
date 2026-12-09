/** In-app notifications and e-mail preferences of the current user. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { FAMILIES } from '../services/mail.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

export function registerNotifications(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/notifications', async (req) => {
    const a = me(req);
    const items = (await db.query(`SELECT id, family, title, body, critical, read_at, created_at FROM notifications WHERE user_id=$1 ORDER BY id DESC LIMIT 50`, [a.id])).rows;
    const unread = Number((await db.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND read_at IS NULL`, [a.id])).rows[0].n);
    return { items, unread };
  });

  app.post('/api/notifications/read', async (req) => {
    const a = me(req);
    const b = z.object({ ids: z.array(z.number().int()).max(200).optional() }).parse(req.body ?? {});
    if (b.ids?.length) await db.query(`UPDATE notifications SET read_at=now() WHERE user_id=$1 AND id = ANY($2::bigint[]) AND read_at IS NULL`, [a.id, b.ids]);
    else await db.query(`UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL`, [a.id]);
    return { ok: true };
  });

  app.get('/api/me/notification-prefs', async (req) => {
    const a = me(req);
    const prefs = Object.fromEntries((await db.query(`SELECT family, email FROM notification_prefs WHERE user_id=$1`, [a.id])).rows.map((r: any) => [r.family, r.email]));
    return Object.entries(FAMILIES).map(([family, f]) => ({ family, label: f.label, locked: f.locked, email: f.locked ? true : prefs[family] ?? true }));
  });

  app.put('/api/me/notification-prefs', async (req) => {
    const a = me(req);
    const b = z.object({ family: z.string(), email: z.boolean() }).parse(req.body);
    const f = FAMILIES[b.family];
    if (!f) throw new HttpError(422, 'Famille inconnue');
    if (f.locked && !b.email) throw new HttpError(422, t('These e-mails cannot be turned off (security, account)'));
    await db.query(`INSERT INTO notification_prefs (user_id, family, email) VALUES ($1,$2,$3) ON CONFLICT (user_id, family) DO UPDATE SET email=EXCLUDED.email`, [a.id, b.family, b.email]);
    return { ok: true };
  });
}
