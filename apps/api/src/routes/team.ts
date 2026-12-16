/**
 * The hosting team: administrators (role superadmin, every right) and technicians (no plans, platform security,
 * server terminal or team management). Only an administrator adds, changes or removes a member, from a panel
 * session of their own (not an API token, not « signed in as »). The panel always keeps one active administrator.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { createPasswordLink } from '../services/password-links.js';
import { queueMail } from '../services/mail.js';
import { createUser } from './api.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const ROLE = z.enum(['superadmin', 'technician']);
const MAX_MEMBERS = 100;

export function registerTeam(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const auditFor = (a: Actor) => ({ actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip });

  /** Team changes come from an administrator's own panel session only. */
  const requireManager = (a: Actor) => {
    requireSuperadmin(a);
    if (a.impersonatorId || a.token || a.service) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
  };

  const activeAdmins = async (exceptId?: number) =>
    Number((await db.query(`SELECT count(*)::int AS n FROM users WHERE role='superadmin' AND NOT disabled AND NOT is_service AND id <> $1`, [exceptId ?? 0])).rows[0].n);

  async function member(a: Actor, uid: number) {
    const u = (await db.query(`SELECT * FROM users WHERE id=$1 AND role IN ('superadmin','technician') AND NOT is_service`, [uid])).rows[0];
    if (!u) throw notFound(t('Team member'));
    if (u.id === a.id) throw new HttpError(422, t('Use “My profile” for your own account'));
    return u;
  }

  app.get('/api/team', async (req) => {
    const a = me(req); requireStaff(a);
    const rows = (await db.query(
      `SELECT u.id, u.name, u.email, u.role, u.disabled, u.created_at, inv.name AS invited_by,
              (u.totp_confirmed OR EXISTS (SELECT 1 FROM passkeys pk WHERE pk.user_id=u.id)) AS mfa,
              (SELECT max(s.created_at) FROM sessions s WHERE s.user_id=u.id AND s.impersonator_id IS NULL) AS last_seen_at,
              EXISTS (SELECT 1 FROM password_links pl WHERE pl.user_id=u.id AND pl.used_at IS NULL AND pl.expires_at > now()) AS invitation_pending
         FROM users u LEFT JOIN users inv ON inv.id=u.invited_by
        WHERE u.role IN ('superadmin','technician') AND NOT u.is_service
        ORDER BY u.disabled, (u.role <> 'superadmin'), lower(u.name)`)).rows;
    return { members: rows.map((r: any) => ({ ...r, me: r.id === a.id })), can_manage: a.role === 'superadmin', require2fa: ctx.cfg.requireStaff2fa };
  });

  app.post('/api/team', async (req) => {
    const a = me(req); requireManager(a);
    const b = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().toLowerCase().email().max(200), role: ROLE }).parse(req.body);
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM users WHERE role IN ('superadmin','technician') AND NOT is_service`)).rows[0].n);
    if (n >= MAX_MEMBERS) throw new HttpError(422, t('Limit of {max} team members reached', { max: MAX_MEMBERS }));
    // The new member chooses their own password from the invitation e-mail (48 h): nobody else ever holds it.
    const u = await db.tx(async (q) => {
      const row = await createUser(q, { name: b.name, email: b.email, role: b.role, clientId: null, clientRole: null }, ctx.cfg.publicUrl);
      await q.query(`UPDATE users SET invited_by=$2 WHERE id=$1`, [row.id, a.id]);
      await audit(q, { ...auditFor(a), action: 'team.member_added', details: { email: b.email, role: b.role } });
      return row;
    });
    return { id: u.id, name: u.name, email: u.email, role: u.role };
  });

  app.patch('/api/team/:id', async (req) => {
    const a = me(req); requireManager(a);
    const u = await member(a, id.parse((req.params as any).id));
    const b = z.object({ role: ROLE.optional(), disabled: z.boolean().optional(), name: z.string().trim().min(2).max(80).optional() }).parse(req.body);
    const losesAdmin = u.role === 'superadmin' && !u.disabled && ((b.role && b.role !== 'superadmin') || b.disabled === true);
    if (losesAdmin && (await activeAdmins(u.id)) < 1) throw new HttpError(422, t('The panel needs at least one active administrator'));
    const r = (await db.query(`UPDATE users SET role=COALESCE($2,role), disabled=COALESCE($3,disabled), name=COALESCE($4,name) WHERE id=$1
                               RETURNING id, name, email, role, disabled`, [u.id, b.role ?? null, b.disabled ?? null, b.name ?? null])).rows[0];
    // A disabled member or a changed role signs in again: their open sessions and API tokens stop now.
    if (b.disabled === true || (b.role && b.role !== u.role)) {
      await db.query(`DELETE FROM sessions WHERE user_id=$1 OR impersonator_id=$1`, [u.id]);
    }
    if (b.disabled === true) await db.query(`UPDATE api_tokens SET suspended_at=now(), suspended_reason='member disabled' WHERE user_id=$1 AND suspended_at IS NULL`, [u.id]);
    await audit(db, { ...auditFor(a), action: 'team.member_updated', details: { email: u.email, ...b } });
    return r;
  });

  app.post('/api/team/:id/invitation', async (req) => {
    const a = me(req); requireManager(a);
    const u = await member(a, id.parse((req.params as any).id));
    if (u.disabled) throw new HttpError(409, t('Enable this member first'));
    const link = (await createPasswordLink(db, ctx.cfg.publicUrl, u.id, 'invitation', 48)).url;
    await queueMail(db, u.email, 'account.invitation', { name: u.name, link });
    await audit(db, { ...auditFor(a), action: 'team.invitation_sent', details: { email: u.email } });
    return { ok: true };
  });

  app.delete('/api/team/:id', async (req) => {
    const a = me(req); requireManager(a);
    const u = await member(a, id.parse((req.params as any).id));
    if (u.role === 'superadmin' && !u.disabled && (await activeAdmins(u.id)) < 1) throw new HttpError(422, t('The panel needs at least one active administrator'));
    await db.query(`DELETE FROM users WHERE id=$1`, [u.id]);
    await audit(db, { ...auditFor(a), action: 'team.member_removed', details: { email: u.email, role: u.role } });
    return { ok: true };
  });
}
