/**
 * A customer's user can join the team too (users.staff_role): one account, one password, and a switch between the
 * administration and their customer area. Removing them from the team only takes the team side away.
 *
 * The hosting team: administrators (role superadmin, every right) and technicians (no plans, platform security,
 * server terminal or team management). Only an administrator adds, changes or removes a member, from a panel
 * session of their own (not an API token, not « signed in as »). The panel always keeps one active administrator.
 */
import { auditChanges } from '../lib/audit-diff.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound, sha256 } from '../lib/core.js';
import { sessionCookie } from '../services/auth.js';
import { t } from '../lib/i18n.js';
import { createPasswordLink } from '../services/password-links.js';
import { queueMail, teamRecipients } from '../services/mail.js';
import type { Queryable } from '../db/index.js';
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

  const TEAM = `(u.role IN ('superadmin','technician') OR u.staff_role IS NOT NULL) AND NOT u.is_service`;
  const activeAdmins = async (exceptId?: number) =>
    Number((await db.query(`SELECT count(*)::int AS n FROM users u WHERE COALESCE(u.staff_role, u.role)='superadmin' AND NOT u.disabled AND NOT u.is_service AND u.id <> $1`, [exceptId ?? 0])).rows[0].n);

  /** The rest of the team hears about every new administrator: a stolen session could make itself one. */
  const tellOwnerAdded = async (q: Queryable, a: Actor, name: string, email: string) => {
    const link = `${ctx.cfg.publicUrl.replace(/\/+$/, '')}/team`;
    for (const to of await teamRecipients(q)) if (to.toLowerCase() !== email.toLowerCase()) await queueMail(q, to, 'security.owner_added', { name, email, by: a.name, ip: a.ip ?? '?', link });
  };

  /** The member, with `team_role` (their role in the team) and `dual` (also a customer's user). */
  async function member(a: Actor, uid: number) {
    const u = (await db.query(`SELECT u.*, COALESCE(u.staff_role, u.role) AS team_role, (u.role = 'client') AS dual FROM users u WHERE u.id=$1 AND ${TEAM}`, [uid])).rows[0];
    if (!u) throw notFound(t('Team member'));
    if (u.id === a.id) throw new HttpError(422, t('Use “My profile” for your own account'));
    return u;
  }
  /** Ends the sessions where the member acts for the team (their customer-side sessions stay). */
  const endTeamSessions = (u: any) => u.dual
    ? db.query(`DELETE FROM sessions WHERE (user_id=$1 AND impersonator_id IS NULL AND (space IS NULL OR space='staff')) OR impersonator_id=$1`, [u.id])
    : db.query(`DELETE FROM sessions WHERE user_id=$1 OR impersonator_id=$1`, [u.id]);

  app.get('/api/team', async (req) => {
    const a = me(req); requireStaff(a);
    const rows = (await db.query(
      `SELECT u.id, u.name, u.email, COALESCE(u.staff_role, u.role) AS role, u.disabled, u.created_at, inv.name AS invited_by,
              c.name AS customer_name,
              COALESCE((SELECT np.email FROM notification_prefs np WHERE np.user_id=u.id AND np.family='security'), TRUE) AS security_email,
              (u.totp_confirmed OR EXISTS (SELECT 1 FROM passkeys pk WHERE pk.user_id=u.id)) AS mfa,
              (SELECT max(s.created_at) FROM sessions s WHERE s.user_id=u.id AND s.impersonator_id IS NULL) AS last_seen_at,
              EXISTS (SELECT 1 FROM password_links pl WHERE pl.user_id=u.id AND pl.used_at IS NULL AND pl.expires_at > now()) AS invitation_pending
         FROM users u LEFT JOIN users inv ON inv.id=u.invited_by LEFT JOIN clients c ON c.id=u.client_id
        WHERE ${TEAM}
        ORDER BY u.disabled, (COALESCE(u.staff_role, u.role) <> 'superadmin'), lower(u.name)`)).rows;
    return { members: rows.map((r: any) => ({ ...r, me: r.id === a.id })), can_manage: a.role === 'superadmin', require2fa: ctx.cfg.requireStaff2fa };
  });

  app.post('/api/team', async (req) => {
    const a = me(req); requireManager(a);
    const b = z.object({ name: z.string().trim().min(2).max(80), email: z.string().trim().toLowerCase().email().max(200), role: ROLE }).parse(req.body);
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM users u WHERE ${TEAM}`)).rows[0].n);
    if (n >= MAX_MEMBERS) throw new HttpError(422, t('Limit of {max} team members reached', { max: MAX_MEMBERS }));
    const existing = (await db.query(`SELECT * FROM users WHERE lower(email)=lower($1)`, [b.email])).rows[0];
    if (existing) {
      if (existing.is_service) throw new HttpError(409, t('Address already in use'));
      if (existing.role !== 'client' || existing.staff_role) throw new HttpError(409, t('This person is already in the team'));
      if (existing.disabled) throw new HttpError(409, t('This customer account is disabled'));
      // Already a customer's user: same account, same password and second factor; the team side is added.
      await db.tx(async (q) => {
        await q.query(`UPDATE users SET staff_role=$2, invited_by=$3, owner_since=CASE WHEN $2='superadmin' THEN now() END WHERE id=$1`, [existing.id, b.role, a.id]);
        if (b.role === 'superadmin') await tellOwnerAdded(q, a, existing.name, existing.email);
        await audit(q, { ...auditFor(a), action: 'team.member_added', details: { email: existing.email, role: b.role, existing_customer_account: true } });
        await queueMail(q, existing.email, 'account.team_added', { name: existing.name, by: a.name, link: `${ctx.cfg.publicUrl.replace(/\/+$/, '')}/login` });
      });
      return { id: existing.id, name: existing.name, email: existing.email, role: b.role, existing_account: true };
    }
    // The new member chooses their own password from the invitation e-mail (48 h): nobody else ever holds it.
    const u = await db.tx(async (q) => {
      const row = await createUser(q, { name: b.name, email: b.email, role: b.role, clientId: null, clientRole: null }, ctx.cfg.publicUrl);
      await q.query(`UPDATE users SET invited_by=$2, owner_since=CASE WHEN role='superadmin' THEN now() END WHERE id=$1`, [row.id, a.id]);
      if (b.role === 'superadmin') await tellOwnerAdded(q, a, b.name, b.email);
      await audit(q, { ...auditFor(a), action: 'team.member_added', details: { email: b.email, role: b.role } });
      return row;
    });
    return { id: u.id, name: u.name, email: u.email, role: u.role };
  });

  app.patch('/api/team/:id', async (req) => {
    const a = me(req); requireManager(a);
    const u = await member(a, id.parse((req.params as any).id));
    const b = z.object({ role: ROLE.optional(), disabled: z.boolean().optional(), name: z.string().trim().min(2).max(80).optional() }).parse(req.body);
    // A customer's user in the team is not disabled from here (that would cut their customer side): remove them instead.
    if (u.dual && b.disabled !== undefined) throw new HttpError(422, t('This member is also a customer: remove them from the team instead'));
    const losesAdmin = u.team_role === 'superadmin' && !u.disabled && ((b.role && b.role !== 'superadmin') || b.disabled === true);
    if (losesAdmin && (await activeAdmins(u.id)) < 1) throw new HttpError(422, t('The panel needs at least one active administrator'));
    const becomesOwner = (b.role ?? u.team_role) === 'superadmin' && !(b.disabled ?? u.disabled) && (u.team_role !== 'superadmin' || u.disabled);
    const r = u.dual
      ? (await db.query(`UPDATE users SET staff_role=COALESCE($2,staff_role), name=COALESCE($3,name), owner_since=CASE WHEN $4::boolean THEN now() ELSE owner_since END WHERE id=$1 RETURNING id, name, email, staff_role AS role, disabled`, [u.id, b.role ?? null, b.name ?? null, becomesOwner])).rows[0]
      : (await db.query(`UPDATE users SET role=COALESCE($2,role), disabled=COALESCE($3,disabled), name=COALESCE($4,name), owner_since=CASE WHEN $5::boolean THEN now() ELSE owner_since END WHERE id=$1
                               RETURNING id, name, email, role, disabled`, [u.id, b.role ?? null, b.disabled ?? null, b.name ?? null, becomesOwner])).rows[0];
    if (becomesOwner) await tellOwnerAdded(db, a, r.name, r.email);
    // A disabled member or a changed role signs in again: their open sessions and API tokens stop now.
    if (b.disabled === true || (b.role && b.role !== u.team_role)) await endTeamSessions(u);
    if (b.disabled === true) await db.query(`UPDATE api_tokens SET suspended_at=now(), suspended_reason='member disabled' WHERE user_id=$1 AND suspended_at IS NULL`, [u.id]);
    await audit(db, { ...auditFor(a), action: 'team.member_updated', details: { email: u.email, ...b, ...auditChanges({ role: u.team_role, disabled: u.disabled, name: u.name }, { role: b.role ?? u.team_role, disabled: b.disabled ?? u.disabled, name: b.name ?? u.name }) } });
    return r;
  });

  /** A member who is also a customer switches between the administration and their customer area. */
  app.put('/api/me/space', async (req) => {
    const a = me(req);
    const b = z.object({ space: z.enum(['staff', 'client']) }).parse(req.body);
    if (!a.spaces || a.token || a.impersonatorId) throw new HttpError(403, t('Only one space for this account'));
    const token = sessionCookie(req.cookies as Record<string, string | undefined>);
    if (!token) throw new HttpError(401, t('Not signed in'));
    await db.query(`UPDATE sessions SET space=$2 WHERE token_hash=$1`, [sha256(token), b.space]);
    await audit(db, { ...auditFor(a), clientId: a.spaces.clientId, action: 'auth.space_switched', details: { space: b.space } });
    return { space: b.space };
  });

  app.post('/api/team/:id/invitation', async (req) => {
    const a = me(req); requireManager(a);
    const u = await member(a, id.parse((req.params as any).id));
    if (u.disabled) throw new HttpError(409, t('Enable this member first'));
    if (u.dual) throw new HttpError(409, t('This member already has an account: they sign in as usual'));
    const link = (await createPasswordLink(db, ctx.cfg.publicUrl, u.id, 'invitation', 48)).url;
    await queueMail(db, u.email, 'account.invitation', { name: u.name, link });
    await audit(db, { ...auditFor(a), action: 'team.invitation_sent', details: { email: u.email } });
    return { ok: true };
  });

  app.delete('/api/team/:id', async (req) => {
    const a = me(req); requireManager(a);
    const u = await member(a, id.parse((req.params as any).id));
    if (u.team_role === 'superadmin' && !u.disabled && (await activeAdmins(u.id)) < 1) throw new HttpError(422, t('The panel needs at least one active administrator'));
    if (u.dual) {
      // Their customer account stays: only the team side goes.
      await endTeamSessions(u);
      await db.query(`UPDATE users SET staff_role=NULL WHERE id=$1`, [u.id]);
    } else await db.query(`DELETE FROM users WHERE id=$1`, [u.id]);
    await audit(db, { ...auditFor(a), action: 'team.member_removed', details: { email: u.email, role: u.team_role, customer_account_kept: !!u.dual } });
    return { ok: true };
  });
}
