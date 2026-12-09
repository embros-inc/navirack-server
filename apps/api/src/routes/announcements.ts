/** Service announcements written by staff (planned maintenance, incidents), shown as a banner and optionally e-mailed. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { queueMail } from '../services/mail.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const fmt = (d: Date) => d.toLocaleString('fr-FR', { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';

export function registerAnnouncements(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  // Current and upcoming (within 7 days) announcements, for everyone signed in.
  app.get('/api/announcements/active', async (req) => {
    me(req);
    return (await db.query(`SELECT id, level, title, body, starts_at, ends_at FROM announcements
                             WHERE (ends_at IS NULL OR ends_at > now()) AND starts_at < now() + interval '7 days'
                             ORDER BY CASE level WHEN 'incident' THEN 0 WHEN 'maintenance' THEN 1 ELSE 2 END, starts_at LIMIT 5`)).rows;
  });
  app.get('/api/announcements', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT a.*, u.name AS author, (a.ends_at IS NOT NULL AND a.ends_at <= now()) AS ended
                              FROM announcements a LEFT JOIN users u ON u.id=a.created_by ORDER BY a.created_at DESC LIMIT 100`)).rows;
  });
  app.post('/api/announcements', async (req) => {
    const a = me(req); requireStaff(a);
    const b = z.object({
      level: z.enum(['info', 'maintenance', 'incident']), title: z.string().trim().min(3).max(140), body: z.string().trim().max(2000).default(''),
      starts_at: z.coerce.date().optional(), ends_at: z.coerce.date().nullable().optional(), notify: z.boolean().default(false),
    }).refine((x) => !x.ends_at || x.ends_at > (x.starts_at ?? new Date()), { message: t('The end must be after the start'), path: ['ends_at'] }).parse(req.body);
    const row = (await db.query(`INSERT INTO announcements (level, title, body, starts_at, ends_at, created_by) VALUES ($1,$2,$3,COALESCE($4, now()),$5,$6) RETURNING *`,
      [b.level, b.title, b.body, b.starts_at ?? null, b.ends_at ?? null, a.id])).rows[0];
    let notified = 0;
    if (b.notify) {
      const when = row.ends_at ? t('From {value} to {value2}.', { value: fmt(new Date(row.starts_at)), value2: fmt(new Date(row.ends_at)) }) : t('From {value}.', { value: fmt(new Date(row.starts_at)) });
      const users = (await db.query(`SELECT email FROM users WHERE NOT disabled AND client_id IS NOT NULL AND client_role='owner'`)).rows;
      for (const u of users) await queueMail(db, u.email, 'site.announcement', { level: b.level, title: b.title, body: b.body, when });
      notified = users.length;
    }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'announcement.created', details: { title: b.title, level: b.level, notified } });
    return { ...row, notified };
  });
  // Ending keeps the history; deleting removes a mistaken announcement.
  app.post('/api/announcements/:id/end', async (req) => {
    const a = me(req); requireStaff(a);
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const r = (await db.query(`UPDATE announcements SET ends_at=now() WHERE id=$1 AND (ends_at IS NULL OR ends_at > now()) RETURNING title`, [id])).rows[0];
    if (!r) throw new HttpError(404, t('Announcement not found or already ended'));
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'announcement.ended', details: { title: r.title } });
    return { ok: true };
  });
  app.delete('/api/announcements/:id', async (req) => {
    const a = me(req); requireStaff(a);
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const r = (await db.query(`DELETE FROM announcements WHERE id=$1 RETURNING title`, [id])).rows[0];
    if (!r) throw new HttpError(404, 'Annonce introuvable');
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'announcement.deleted', details: { title: r.title } });
    return { ok: true };
  });
}
