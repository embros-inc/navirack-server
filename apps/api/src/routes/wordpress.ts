/** WordPress toolkit: inventory and available updates, updates with rollback, maintenance mode,
 *  plugin on/off, administrator password, automatic update policy, fleet overview for staff. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, forbidden, HttpError, randomPassword } from '../lib/core.js';
import { enqueue } from '../services/operations.js';
import { t } from '../lib/i18n.js';
import { appBody, queueAppInstall } from './api.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const item = z.object({ type: z.enum(['core', 'plugin', 'theme']), slug: z.string().regex(/^[a-z0-9._-]+$/i).max(200) });

export function registerWordpress(app: FastifyInstance, ctx: Ctx) {
  const { db, agent } = ctx;
  const log = (a: Actor, env: any, action: string, details: Record<string, unknown>, ip: string) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip, clientId: env.client_id, environmentId: env.id, action: `wordpress.${action}`, details });
  const envOf = (req: FastifyRequest, perm: 'view' | 'deploy' | 'settings') => envFor(db, me(req), id.parse((req.params as { id: string }).id), perm);

  app.get('/api/environments/:id/wordpress', async (req) => {
    const env = await envOf(req, 'view');
    const components = (await db.query(`SELECT type, slug, version, active, premium FROM wp_components WHERE environment_id=$1 ORDER BY type, slug`, [env.id])).rows;
    if (!components.length) return { installed: false };
    const [updates, maintenance, admins] = await Promise.all([agent.wpAvailableUpdates(env.slug), agent.wpMaintenance(env.slug), agent.wpAdmins(env.slug)]);
    const pending = (await db.query(`SELECT status FROM operations WHERE environment_id=$1 AND kind='wp-update' AND status IN ('queued','running') LIMIT 1`, [env.id])).rows[0];
    return { installed: true, components, updates, maintenance, admins: admins.map((u) => ({ login: u.login, email: u.email })), autoUpdate: env.wp_auto_update, updating: !!pending };
  });

  app.post('/api/environments/:id/wordpress/update', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'deploy');
    const b = z.object({ items: z.array(item).max(500).optional() }).parse(req.body ?? {});
    const op = await enqueue(db, env.id, 'wp-update', { items: b.items, trigger: 'manual' }, a.id);
    await log(a, env, 'update_requested', { items: b.items?.length ?? 'tout' }, req.ip);
    return { operationId: op.id };
  });

  app.post('/api/environments/:id/wordpress/maintenance', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'deploy');
    const b = z.object({ on: z.boolean() }).parse(req.body);
    const state = await agent.wpMaintenance(env.slug, b.on);
    await log(a, env, b.on ? 'maintenance_on' : 'maintenance_off', {}, req.ip);
    return { maintenance: state };
  });

  app.post('/api/environments/:id/wordpress/plugins/:slug', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'deploy');
    const slug = item.shape.slug.parse((req.params as { slug: string }).slug);
    const b = z.object({ active: z.boolean() }).parse(req.body);
    try { await agent.wpSetPluginActive(env.slug, slug, b.active); } catch (e) { throw new HttpError(404, (e as Error).message); }
    await db.query(`UPDATE wp_components SET active=$3 WHERE environment_id=$1 AND type='plugin' AND slug=$2`, [env.id, slug, b.active]);
    await log(a, env, b.active ? 'plugin_activated' : 'plugin_deactivated', { slug }, req.ip);
    return { ok: true };
  });

  /** New random password for a WordPress administrator, shown once (never stored by the panel). */
  app.post('/api/environments/:id/wordpress/admin-password', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = z.object({ login: z.string().min(1).max(60) }).parse(req.body);
    if (!(await agent.wpAdmins(env.slug)).some((u) => u.login === b.login)) throw new HttpError(404, 'Administrateur WordPress introuvable');
    const password = randomPassword(20);
    await agent.wpSetPassword(env.slug, b.login, password);
    await log(a, env, 'admin_password_reset', { login: b.login }, req.ip);
    return { login: b.login, password };
  });

  app.put('/api/environments/:id/wordpress/auto-update', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = z.object({ policy: z.enum(['none', 'minor', 'all']) }).parse(req.body);
    await db.query(`UPDATE environments SET wp_auto_update=$2 WHERE id=$1`, [env.id, b.policy]);
    await log(a, env, 'auto_update', { policy: b.policy }, req.ip);
    return { ok: true };
  });

  /** Fleet view: every WordPress environment the user can see, with its pending updates. */
  app.get('/api/wordpress', async (req) => {
    const a = me(req);
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    const envs = (await db.query(
      `SELECT DISTINCT e.id, e.slug, e.name AS environment, s.name AS site, c.name AS client, e.wp_auto_update,
              (SELECT version FROM wp_components w WHERE w.environment_id=e.id AND w.type='core') AS core
         FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
         JOIN wp_components wc ON wc.environment_id=e.id
        WHERE ($1::boolean OR s.client_id=$2) ORDER BY site, environment`, [isStaff(a), a.clientId])).rows;
    for (const e of envs) {
      e.updates = (await agent.wpAvailableUpdates(e.slug).catch(() => [])).length;
      e.findings = Number((await db.query(`SELECT count(*)::int AS n FROM findings WHERE environment_id=$1 AND status IN ('open','fixing')`, [e.id])).rows[0].n);
      delete e.slug;
    }
    return envs;
  });

  /** Environments where WordPress can be installed in one click: PHP sites in files mode, with a database and no WordPress yet. */
  app.get('/api/wordpress/candidates', async (req) => {
    const a = me(req);
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    const rows = (await db.query(
      `SELECT e.id, e.name AS environment, e.domains, e.status, s.name AS site, c.name AS client,
              EXISTS (SELECT 1 FROM operations o WHERE o.environment_id=e.id AND o.kind='app-install' AND o.status IN ('queued','running')) AS installing
         FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
        WHERE ($1::boolean OR s.client_id=$2) AND s.runtime_pack='php' AND s.mode='files' AND c.status='active'
          AND EXISTS (SELECT 1 FROM databases d WHERE d.environment_id=e.id)
          AND NOT EXISTS (SELECT 1 FROM wp_components w WHERE w.environment_id=e.id)
        ORDER BY s.name, (e.name <> 'production'), e.name`, [isStaff(a), a.clientId])).rows;
    return rows.map((r: any) => ({ ...r, domain: (r.domains as string[]).find((d) => !d.endsWith('.localhost')) ?? r.domains[0] ?? null, domains: undefined }));
  });

  /** Installs WordPress into an existing environment, after a safety backup of what is already there. */
  app.post('/api/environments/:id/wordpress/install', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = appBody.parse({ ...(req.body as object ?? {}), kind: 'wordpress' });
    if (env.runtime_pack !== 'php' || env.mode !== 'files') throw new HttpError(422, t('WordPress installs on a PHP site in files mode'));
    if (env.client_status !== 'active') throw new HttpError(409, 'Client suspendu');
    if ((await db.query(`SELECT 1 FROM wp_components WHERE environment_id=$1 LIMIT 1`, [env.id])).rows.length) throw new HttpError(409, t('WordPress is already installed on this environment'));
    if ((await db.query(`SELECT 1 FROM operations WHERE environment_id=$1 AND kind='app-install' AND status IN ('queued','running') LIMIT 1`, [env.id])).rows.length) throw new HttpError(409, t('An installation is already in progress on this environment'));
    if (!(await db.query(`SELECT 1 FROM databases WHERE environment_id=$1`, [env.id])).rows.length) throw new HttpError(422, t('no database for this environment'));
    const app = await queueAppInstall(ctx, a, env, b, { backup: true });
    await log(a, env, 'install_requested', { admin_user: b.admin_user, locale: b.locale }, req.ip);
    return app;
  });

  app.post('/api/wordpress/update-all', async (req) => {
    const a = me(req);
    if (!isStaff(a)) throw forbidden();
    const envs = (await db.query(`SELECT DISTINCT e.id, e.slug FROM environments e JOIN wp_components w ON w.environment_id=e.id WHERE e.status='running'`)).rows;
    let queued = 0;
    for (const e of envs) {
      if (!(await agent.wpAvailableUpdates(e.slug).catch(() => [])).length) continue;
      try { await enqueue(db, e.id, 'wp-update', { trigger: 'fleet' }, a.id); queued++; } catch { /* already queued */ }
    }
    await audit(db, { actorId: a.id, ip: req.ip, action: 'wordpress.fleet_update', details: { queued } });
    return { queued };
  });
}

/** Nightly automatic updates per environment policy (called by the scheduler). */
export async function autoUpdateWordpress(ctx: Ctx) {
  const envs = (await ctx.db.query(`SELECT e.id, e.wp_auto_update FROM environments e WHERE e.wp_auto_update <> 'none' AND e.status='running'
                                     AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.environment_id=e.id AND o.kind='wp-update' AND o.status IN ('queued','running'))`)).rows;
  for (const e of envs) await enqueue(ctx.db, e.id, 'wp-update', { scope: e.wp_auto_update === 'minor' ? 'minor' : 'all', trigger: 'auto' }, null);
  return envs.length;
}
