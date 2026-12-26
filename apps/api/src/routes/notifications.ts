/** In-app notifications of the current user, and what they choose to receive. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import { auditChanges } from '../lib/audit-diff.js';
import { audit, HttpError } from '../lib/core.js';
import { FAMILIES, wantedBy } from '../services/mail.js';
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

  // ---------------------------------------------------------------- own preferences: e-mail and bell, per family
  type Pref = { email: boolean; in_app: boolean };
  const teamMember = (a: Actor) => isStaff(a) || !!a.spaces;
  const prefsOf = async (a: Actor): Promise<Record<string, Pref>> => {
    const rows = (await db.query(`SELECT family, email, in_app FROM notification_prefs WHERE user_id=$1`, [a.id])).rows;
    return Object.fromEntries(Object.keys(FAMILIES).map((f) => [f, wantedBy(f, teamMember(a), rows.find((r: any) => r.family === f))]));
  };

  app.get('/api/me/notification-prefs', async (req) => {
    const a = me(req);
    const prefs = await prefsOf(a);
    // An administrator about to turn security e-mails off is told whether anyone else still receives them.
    const others = !isStaff(a) ? null : Number((await db.query(
      `SELECT count(*)::int AS n FROM users u LEFT JOIN notification_prefs p ON p.user_id=u.id AND p.family='security'
        WHERE u.id <> $1 AND COALESCE(u.staff_role, u.role)='superadmin' AND NOT u.disabled AND NOT u.is_service AND COALESCE(p.email, TRUE)`, [a.id])).rows[0].n);
    return {
      families: Object.entries(FAMILIES).map(([family, f]) => ({ family, label: f.label, locked: f.locked && !teamMember(a), ...prefs[family] })),
      other_security_recipients: others,
    };
  });

  app.put('/api/me/notification-prefs', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, t('Not possible while signed in “as” someone else'));
    // Without a family: every one this person may change.
    const b = z.object({ family: z.string().optional(), email: z.boolean().optional(), in_app: z.boolean().optional() }).parse(req.body);
    if (b.family && !FAMILIES[b.family]) throw new HttpError(422, t('Unknown notification family'));
    const free = Object.keys(FAMILIES).filter((f) => teamMember(a) || !FAMILIES[f].locked);
    if (b.family && !free.includes(b.family)) throw new HttpError(422, t('These notifications cannot be turned off (security, account)'));
    const before = await prefsOf(a);
    const after = structuredClone(before);
    for (const f of b.family ? [b.family] : free) after[f] = { email: b.email ?? before[f].email, in_app: b.in_app ?? before[f].in_app };
    const diff = auditChanges(before, after);
    if (!diff.changes.length) return { ok: true };
    await db.tx(async (q) => {
      for (const f of free) if (after[f].email !== before[f].email || after[f].in_app !== before[f].in_app) {
        await q.query(`INSERT INTO notification_prefs (user_id, family, email, in_app) VALUES ($1,$2,$3,$4)
                       ON CONFLICT (user_id, family) DO UPDATE SET email=EXCLUDED.email, in_app=EXCLUDED.in_app`, [a.id, f, after[f].email, after[f].in_app]);
      }
      await audit(q, { actorId: a.id, clientId: a.clientId, ip: a.ip, action: 'user.notifications_updated', details: { ...diff } });
    });
    return { ok: true };
  });
}
