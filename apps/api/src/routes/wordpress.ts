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
import { getResources } from '../lib/resources.js';
import { toChange, wpConfigProblem, type WpConfigChange } from '../lib/wp-config.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const typedValue = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), value: z.string().max(2000) }),
  z.object({ kind: z.literal('bool'), value: z.boolean() }),
  z.object({ kind: z.literal('number'), value: z.number().finite() }),
  z.object({ kind: z.literal('php'), value: z.string().min(1).max(200) }),
  z.object({ kind: z.literal('null') }),
]);
const configChange = z.object({ name: z.string().min(1).max(64), type: z.enum(['constant', 'variable']).default('constant'), value: typedValue.optional(), remove: z.boolean().optional() })
  .refine((c) => c.remove || c.value, { message: 'value or remove' });
/** Agents installed before this feature answer "unknown method": tell the user what to do. */
const agentTooOld = (e: unknown) => {
  const m = (e as Error)?.message ?? '';
  if (/unknown method/i.test(m)) return new HttpError(501, t('The server agent is too old to edit wp-config.php: update Navirack first'));
  if (m.includes('wp-config.php not found')) return new HttpError(404, t('wp-config.php was not found at the root of the site'));
  if (m.startsWith('WordPress could not read wp-config.php')) return new HttpError(422, t('WordPress could not read wp-config.php after the change: nothing was changed, the previous file was put back. Check the PHP values.'));
  return e;
};
const item = z.object({ type: z.enum(['core', 'plugin', 'theme']), slug: z.string().regex(/^[a-z0-9._-]+$/i).max(200) });

