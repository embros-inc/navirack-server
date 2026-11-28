/**
 * Lifecycle and account management: team members (remove, reset password), own password,
 * client plan changes, and deletion of environments and sites (with a final backup first).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, forbidden, HttpError, notFound, randomPassword, sha256 } from '../lib/core.js';
import { assertStrongPassword, hashPassword, SESSION_COOKIE, verifyPassword } from '../services/auth.js';
import { queueMail } from '../services/mail.js';
import { enqueue } from '../services/operations.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const id = z.coerce.number().int().positive();
const auditFor = (a: Actor, ip: string) => ({ actorId: a.id, impersonatorId: a.impersonatorId, ip });

export function registerManage(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  const canManageClient = (a: Actor, clientId: number) => isStaff(a) || (a.clientId === clientId && a.clientRole === 'owner');

  async function memberOf(a: Actor, clientId: number, userId: number) {
    if (!isStaff(a) && a.clientId !== clientId) throw notFound();
    if (!canManageClient(a, clientId)) throw forbidden();
    const u = (await db.query(`SELECT * FROM users WHERE id=$1 AND client_id=$2`, [userId, clientId])).rows[0];
    if (!u) throw notFound('Utilisateur');
    if (u.id === a.id) throw new HttpError(422, 'Utilisez « Mon profil » pour votre propre compte');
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
      if (owners <= 1) throw new HttpError(422, 'Impossible de retirer le dernier propriétaire');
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
    return (await db.query(`SELECT sp.user_id, sp.site_id, sp.permissions FROM site_permissions sp JOIN sites s ON s.id=sp.site_id WHERE s.client_id=$1`, [cid])).rows;
  });

  // ---------------------------------------------------------------- own password
  app.post('/api/me/password', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, 'Impossible pendant une connexion « en tant que »');
    const b = z.object({ current: z.string(), next: z.string().max(200) }).parse(req.body);
    const u = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [a.id])).rows[0];
    if (!(await verifyPassword(u.password_hash, b.current))) throw new HttpError(422, 'Mot de passe actuel incorrect', { current: 'incorrect' });
    assertStrongPassword(b.next);
    if (b.next === b.current) throw new HttpError(422, 'Le nouveau mot de passe doit être différent');
    await db.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [a.id, await hashPassword(b.next)]);
    // Sign out every other session; the current one stays valid.
    const token = String((req.cookies as Record<string, string | undefined>)[SESSION_COOKIE] ?? '');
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
    if (!client) throw notFound('Client');
    if (b.plan_id) {
      const plan = (await db.query(`SELECT * FROM plans WHERE id=$1`, [b.plan_id])).rows[0];
      if (!plan) throw notFound('Forfait');
      const sites = Number((await db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [cid])).rows[0].n);
      if (sites > plan.max_sites) throw new HttpError(422, `Ce forfait autorise ${plan.max_sites} sites ; le client en a ${sites}.`);
    }
    const r = (await db.query(`UPDATE clients SET name=COALESCE($2,name), plan_id=COALESCE($3,plan_id) WHERE id=$1 RETURNING *`, [cid, b.name ?? null, b.plan_id ?? null])).rows[0];
    await audit(db, { ...auditFor(a, req.ip), clientId: cid, action: 'client.updated', details: b });
    return r;
  });

  // ---------------------------------------------------------------- deletion
  /** Final backup, engine removal, database drop, then the rows (cascade). Returns the snapshot reference. */
  async function destroyEnvironment(a: Actor, env: any, ip: string) {
    const dbRow = (await db.query(`SELECT name, username FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
    let snapshot: string | null = null;
    try { snapshot = (await ctx.agent.backup(env.slug, dbRow?.name ?? null)).snapshotRef; }
    catch (e) { throw new HttpError(409, `Sauvegarde finale impossible, suppression annulée : ${(e as Error).message}`); }
    if (env.orchestrator_ref) await ctx.orch.remove(env.orchestrator_ref);
    if (dbRow) await ctx.agent.dropDatabase(dbRow.name, dbRow.username);
    await db.query(`DELETE FROM environments WHERE id=$1`, [env.id]);
    await audit(db, { ...auditFor(a, ip), clientId: env.client_id, action: 'environment.deleted', details: { slug: env.slug, finalSnapshot: snapshot } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id, data: { deleted: true } });
    return snapshot;
  }

  const requireDeleteRight = (a: Actor, clientId: number) => {
    if (!isStaff(a) && a.clientId !== clientId) throw notFound();
    if (!canManageClient(a, clientId)) throw forbidden();
  };

  app.delete('/api/environments/:id', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    requireDeleteRight(a, env.client_id);
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== env.name) throw new HttpError(422, `Saisissez « ${env.name} » pour confirmer`);
    const count = Number((await db.query(`SELECT count(*)::int AS n FROM environments WHERE site_id=$1`, [env.site_id])).rows[0].n);
    if (count <= 1) throw new HttpError(422, 'Dernier environnement du site : supprimez le site');
    if ((await db.query(`SELECT 1 FROM operations WHERE environment_id=$1 AND status='running'`, [env.id])).rows.length) throw new HttpError(409, 'Une opération est en cours sur cet environnement');
    const snapshot = await destroyEnvironment(a, env, req.ip);
    return { ok: true, finalSnapshot: snapshot, siteId: env.site_id };
  });

  // ---------------------------------------------------------------- copy between environments
  app.post('/api/environments/:id/sync', async (req) => {
    const a = me(req);
    const target = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ from: z.number().int(), files: z.boolean(), database: z.boolean(), confirm: z.string().optional() }).parse(req.body);
    if (!b.files && !b.database) throw new HttpError(422, 'Choisissez les fichiers, la base de données, ou les deux');
    if (b.from === target.id) throw new HttpError(422, 'La source et la destination sont identiques');
    const source = await envFor(db, a, b.from, 'view');
    if (source.site_id !== target.site_id) throw new HttpError(422, 'Copie possible uniquement entre environnements du même site');
    // Overwriting production is the riskiest action of the panel: it must be confirmed by typing its name.
    if (target.name === 'production' && b.confirm !== target.name) throw new HttpError(422, `Saisissez « ${target.name} » pour confirmer`, { confirm: 'requis' });
    if (source.runtime_pack !== target.runtime_pack) throw new HttpError(422, 'Technologies différentes');
    const op = await enqueue(db, target.id, 'sync', { fromId: source.id, files: b.files, database: b.database }, a.id);
    await audit(db, { ...auditFor(a, req.ip), clientId: target.client_id, environmentId: target.id, action: 'environment.sync_requested', details: { from: source.name, files: b.files, database: b.database } });
    return { operationId: op.id };
  });

  app.delete('/api/sites/:id', async (req) => {
    const a = me(req);
    const site = (await db.query(`SELECT * FROM sites WHERE id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!site) throw notFound('Site');
    requireDeleteRight(a, site.client_id);
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== site.name) throw new HttpError(422, `Saisissez « ${site.name} » pour confirmer`);
    if ((await db.query(`SELECT 1 FROM operations o JOIN environments e ON e.id=o.environment_id WHERE e.site_id=$1 AND o.status='running'`, [site.id])).rows.length) throw new HttpError(409, 'Une opération est en cours sur ce site');
    const envs = (await db.query(`SELECT e.*, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.site_id=$1`, [site.id])).rows;
    const snapshots: string[] = [];
    for (const e of envs) { const s = await destroyEnvironment(a, e, req.ip); if (s) snapshots.push(s); }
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
    const b = z.object({ client_id: z.number().int().positive(), confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== site.name) throw new HttpError(422, `Saisissez « ${site.name} » pour confirmer`);
    if (b.client_id === site.client_id) throw new HttpError(422, 'Le site appartient déjà à ce client');
    const target = (await db.query(`SELECT c.*, p.max_sites FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [b.client_id])).rows[0];
    if (!target) throw notFound('Client');
    if (target.status !== 'active') throw new HttpError(409, 'Le client destinataire est suspendu');
    const count = (await db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [target.id])).rows[0].n;
    if (count >= target.max_sites) throw new HttpError(409, `Le forfait du client destinataire est plein (${target.max_sites} sites)`);
    if ((await db.query(`SELECT 1 FROM sites WHERE client_id=$1 AND slug=$2`, [target.id, site.slug])).rows.length) throw new HttpError(409, 'Le client destinataire a déjà un site portant ce nom');
    if ((await db.query(`SELECT 1 FROM operations o JOIN environments e ON e.id=o.environment_id WHERE e.site_id=$1 AND o.status IN ('queued','running')`, [site.id])).rows.length) throw new HttpError(409, 'Une opération est en cours sur ce site');
    // Mail domains belong to the client: a domain served by this site and used for mailboxes must be moved first.
    const mail = (await db.query(`SELECT d.domain FROM mail_domains d, environments e WHERE e.site_id=$1 AND d.client_id=$2
                                   AND (e.domains ? d.domain OR e.domains ? ('www.' || d.domain))`, [site.id, site.client_id])).rows;
    if (mail.length) throw new HttpError(409, `La messagerie de ${mail.map((m: any) => m.domain).join(', ')} appartient à l'ancien client : supprimez ou recréez ce domaine de messagerie d'abord`);
    const removed = await db.tx(async (q) => {
      const r = await q.query(`DELETE FROM site_permissions WHERE site_id=$1 RETURNING user_id`, [site.id]);
      await q.query(`UPDATE sites SET client_id=$2 WHERE id=$1`, [site.id, target.id]);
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
