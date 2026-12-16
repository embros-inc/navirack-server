/**
 * Services: applications from the catalogue (services/<id>/service.yaml), a Docker image or a compose file, run by
 * the engine on one server in their own private network. A site of the same client on the same server can be
 * connected to a service: the service joins the site's network under an alias and the site receives its address
 * in variables (then is redeployed). A service with a web entry point can have its own domain, served by the proxy.
 *
 * Who: the hosting team for every client; a client owner for their own client. Collaborators can see.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, decryptSecret, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { buildSpec, connectionVariables, loadCatalog, memoryOf, resolveVariables, templateSchema, type ServiceTemplate } from '../lib/service-catalog.js';
import { importCompose, importImage } from '../lib/compose-import.js';
import { createDeployment } from '../services/operations.js';
import { normalizeDomain } from './domains.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,40}$/;
const RESERVED_ALIASES = new Set(['site', 'localhost', 'db', 'database']);
const MAX_PER_CLIENT = 50;

function canManage(a: Actor, clientId: number) { return isStaff(a) || (a.clientId === clientId && a.clientRole === 'owner'); }
function canView(a: Actor, clientId: number) { return isStaff(a) || a.clientId === clientId; }

const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'service';

export function registerServiceInstances(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const supported = () => ctx.orch.name === 'native' || ctx.orch.name === 'fake';
  const requireEngine = () => { if (!supported()) throw new HttpError(501, t('Services need the Navirack engine (not available with this orchestrator)')); };
  const values = (row: any): Record<string, string> => JSON.parse(decryptSecret(ctx.cfg.appKey, row.values_enc));

  async function load(a: Actor, sid: number, manage: boolean) {
    const row = (await db.query(`SELECT i.*, s.name AS server_name, c.name AS client_name FROM service_instances i JOIN servers s ON s.id=i.server_id JOIN clients c ON c.id=i.client_id WHERE i.id=$1 AND i.status <> 'removed'`, [sid])).rows[0];
    if (!row || !canView(a, row.client_id)) throw notFound('Service');
    if (manage && !canManage(a, row.client_id)) throw forbidden();
    return row;
  }

  async function connectionsOf(instanceId: number) {
    return (await db.query(`SELECT sc.id, sc.environment_id, sc.alias, sc.env_keys, e.slug AS env_slug, e.name AS env_name, si.name AS site_name, si.id AS site_id
      FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id WHERE sc.instance_id=$1 ORDER BY sc.id`, [instanceId])).rows;
  }

  /** Follows the running job: the status is brought up to date when someone looks, no background loop. */
  async function refresh(row: any) {
    if (row.status !== 'deploying' || !row.last_job) return row;
    try {
      const job = await ctx.agent.engineSvcJob(row.slug, row.last_job);
      if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
        const status = job.status === 'succeeded' ? 'running' : 'failed';
        const err = status === 'failed' ? (job.logs.filter((l) => /error|erreur/i.test(l)).at(-1) ?? job.logs.at(-1) ?? null) : null;
        await db.query(`UPDATE service_instances SET status=$2, last_error=$3, updated_at=now() WHERE id=$1`, [row.id, status, err]);
        return { ...row, status, last_error: err };
      }
    } catch { /* the agent is unreachable: keep the last known status */ }
    return row;
  }

  async function apply(row: any, tpl: ServiceTemplate, vals: Record<string, string>) {
    const conns = await connectionsOf(row.id);
    const spec = buildSpec(tpl, vals, row.domain, conns.map((c: any) => ({ envSlug: c.env_slug, alias: c.alias })));
    const { jobId } = await ctx.agent.engineSvcApply(row.slug, spec);
    await db.query(`UPDATE service_instances SET status='deploying', last_job=$2, last_error=NULL, updated_at=now() WHERE id=$1`, [row.id, jobId]);
    return jobId;
  }

  async function checkDomain(domain: string, exceptId: number | null) {
    if (!DOMAIN.test(domain)) throw new HttpError(422, t('Invalid domain name'));
    if ((await db.query(`SELECT 1 FROM environments WHERE domains ? $1`, [domain])).rows.length) throw new HttpError(409, t('This domain is already used by a site'));
    if ((await db.query(`SELECT 1 FROM service_instances WHERE domain=$1 AND status <> 'removed' AND id <> $2`, [domain, exceptId ?? 0])).rows.length) throw new HttpError(409, t('This domain is already used by another service'));
  }

  const view = (row: any, a: Actor, conns: any[]) => {
    const tpl = row.template as ServiceTemplate;
    const manage = canManage(a, row.client_id);
    let shown: { key: string; label: string; value: string }[] = [];
    if (manage) {
      const v = values(row);
      shown = (tpl.variables ?? []).filter((x) => x.show).map((x) => ({ key: x.key, label: x.label ?? x.key, value: v[x.key] ?? '' }));
    }
    return {
      id: row.id, slug: row.slug, name: row.name, source: row.source, template_id: row.template_id, status: row.status, last_error: row.last_error,
      domain: row.domain, url: row.domain ? `https://${row.domain}` : null, client_id: row.client_id, client_name: row.client_name,
      server_id: row.server_id, server_name: row.server_name, created_at: row.created_at,
      containers: tpl.containers.map((c) => ({ name: c.name, image: c.image, memory_mb: c.memory_mb ?? 256 })),
      memory_mb: memoryOf(tpl), web: tpl.web ?? null, connectable: true, notes: tpl.notes ?? null, can_manage: manage,
      secrets: shown, connections: conns.map((c) => ({ id: c.id, environment_id: c.environment_id, env_name: c.env_name, site_id: c.site_id, site_name: c.site_name, alias: c.alias, variables: c.env_keys })),
    };
  };

  // ---- catalogue
  app.get('/api/service-catalog', async (req) => {
    me(req);
    const { entries, errors } = await loadCatalog();
    return {
      available: supported(),
      services: entries.map((e) => ({ id: e.id, name: e.name, category: e.category, description: e.description, website: e.website ?? null, license: e.license ?? null,
        resale: e.resale, memory_mb: e.memoryMb, web: e.web ?? null, provides: e.provides ? Object.keys(e.provides.variables) : [],
        variables: (e.variables ?? []).filter((v) => !v.generate).map((v) => ({ key: v.key, label: v.label ?? v.key, default: v.default ?? '', required: !!v.required })),
        notes: e.notes ?? null })),
      errors: isStaff(me(req)) ? errors : [],
    };
  });

  // ---- drafts: a Docker image or a compose file becomes a template the user reviews before installing.
  app.post('/api/services/import/image', async (req) => {
    me(req);
    const b = z.object({ image: z.string().min(1).max(250), port: z.number().int().min(1).max(65535).nullable().optional(), name: z.string().max(60).optional(),
      env: z.record(z.string(), z.string().max(8192)).optional(), volume_path: z.string().max(255).nullable().optional() }).parse(req.body);
    try { return importImage({ image: b.image.trim(), port: b.port ?? null, env: b.env, volumePath: b.volume_path ?? null, name: b.name }); }
    catch (e) { throw new HttpError(422, (e as Error).message); }
  });
  app.post('/api/services/import/compose', async (req) => {
    me(req);
    const b = z.object({ compose: z.string().min(1).max(256 * 1024) }).parse(req.body);
    try { return importCompose(b.compose); } catch (e) { throw new HttpError(422, (e as Error).message); }
  });

  // ---- instances
  app.get('/api/services', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const params: unknown[] = []; let where = `i.status <> 'removed'`;
    if (!isStaff(a)) { params.push(a.clientId ?? 0); where += ` AND i.client_id=$${params.length}`; }
    else if (q.client_id) { params.push(q.client_id); where += ` AND i.client_id=$${params.length}`; }
    const rows = (await db.query(`SELECT i.*, s.name AS server_name, c.name AS client_name FROM service_instances i JOIN servers s ON s.id=i.server_id JOIN clients c ON c.id=i.client_id WHERE ${where} ORDER BY i.id DESC`, params)).rows;
    const out = [];
    for (const r of rows) { const row = await refresh(r); out.push(view(row, a, await connectionsOf(row.id))); }
    return { services: out, available: supported() };
  });

  /** Servers a service can go on: any active server for the team, the client's own servers (or the main one) for a client. */
  app.get('/api/services/targets', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const clientId = isStaff(a) ? (q.client_id ?? null) : a.clientId;
    const clients = isStaff(a) ? (await db.query(`SELECT id, name FROM clients WHERE status <> 'terminated' ORDER BY name`)).rows : (await db.query(`SELECT id, name FROM clients WHERE id=$1`, [a.clientId ?? 0])).rows;
    const servers = isStaff(a)
      ? (await db.query(`SELECT id, name, is_local FROM servers WHERE status='active' ORDER BY is_local DESC, name`)).rows
      : (await db.query(`SELECT DISTINCT s.id, s.name, s.is_local FROM servers s WHERE s.status='active' AND (s.is_local OR s.id IN (SELECT e.server_id FROM environments e JOIN sites si ON si.id=e.site_id WHERE si.client_id=$1)) ORDER BY s.is_local DESC, s.name`, [clientId ?? 0])).rows;
    const environments = clientId ? (await db.query(`SELECT e.id, e.name, e.slug, e.server_id, si.name AS site_name FROM environments e JOIN sites si ON si.id=e.site_id WHERE si.client_id=$1 ORDER BY si.name, e.id`, [clientId])).rows : [];
    return { clients, servers, environments };
  });

  app.get('/api/services/:id', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), false));
    let status: { name: string; state: string; restarts: number }[] = [];
    try { status = await ctx.agent.engineSvcStatus(row.slug); } catch { /* agent unreachable */ }
    return { ...view(row, a, await connectionsOf(row.id)), runtime: status };
  });

  app.get('/api/services/:id/job', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), false);
    if (!row.last_job) return { status: 'none', logs: [] };
    const fresh = await refresh(row);
    try { const j = await ctx.agent.engineSvcJob(row.slug, row.last_job); return { status: j.status, logs: j.logs, service_status: fresh.status }; }
    catch (e) { return { status: 'unknown', logs: [(e as Error).message], service_status: fresh.status }; }
  });

  app.post('/api/services', async (req) => {
    const a = me(req);
    requireEngine();
    const b = z.object({
      client_id: id.optional(), server_id: id.optional(), name: z.string().trim().min(1).max(60).optional(),
      catalog_id: z.string().max(60).optional(), template: z.unknown().optional(), source: z.enum(['image', 'compose']).optional(),
      variables: z.record(z.string(), z.string().max(2000)).default({}), domain: z.string().max(253).nullable().optional(),
      connect_environment_id: id.optional(),
    }).parse(req.body);
    const clientId = isStaff(a) ? b.client_id : a.clientId;
    if (!clientId) throw new HttpError(422, t('Choose the client the service belongs to'));
    if (!canManage(a, clientId)) throw forbidden();
    const client = (await db.query(`SELECT id, status FROM clients WHERE id=$1`, [clientId])).rows[0];
    if (!client) throw notFound('Client');
    if (client.status !== 'active') throw new HttpError(409, t('This client is suspended: no new service'));
    if (Number((await db.query(`SELECT count(*) AS n FROM service_instances WHERE client_id=$1 AND status <> 'removed'`, [clientId])).rows[0].n) >= MAX_PER_CLIENT) throw new HttpError(409, t('Limit reached: {n} services per client', { n: MAX_PER_CLIENT }));

    let tpl: ServiceTemplate; let source: 'catalog' | 'image' | 'compose'; let templateId: string | null = null; let name = b.name;
    if (b.catalog_id) {
      const entry = (await loadCatalog()).entries.find((e) => e.id === b.catalog_id);
      if (!entry) throw notFound('Service');
      const { id: _i, name: n, category: _c, description: _d, website: _w, license: _l, resale: _r, memoryMb: _m, ...rest } = entry;
      tpl = templateSchema.parse(rest); source = 'catalog'; templateId = entry.id; name ??= n;
    } else {
      if (!b.template || !b.source) throw new HttpError(422, t('Choose a service from the catalogue, or import an image or a compose file'));
      const parsed = templateSchema.safeParse(b.template);
      if (!parsed.success) throw new HttpError(422, t('Invalid service: {issue}', { issue: parsed.error.issues[0]?.message ?? '' }));
      tpl = parsed.data; source = b.source; name ??= tpl.containers[0].name;
    }

    // Server: the one asked, else the environment to connect to's, else the main one.
    let serverId = b.server_id ?? null;
    let connectEnv: any = null;
    if (b.connect_environment_id) {
      connectEnv = await envFor(db, a, b.connect_environment_id, 'settings');
      if (connectEnv.client_id !== clientId) throw new HttpError(422, t('This site belongs to another client'));
      serverId ??= (await db.query(`SELECT server_id FROM environments WHERE id=$1`, [connectEnv.id])).rows[0].server_id;
    }
    serverId ??= (await db.query(`SELECT id FROM servers WHERE is_local`)).rows[0]?.id ?? null;
    const server = serverId ? (await db.query(`SELECT id, status FROM servers WHERE id=$1`, [serverId])).rows[0] : null;
    if (!server || server.status !== 'active') throw new HttpError(422, t('Choose an active server'));
    if (!isStaff(a)) {
      const allowed = (await db.query(`SELECT 1 FROM servers s WHERE s.id=$1 AND (s.is_local OR s.id IN (SELECT e.server_id FROM environments e JOIN sites si ON si.id=e.site_id WHERE si.client_id=$2))`, [serverId, clientId])).rows.length;
      if (!allowed) throw forbidden();
    }

    let domain: string | null = b.domain ? normalizeDomain(b.domain) : null;
    if (domain && !tpl.web) throw new HttpError(422, t('This service has no web interface: it cannot have a domain'));
    if (!domain && tpl.web?.domain === 'required') throw new HttpError(422, t('This service needs a domain'));
    if (domain) await checkDomain(domain, null);

    let vals: Record<string, string>;
    try { vals = resolveVariables(tpl, b.variables); } catch (e) { throw new HttpError(422, (e as Error).message); }
    const slug = `svc-${slugify(name)}-${randomBytes(3).toString('hex')}`;
    const row = (await db.query(`INSERT INTO service_instances (slug, client_id, server_id, name, source, template_id, template, values_enc, domain, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [slug, clientId, serverId, name, source, templateId, JSON.stringify(tpl), encryptSecret(ctx.cfg.appKey, JSON.stringify(vals)), domain, a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId, action: 'service_instance.created', details: { slug, source, template: templateId, domain } });
    try { await apply(row, tpl, vals); }
    catch (e) {
      await db.query(`UPDATE service_instances SET status='failed', last_error=$2 WHERE id=$1`, [row.id, (e as Error).message.slice(0, 500)]);
      throw new HttpError(502, (e as Error).message);
    }
    return { id: row.id, slug, status: 'deploying', connect_environment_id: connectEnv?.id ?? null };
  });

  app.post('/api/services/:id/actions', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), true));
    const b = z.object({ action: z.enum(['start', 'stop', 'restart', 'redeploy']) }).parse(req.body);
    if (row.status === 'deploying' && b.action !== 'redeploy') throw new HttpError(409, t('Wait for the end of the installation'));
    try {
      if (b.action === 'redeploy') await apply(row, row.template, values(row));
      else {
        await ctx.agent.engineSvcAction(row.slug, b.action);
        await db.query(`UPDATE service_instances SET status=$2, updated_at=now() WHERE id=$1`, [row.id, b.action === 'stop' ? 'stopped' : 'running']);
      }
    } catch (e) { throw new HttpError(502, (e as Error).message); }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id, action: `service_instance.${b.action}`, details: { slug: row.slug } });
    return { ok: true };
  });

  app.get('/api/services/:id/logs', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true);
    const q = z.object({ container: z.string().max(40).optional(), lines: z.coerce.number().int().min(10).max(1000).default(200) }).parse(req.query ?? {});
    const tpl = row.template as ServiceTemplate;
    const container = q.container ?? tpl.web?.container ?? tpl.containers[0].name;
    if (!tpl.containers.some((c) => c.name === container)) throw notFound('Container');
    try { return { container, logs: await ctx.agent.engineSvcLogs(row.slug, container, q.lines) }; }
    catch (e) { throw new HttpError(502, (e as Error).message); }
  });

  app.put('/api/services/:id/domain', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), true));
    const tpl = row.template as ServiceTemplate;
    const b = z.object({ domain: z.string().max(253).nullable() }).parse(req.body);
    const domain = b.domain ? normalizeDomain(b.domain) : null;
    if (domain && !tpl.web) throw new HttpError(422, t('This service has no web interface: it cannot have a domain'));
    if (!domain && tpl.web?.domain === 'required') throw new HttpError(422, t('This service needs a domain'));
    if (domain) await checkDomain(domain, row.id);
    await db.query(`UPDATE service_instances SET domain=$2, updated_at=now() WHERE id=$1`, [row.id, domain]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id, action: 'service_instance.domain', details: { slug: row.slug, domain } });
    // The address can be inside the service's own variables ({{url}}): the containers are recreated.
    try { await apply({ ...row, domain }, tpl, values(row)); } catch (e) { throw new HttpError(502, (e as Error).message); }
    return { ok: true, domain };
  });

  // ---- connections to a site (private network)
  app.post('/api/services/:id/connections', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), true));
    const b = z.object({ environment_id: id, alias: z.string().regex(ALIAS).optional(), prefix: z.string().max(30).optional(), redeploy: z.boolean().default(true) }).parse(req.body);
    const env = await envFor(db, a, b.environment_id, 'settings');
    if (env.client_id !== row.client_id) throw new HttpError(422, t('This site belongs to another client'));
    const e2 = (await db.query(`SELECT server_id, env_vars FROM environments WHERE id=$1`, [env.id])).rows[0];
    if (e2.server_id !== row.server_id) throw new HttpError(422, t('This site is on another server: the private network only links services and sites of the same server'));
    if (row.status === 'deploying' || row.status === 'failed') throw new HttpError(409, t('The service must be installed first'));
    if ((await db.query(`SELECT 1 FROM service_connections WHERE instance_id=$1 AND environment_id=$2`, [row.id, env.id])).rows.length) throw new HttpError(409, t('This site is already connected to this service'));

    const tpl = row.template as ServiceTemplate;
    const base = b.alias ?? slugify(row.template_id ?? row.name).slice(0, 30);
    const taken = new Set<string>((await db.query(`SELECT alias FROM service_connections WHERE environment_id=$1`, [env.id])).rows.map((r: any) => r.alias));
    let alias = base;
    for (let i = 2; taken.has(alias) || RESERVED_ALIASES.has(alias) || alias.startsWith('navirack'); i++) {
      if (b.alias) throw new HttpError(409, t('This name is already used on the site network'));
      alias = `${base}-${i}`;
    }
    const baseVars = connectionVariables(tpl, values(row), row.domain, alias, b.prefix ?? row.template_id ?? row.name);
    const existing = e2.env_vars ?? {};
    const prefixed = (prefix: string) => {
      const p = prefix.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (!/^[A-Z][A-Z0-9_]{0,29}$/.test(p)) throw new HttpError(422, t('Invalid prefix'));
      return Object.fromEntries(Object.entries(baseVars).map(([k, v]) => [`${p}_${k}`, v]));
    };
    const clashes = (v: Record<string, string>) => Object.keys(v).filter((k) => k in existing);
    // A service that names its own variables (DATABASE_URL, DB_HOST…) next to a site that already has them (the
    // platform's database of a PHP site, another service): the prefix asked, else the service's kind, else its name.
    let vars: Record<string, string> = baseVars;
    if (tpl.provides) {
      const candidates = b.prefix ? [prefixed(b.prefix)] : [baseVars, ...[row.template_id, row.name].filter(Boolean).map((p: string) => { try { return prefixed(p); } catch { return null; } }).filter((v): v is Record<string, string> => !!v)];
      vars = candidates.find((v) => clashes(v).length === 0) ?? candidates[0];
    }
    const clash = clashes(vars);
    if (clash.length) throw new HttpError(409, t('The site already has the variables {vars}: remove them or choose another prefix', { vars: clash.join(', ') }));

    const container = tpl.provides?.container ?? tpl.web?.container ?? tpl.containers.at(-1)!.name;
    try { await ctx.agent.engineSvcConnect(row.slug, { envSlug: env.slug, container, alias }, true); }
    catch (e) { throw new HttpError(409, (e as Error).message); }
    await db.query(`INSERT INTO service_connections (instance_id, environment_id, alias, env_keys, created_by) VALUES ($1,$2,$3,$4,$5)`, [row.id, env.id, alias, JSON.stringify(Object.keys(vars)), a.id]);
    await db.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify(vars)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id, environmentId: env.id, action: 'service_instance.connected', details: { slug: row.slug, alias, variables: Object.keys(vars) } });
    let deploymentId: number | null = null;
    if (b.redeploy) deploymentId = (await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id, commitMessage: t('Service {name} connected ({vars})', { name: row.name, vars: Object.keys(vars).join(', ') }) })).id;
    return { alias, variables: Object.keys(vars), deploymentId };
  });

  app.delete('/api/services/:id/connections/:cid', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true);
    const c = (await db.query(`SELECT sc.*, e.slug AS env_slug FROM service_connections sc JOIN environments e ON e.id=sc.environment_id WHERE sc.id=$1 AND sc.instance_id=$2`, [id.parse((req.params as any).cid), row.id])).rows[0];
    if (!c) throw notFound('Connexion');
    await envFor(db, a, c.environment_id, 'settings');
    const tpl = row.template as ServiceTemplate;
    const container = tpl.provides?.container ?? tpl.web?.container ?? tpl.containers.at(-1)!.name;
    try { await ctx.agent.engineSvcConnect(row.slug, { envSlug: c.env_slug, container, alias: c.alias }, false); } catch { /* already gone */ }
    await db.query(`DELETE FROM service_connections WHERE id=$1`, [c.id]);
    const keys: string[] = c.env_keys ?? [];
    if (keys.length) await db.query(`UPDATE environments SET env_vars = env_vars - $2::text[] WHERE id=$1`, [c.environment_id, keys]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id, environmentId: c.environment_id, action: 'service_instance.disconnected', details: { slug: row.slug, alias: c.alias } });
    const dep = await createDeployment(ctx, c.environment_id, { trigger: 'config', authorId: a.id, commitMessage: t('Service {name} disconnected', { name: row.name }) });
    return { ok: true, deploymentId: dep.id };
  });

  app.delete('/api/services/:id', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true);
    const b = z.object({ confirm: z.string(), keep_data: z.boolean().default(false) }).parse(req.body ?? {});
    if (b.confirm !== row.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: row.name }));
    if ((await db.query(`SELECT 1 FROM service_connections WHERE instance_id=$1`, [row.id])).rows.length) throw new HttpError(409, t('Disconnect the sites first: they would lose their variables'));
    try { await ctx.agent.engineSvcAction(row.slug, b.keep_data ? 'remove' : 'purge'); } catch (e) { throw new HttpError(502, (e as Error).message); }
    // The slug and the encrypted values stay with "removed" when the data is kept: reinstalling is a team gesture.
    if (b.keep_data) await db.query(`UPDATE service_instances SET status='removed', domain=NULL, updated_at=now() WHERE id=$1`, [row.id]);
    else await db.query(`DELETE FROM service_instances WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id, action: 'service_instance.deleted', details: { slug: row.slug, keep_data: b.keep_data } });
    return { ok: true };
  });
}