export function registerWordpress(app: FastifyInstance, ctx: Ctx) {
  const { db, agent } = ctx;
  const log = (a: Actor, env: any, action: string, details: Record<string, unknown>, ip: string) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip, clientId: env.client_id, environmentId: env.id, action: `wordpress.${action}`, details });
  const envOf = (req: FastifyRequest, perm: 'view' | 'deploy' | 'settings') => envFor(db, me(req), id.parse((req.params as { id: string }).id), perm);

  // The page opens on what the panel already knows (instant); what needs WP-CLI in the site (available updates,
  // maintenance mode, administrators: several seconds) comes from /live, kept a few minutes in a cache.
  app.get('/api/environments/:id/wordpress', async (req) => {
    const env = await envOf(req, 'view');
    const components = (await db.query(`SELECT type, slug, version, active, premium FROM wp_components WHERE environment_id=$1 ORDER BY type, slug`, [env.id])).rows;
    if (!components.length) return { installed: false };
    const pending = (await db.query(`SELECT status FROM operations WHERE environment_id=$1 AND kind='wp-update' AND status IN ('queued','running') LIMIT 1`, [env.id])).rows[0];
    const res = await getResources(db);
    return { installed: true, components, autoUpdate: env.wp_auto_update, autoUpdateHour: env.wp_auto_update_hour, defaultHour: res.wpUpdateHourUtc,
      lastAutoUpdate: env.wp_auto_update_last, updating: !!pending, live: liveCache.peek(env.id) };
  });

  app.get('/api/environments/:id/wordpress/live', async (req) => {
    const env = await envOf(req, 'view');
    const fresh = (req.query as { fresh?: string })?.fresh === '1';
    return liveCache.get(env.id, fresh, async () => {
      const [updates, maintenance, admins] = await Promise.all([agent.wpAvailableUpdates(env.slug), agent.wpMaintenance(env.slug), agent.wpAdmins(env.slug)]);
      return { updates, maintenance, admins: admins.map((u) => ({ login: u.login, email: u.email })), checkedAt: new Date().toISOString() };
    });
  });

  app.post('/api/environments/:id/wordpress/update', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'deploy');
    const b = z.object({ items: z.array(item).max(500).optional() }).parse(req.body ?? {});
    const op = await enqueue(db, env.id, 'wp-update', { items: b.items, trigger: 'manual' }, a.id);
    liveCache.drop(env.id);
    await log(a, env, 'update_requested', { items: b.items?.length ?? 'tout' }, req.ip);
    return { operationId: op.id };
  });

  app.post('/api/environments/:id/wordpress/maintenance', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'deploy');
    const b = z.object({ on: z.boolean() }).parse(req.body);
    const state = await agent.wpMaintenance(env.slug, b.on);
    liveCache.drop(env.id);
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
    liveCache.drop(env.id);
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

  /** wp-config.php: its constants and variables (secrets without their value; the ones Navirack manages are locked). */
  app.get('/api/environments/:id/wordpress/config', async (req) => {
    const env = await envOf(req, 'settings');
    try { return { entries: await agent.wpConfigList(env.slug) }; } catch (e) { throw agentTooOld(e); }
  });

  /** Changes several entries at once, all or nothing; WordPress must still read the file afterwards, else it is put back. */
  app.put('/api/environments/:id/wordpress/config', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = z.object({ changes: z.array(configChange).min(1).max(50) }).parse(req.body);
    const changes: WpConfigChange[] = b.changes.map((c) => c.remove ? { name: c.name, type: c.type, value: '', raw: false, remove: true } : toChange(c.name, c.type, c.value!));
    const names = new Set<string>();
    for (const c of changes) {
      const problem = wpConfigProblem(c);
      if (problem) throw new HttpError(422, problem);
      if (names.has(`${c.type}:${c.name}`)) throw new HttpError(422, t('{name} appears twice', { name: c.name }));
      names.add(`${c.type}:${c.name}`);
    }
    let entries;
    try { entries = await agent.wpConfigApply(env.slug, changes); } catch (e) { const x = agentTooOld(e); throw x instanceof HttpError ? x : new HttpError(422, (x as Error).message); }
    // Names only in the journal: a value can be a secret.
    await log(a, env, 'config_changed', { set: changes.filter((c) => !c.remove).map((c) => c.name), removed: changes.filter((c) => c.remove).map((c) => c.name) }, req.ip);
    return { entries };
  });

  /** New security keys and salts: every session ends, everyone signs in again. */
  app.post('/api/environments/:id/wordpress/config/shuffle-salts', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    try { await agent.wpConfigShuffleSalts(env.slug); } catch (e) { throw agentTooOld(e); }
    await log(a, env, 'salts_renewed', {}, req.ip);
    return { ok: true };
  });

  /** Automatic update policy and its hour (UTC; null = the server's default hour). Only the panel's database: instant. */
  app.put('/api/environments/:id/wordpress/auto-update', async (req) => {
    const a = me(req);
    const env = await envOf(req, 'settings');
    const b = z.object({ policy: z.enum(['none', 'minor', 'all']).optional(), hour: z.number().int().min(0).max(23).nullable().optional() }).parse(req.body);
    const policy = b.policy ?? env.wp_auto_update;
    const hour = b.hour === undefined ? env.wp_auto_update_hour : b.hour;
    await db.query(`UPDATE environments SET wp_auto_update=$2, wp_auto_update_hour=$3 WHERE id=$1`, [env.id, policy, hour]);
    await log(a, env, 'auto_update', { policy, hour }, req.ip);
    return { ok: true, autoUpdate: policy, autoUpdateHour: hour };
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
        WHERE (($1::boolean AND NOT c.private) OR s.client_id=$2) ORDER BY site, environment`, [isStaff(a), a.clientId])).rows;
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
        WHERE (($1::boolean AND NOT c.private) OR s.client_id=$2) AND s.runtime_pack='php' AND s.mode='files' AND c.status='active'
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
    const envs = (await db.query(`SELECT DISTINCT e.id, e.slug FROM environments e JOIN wp_components w ON w.environment_id=e.id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE e.status='running' AND NOT c.private`)).rows;
    let queued = 0;
    for (const e of envs) {
      if (!(await agent.wpAvailableUpdates(e.slug).catch(() => [])).length) continue;
      try { await enqueue(db, e.id, 'wp-update', { trigger: 'fleet' }, a.id); queued++; } catch { /* already queued */ }
    }
    await audit(db, { actorId: a.id, ip: req.ip, action: 'wordpress.fleet_update', details: { queued } });
    return { queued };
  });
}

/**
 * Automatic updates per environment policy (called by the scheduler every quarter of an hour). With `now`, only the
 * environments whose hour (UTC, theirs or the server's default) has come, at most once in 20 hours; without, all of them.
 */
export async function autoUpdateWordpress(ctx: Ctx, now?: Date, defaultHour = 4) {
  const envs = (await ctx.db.query(`SELECT e.id, e.wp_auto_update FROM environments e WHERE e.wp_auto_update <> 'none' AND e.status='running'
                                     AND ($1::timestamptz IS NULL OR (COALESCE(e.wp_auto_update_hour, $2::int) = extract(hour FROM $1::timestamptz AT TIME ZONE 'UTC')
                                          AND (e.wp_auto_update_last IS NULL OR e.wp_auto_update_last < $1::timestamptz - interval '20 hours')))
                                     AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.environment_id=e.id AND o.kind='wp-update' AND o.status IN ('queued','running'))`,
  [now?.toISOString() ?? null, defaultHour])).rows;
  for (const e of envs) {
    await enqueue(ctx.db, e.id, 'wp-update', { scope: e.wp_auto_update === 'minor' ? 'minor' : 'all', trigger: 'auto' }, null);
    await ctx.db.query(`UPDATE environments SET wp_auto_update_last=$2 WHERE id=$1`, [e.id, (now ?? new Date()).toISOString()]);
  }
  return envs.length;
}

/** Results of WP-CLI per environment, kept 10 minutes; one run at a time per environment (concurrent asks share it). */
function makeLiveCache<T>(ttlMs = 10 * 60_000) {
  const store = new Map<number, { at: number; value: T }>();
  const running = new Map<number, Promise<T>>();
  return {
    peek(id: number) { const e = store.get(id); return e && Date.now() - e.at < ttlMs ? e.value : null; },
    drop(id: number) { store.delete(id); },
    async get(id: number, fresh: boolean, load: () => Promise<T>) {
      const hit = !fresh && this.peek(id);
      if (hit) return hit;
      let p = running.get(id);
      if (!p) {
        p = load().then((value) => { store.set(id, { at: Date.now(), value }); return value; }).finally(() => running.delete(id));
        running.set(id, p);
      }
      return p;
    },
  };
}
const liveCache = makeLiveCache<{ updates: any[]; maintenance: boolean; admins: { login: string; email: string }[]; checkedAt: string }>();
export const dropWordpressLive = (envId: number) => liveCache.drop(envId);
