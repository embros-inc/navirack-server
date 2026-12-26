/**
 * Lifecycle and account management: team members (remove, reset password), own password,
 * client plan changes, and deletion of environments and sites (with a final backup first).
 */
import { auditChanges } from '../lib/audit-diff.js';
import { assertNoPrivateService, assertNoSharedService, unplugServices } from './service-instances.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, envFor, isStaff } from '../app-context.js';
import { audit, forbidden, HttpError, notFound, randomPassword, sha256 } from '../lib/core.js';
import { forgetDeleted } from '../services/server-move.js';
import { assertStrongPassword, hashPassword, LOGIN_LIMIT, reserveAttempt, sessionCookie, verifyPassword } from '../services/auth.js';
import { queueMail } from '../services/mail.js';
import { enqueue } from '../services/operations.js';
import { targetSpec } from '../services/backups.js';
import { moveSigningKeys } from '../services/mail-direct.js';
import { t } from '../lib/i18n.js';
import { grantNewSite } from '../lib/members.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const auditFor = (a: Actor, ip: string) => ({ actorId: a.id, impersonatorId: a.impersonatorId, ip });

export function registerManage(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  const canManageClient = (a: Actor, clientId: number) => isStaff(a) || (a.clientId === clientId && a.clientRole === 'owner');

  async function memberOf(a: Actor, clientId: number, userId: number) {
    if (!isStaff(a) && a.clientId !== clientId) throw notFound();
    if (!canManageClient(a, clientId)) throw forbidden();
    await assertNotPrivateForStaff(db, a, clientId);
    const u = (await db.query(`SELECT * FROM users WHERE id=$1 AND client_id=$2`, [userId, clientId])).rows[0];
    if (!u) throw notFound('Utilisateur');
    if (u.id === a.id) throw new HttpError(422, t('Use “My profile” for your own account'));
    // A member of the hosting team is managed from the Team page only: neither the customer nor another team member
    // can reset their password or delete their account from here.
    if (u.staff_role) throw new HttpError(403, t('This user is a member of the team: manage them from the Team page'));
    return u;
  }

  // ---------------------------------------------------------------- team members
  app.delete('/api/clients/:id/users/:userId', async (req) => {
    const a = me(req);
    const p = req.params as { id: string; userId: string };
    const cid = id.parse(p.id);
    const u = await memberOf(a, cid, id.parse(p.userId));
    if (u.client_role === 'owner') {
      const owners = Number((await db.query(`SELECT count(*)::int AS n FROM users WHERE client_id=$1 AND client_role='owner'`, [cid])).rows[0].n);
      if (owners <= 1) throw new HttpError(422, t('Cannot remove the last owner'));
    }
    await db.query(`DELETE FROM users WHERE id=$1`, [u.id]);
    await audit(db, { ...auditFor(a, req.ip), clientId: cid, action: 'user.removed', details: { email: u.email } });
    return { ok: true };
  });

  app.post('/api/clients/:id/users/:userId/reset-password', async (req) => {
    const a = me(req);
    const p = req.params as { id: string; userId: string };
    const cid = id.parse(p.id);
    const u = await memberOf(a, cid, id.parse(p.userId));
    const password = randomPassword(16);
    await db.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [u.id, await hashPassword(password)]);
    await db.query(`DELETE FROM sessions WHERE user_id=$1`, [u.id]);
    await queueMail(db, u.email, 'account.password_reset', { name: u.name });
    await audit(db, { ...auditFor(a, req.ip), clientId: cid, action: 'user.password_reset', details: { email: u.email } });
    return { email: u.email, initialPassword: password };
  });

  // Current permissions of each collaborator, so the permissions dialog starts from what exists.
  app.get('/api/clients/:id/permissions', async (req) => {
    const a = me(req);
    const cid = id.parse((req.params as { id: string }).id);
    if (!isStaff(a) && a.clientId !== cid) throw notFound();
    if (!canManageClient(a, cid)) throw forbidden();
    await assertNotPrivateForStaff(db, a, cid);
    return (await db.query(`SELECT sp.user_id, sp.site_id, sp.permissions FROM site_permissions sp JOIN sites s ON s.id=sp.site_id WHERE s.client_id=$1`, [cid])).rows;
  });

  // ---------------------------------------------------------------- own password
  app.post('/api/me/password', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, t('Not possible while signed in “as” someone else'));
    const b = z.object({ current: z.string(), next: z.string().max(200) }).parse(req.body);
    const u = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [a.id])).rows[0];
    // A stolen session must not become a way to guess the password: same limit as signing in, per account.
    const attempt = await reserveAttempt(db, [{ kind: 'reauth_user', key: String(a.id), max: LOGIN_LIMIT.perAccount }], LOGIN_LIMIT.windowSeconds);
    if (!(await verifyPassword(u.password_hash, b.current))) throw new HttpError(422, t('Incorrect current password'), { current: 'incorrect' });
    await attempt.release();
    assertStrongPassword(b.next);
    if (b.next === b.current) throw new HttpError(422, t('The new password must be different'));
    await db.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [a.id, await hashPassword(b.next)]);
    // Sign out every other session; the current one stays valid.
    const token = String(sessionCookie(req.cookies as Record<string, string | undefined>) ?? '');
    await db.query(`DELETE FROM sessions WHERE user_id=$1 AND impersonator_id IS NULL AND token_hash <> $2`, [a.id, sha256(token)]);
    await audit(db, { ...auditFor(a, req.ip), clientId: a.clientId, action: 'user.password_changed' });
    return { ok: true };
  });

  // ---------------------------------------------------------------- client plan / name
  app.patch('/api/clients/:id', async (req) => {
    const a = me(req);
    if (!isStaff(a)) throw forbidden();
    const cid = id.parse((req.params as { id: string }).id);
    const b = z.object({ name: z.string().min(2).max(80).optional(), plan_id: z.number().int().optional() }).parse(req.body);
    const client = (await db.query(`SELECT * FROM clients WHERE id=$1`, [cid])).rows[0];
    if (!client) throw notFound(t('Customer'));
    if (b.plan_id) {
      const plan = (await db.query(`SELECT * FROM plans WHERE id=$1`, [b.plan_id])).rows[0];
      if (!plan) throw notFound('Forfait');
      const sites = Number((await db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [cid])).rows[0].n);
      if (sites > plan.max_sites) throw new HttpError(422, t('This plan allows {max_sites} sites; the customer has {sites}.', { max_sites: plan.max_sites, sites }));
    }
    const r = (await db.query(`UPDATE clients SET name=COALESCE($2,name), plan_id=COALESCE($3,plan_id) WHERE id=$1 RETURNING *`, [cid, b.name ?? null, b.plan_id ?? null])).rows[0];
    await audit(db, { ...auditFor(a, req.ip), clientId: cid, action: 'client.updated', details: { ...b, ...auditChanges(client, r, Object.keys(b)) } });
    return r;
  });

  // ---------------------------------------------------------------- private customer
  // Turning it on: an owner, or the team (it only takes rights away from the team). Turning it off: an owner only,
  // in their own session (not « signed in as », not an API token), so the team can never lift it to look inside.
  app.put('/api/clients/:id/private', async (req) => {
    const a = me(req);
    const cid = id.parse((req.params as { id: string }).id);
    const b = z.object({ enabled: z.boolean() }).parse(req.body);
    const client = (await db.query(`SELECT * FROM clients WHERE id=$1`, [cid])).rows[0];
    if (!client || (!isStaff(a) && a.clientId !== cid)) throw notFound(t('Customer'));
    const owner = a.clientId === cid && a.clientRole === 'owner' && !a.impersonatorId && !a.token;
    if (b.enabled ? !(owner || isStaff(a)) : !owner) throw new HttpError(403, b.enabled ? t('Only an owner can change this') : t('Only an owner of the account can turn off private mode'));
    if (client.private === b.enabled) return { private: client.private, private_since: client.private_since };
    if (b.enabled && !(await db.query(`SELECT 1 FROM users WHERE client_id=$1 AND client_role='owner' LIMIT 1`, [cid])).rows.length) {
      throw new HttpError(422, t('A private customer needs an owner: add one first'));
    }
    const r = (await db.query(`UPDATE clients SET private=$2, private_since=$3 WHERE id=$1 RETURNING private, private_since`, [cid, b.enabled, b.enabled ? new Date() : null])).rows[0];
    if (b.enabled) {
      // Sessions the team opened « as » this customer's users end now.
      await db.query(`DELETE FROM sessions WHERE impersonator_id IS NOT NULL AND user_id IN (SELECT id FROM users WHERE client_id=$1)`, [cid]);
    }
    await audit(db, { ...auditFor(a, req.ip), clientId: cid, action: b.enabled ? 'client.private_enabled' : 'client.private_disabled' });
    return r;
  });

  // ---------------------------------------------------------------- deletion
  /**
   * Reserves environments for their deletion: what is queued is cancelled and nothing can start any more. An operation
   * started during the final backup (the first deployment, often) would put online a container nobody owns.
   */
  async function reserveForDeletion(envIds: number[], by: number, message: string): Promise<void> {
    try {
      await db.tx(async (q) => {
        // Between two steps nothing runs, but the applications and sites of its group wait for it.
        if ((await q.query(`SELECT 1 FROM move_items WHERE environment_id = ANY($1::int[]) AND status='switching'`, [envIds])).rows.length) throw new HttpError(409, t('This site is being put in service, or given back to its old server: wait for the end'));
        for (const envId of envIds) {
          await q.query(`UPDATE operations SET status='cancelled', finished_at=now() WHERE environment_id=$1 AND status='queued'`, [envId]);
          await q.query(`UPDATE deployments SET status='cancelled', finished_at=now() WHERE environment_id=$1 AND status='queued'`, [envId]);
          await q.query(`INSERT INTO operations (environment_id, kind, status, started_at, requested_by) VALUES ($1,'delete','running',now(),$2)`, [envId, by]);
        }
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new HttpError(409, message); // one running operation per environment
      throw e;
    }
  }
  /** The deletion stopped before its end: the environments still there can be used, or deleted, again. */
  const releaseDeletion = (envIds: number[], e: unknown) => db.query(
    `UPDATE operations SET status='failed', finished_at=now(), error=$2 WHERE environment_id = ANY($1::int[]) AND kind='delete' AND status='running'`, [envIds, String((e as Error).message).slice(0, 1000)]);

  /** Final backup, engine removal, database drop, then the rows (cascade). Returns the snapshot reference. */
  async function destroyEnvironment(a: Actor, env: any, ip: string) {
    const dbRow = (await db.query(`SELECT name, username FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
    let snapshot: string | null = null;
    try { snapshot = (await ctx.agent.backup(env.slug, dbRow?.name ?? null, await targetSpec(ctx, env.backup_target_id))).snapshotRef; }
    catch (e) {
      // A site whose first deployment never succeeded has no files on the server yet: there is nothing to save.
      const empty = /volume of \S+ not found/.test((e as Error).message)
        && !(await db.query(`SELECT 1 FROM deployments WHERE environment_id=$1 AND status='succeeded' LIMIT 1`, [env.id])).rows.length;
      if (!empty) throw new HttpError(409, t('Final backup failed, deletion cancelled: {value}', { value: (e as Error).message }));
    }
    await unplugServices(ctx, env.id, env.slug);
    if (env.orchestrator_ref) await ctx.orch.remove(env.orchestrator_ref);
    // Never deployed (a first copy stopped halfway): its volume and its services are there all the same, under a name another site may get.
    else if (ctx.orch.name === 'native') await ctx.agent.engineAction(env.slug, 'remove');
    if (dbRow) await ctx.agent.dropDatabase(dbRow.name, dbRow.username);
    await db.query(`DELETE FROM environments WHERE id=$1`, [env.id]);
    await forgetDeleted(db);
    await audit(db, { ...auditFor(a, ip), clientId: env.client_id, action: 'environment.deleted', details: { slug: env.slug, finalSnapshot: snapshot } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id, data: { deleted: true } });
    return snapshot;
  }

  const requireDeleteRight = (a: Actor, clientId: number) => {
    if (!isStaff(a) && a.clientId !== clientId) throw notFound();
    if (!canManageClient(a, clientId)) throw forbidden();
  };
  const requireSiteDeleteRight = async (a: Actor, clientId: number) => {
    requireDeleteRight(a, clientId);
    await assertNotPrivateForStaff(db, a, clientId);
  };

  app.delete('/api/environments/:id', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    requireDeleteRight(a, env.client_id);
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== env.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: env.name }));
    const count = Number((await db.query(`SELECT count(*)::int AS n FROM environments WHERE site_id=$1`, [env.site_id])).rows[0].n);
    if (count <= 1) throw new HttpError(422, t('Last environment of the site: delete the site'));
    await assertNoPrivateService(ctx, [env.id]);
    await reserveForDeletion([env.id], a.id, t('An operation is running on this environment'));
    const snapshot = await destroyEnvironment(a, env, req.ip).catch(async (e) => { await releaseDeletion([env.id], e); throw e; });
    return { ok: true, finalSnapshot: snapshot, siteId: env.site_id };
  });

  // ---------------------------------------------------------------- copy between environments
  app.post('/api/environments/:id/sync', async (req) => {
    const a = me(req);
    const target = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ from: z.number().int(), files: z.boolean(), database: z.boolean(), confirm: z.string().optional() }).parse(req.body);
    if (!b.files && !b.database) throw new HttpError(422, t('Choose the files, the database, or both'));
    if (b.from === target.id) throw new HttpError(422, t('The source and the destination are the same'));
    const source = await envFor(db, a, b.from, 'view');
    if (source.site_id !== target.site_id) throw new HttpError(422, t('Copy only possible between environments of the same site'));
    // Overwriting production is the riskiest action of the panel: it must be confirmed by typing its name.
    if (target.name === 'production' && b.confirm !== target.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: target.name }), { confirm: 'requis' });
    if (source.runtime_pack !== target.runtime_pack) throw new HttpError(422, t('Different technologies'));
    const op = await enqueue(db, target.id, 'sync', { fromId: source.id, files: b.files, database: b.database }, a.id);
    await audit(db, { ...auditFor(a, req.ip), clientId: target.client_id, environmentId: target.id, action: 'environment.sync_requested', details: { from: source.name, files: b.files, database: b.database } });
    return { operationId: op.id };
  });

  app.delete('/api/sites/:id', async (req) => {
    const a = me(req);
    const site = (await db.query(`SELECT * FROM sites WHERE id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!site) throw notFound('Site');
    await requireSiteDeleteRight(a, site.client_id);
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== site.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: site.name }));
    const envs = (await db.query(`SELECT e.*, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.site_id=$1`, [site.id])).rows;
    await assertNoPrivateService(ctx, envs.map((e) => e.id as number));
    const snapshots: string[] = [];
    const ids = envs.map((e) => e.id as number);
    await assertNoPrivateService(ctx, ids);
    await reserveForDeletion(ids, a.id, t('An operation is running on this site'));
    try {
      for (const e of envs) { const s = await destroyEnvironment(a, e, req.ip); if (s) snapshots.push(s); }
    } catch (e) { await releaseDeletion(ids, e); throw e; }
    await db.query(`DELETE FROM sites WHERE id=$1`, [site.id]);
    await audit(db, { ...auditFor(a, req.ip), clientId: site.client_id, action: 'site.deleted', details: { name: site.name, finalSnapshots: snapshots } });
    return { ok: true, finalSnapshots: snapshots };
  });

  // ------------------------------------------------------------------ transfer a site to another client (staff)
  app.post('/api/sites/:id/transfer', async (req) => {
    const a = me(req);
    if (!isStaff(a)) throw forbidden();
    const site = (await db.query(`SELECT s.*, c.name AS client_name FROM sites s JOIN clients c ON c.id=s.client_id WHERE s.id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!site) throw notFound('Site');
    await assertNotPrivateForStaff(db, a, site.client_id);
    const b = z.object({ client_id: z.number().int().positive(), confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== site.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: site.name }));
    if (b.client_id === site.client_id) throw new HttpError(422, t('The site already belongs to this customer'));
    const target = (await db.query(`SELECT c.*, p.max_sites FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [b.client_id])).rows[0];
    if (!target) throw notFound(t('Customer'));
    if (target.private) throw new HttpError(409, t('The receiving customer is private: it must move the site itself'));
    if (target.status !== 'active') throw new HttpError(409, t('The receiving customer is suspended'));
    const count = (await db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [target.id])).rows[0].n;
    if (count >= target.max_sites) throw new HttpError(409, t('The receiving customer\'s plan is full ({max_sites} sites)', { max_sites: target.max_sites }));
    if ((await db.query(`SELECT 1 FROM sites WHERE client_id=$1 AND slug=$2`, [target.id, site.slug])).rows.length) throw new HttpError(409, t('The receiving customer already has a site with this name'));
    if ((await db.query(`SELECT 1 FROM operations o JOIN environments e ON e.id=o.environment_id WHERE e.site_id=$1 AND o.status IN ('queued','running')`, [site.id])).rows.length) throw new HttpError(409, t('An operation is running on this site'));
    // Mail domains belong to the client: a domain served by this site and used for mailboxes must be moved first.
    const mail = (await db.query(`SELECT d.domain FROM mail_domains d, environments e WHERE e.site_id=$1 AND d.client_id=$2
                                   AND (e.domains ? d.domain OR e.domains ? ('www.' || d.domain))`, [site.id, site.client_id])).rows;
    if (mail.length) throw new HttpError(409, t('The mail of {value} belongs to the previous customer: delete or recreate this mail domain first', { value: mail.map((m: any) => m.domain).join(', ') }));
    await assertNoSharedService(ctx, site.id);
    const removed = await db.tx(async (q) => {
      await q.query(`UPDATE service_instances SET client_id=$2 WHERE environment_id IN (SELECT id FROM environments WHERE site_id=$1)`, [site.id, target.id]);
      const r = await q.query(`DELETE FROM site_permissions WHERE site_id=$1 RETURNING user_id`, [site.id]);
      await q.query(`UPDATE sites SET client_id=$2 WHERE id=$1`, [site.id, target.id]);
      await moveSigningKeys(q, site.id, site.client_id, target.id);
      // The receiving customer's collaborators with « all sites » get it, as for a site it creates.
      await grantNewSite(q, site.id, target.id);
      const details = { site: site.name, from: site.client_name, to: target.name, collaborator_access_removed: r.rows.length };
      await audit(q, { ...auditFor(a, req.ip), clientId: site.client_id, action: 'site.transferred_out', details });
      await audit(q, { ...auditFor(a, req.ip), clientId: target.id, action: 'site.transferred_in', details });
      return r.rows.length;
    });
    const owners = (await db.query(`SELECT email, client_id FROM users WHERE client_id = ANY($1) AND client_role='owner' AND NOT disabled`, [[site.client_id, target.id]])).rows;
    for (const o of owners) await queueMail(db, o.email, 'site.transferred', { site: site.name, from: site.client_name, to: target.name, incoming: o.client_id === target.id });
    return { ok: true, collaborator_access_removed: removed };
  });
}
