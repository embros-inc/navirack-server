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
import { assertNotPrivateForStaff, envFor, hiddenFromStaff, isStaff, notPrivateSql } from '../app-context.js';
import { audit, decryptSecret, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { buildSpec, connectionVariables, cpuOf, loadCatalog, memoryOf, resolveVariables, templateOf, templateSchema, type ServiceTemplate } from '../lib/service-catalog.js';
import { importCompose, importImage } from '../lib/compose-import.js';
import { availability, catalogPolicyFor, catalogPolicySchema, readCatalogPolicy, writeCatalogPolicy } from '../lib/catalog-policy.js';
import { auditChanges } from '../lib/audit-diff.js';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultServicesDir, SCREENSHOT } from '../lib/service-catalog.js';
import { createDeployment } from '../services/operations.js';
import { normalizeDomain } from './domains.js';
import { assertDomainsFree } from '../lib/domain-claims.js';
import { t } from '../lib/i18n.js';
import { requireFeature } from './api.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,40}$/;
const RESERVED_ALIASES = new Set(['site', 'localhost', 'db', 'database']);
const MAX_PER_CLIENT = 50;

type Scope = 'environment' | 'client' | 'server';
const canManageClient = (a: Actor, clientId: number | null) => isStaff(a) || (clientId !== null && a.clientId === clientId && a.clientRole === 'owner');
/** A server-wide service belongs to the hosting team: clients see it and connect their sites to it, never change it. */
const canManage = (a: Actor, row: { scope: Scope; client_id: number | null }) => isStaff(a) || (row.scope !== 'server' && canManageClient(a, row.client_id));
const canView = (a: Actor, row: { scope: Scope; client_id: number | null }) => isStaff(a) || (a.clientId !== null && (a.clientId === row.client_id || row.scope === 'server'));
const SELECT = `SELECT i.*, s.name AS server_name, c.name AS client_name, se.name AS env_name, ss.name AS env_site_name
  FROM service_instances i JOIN servers s ON s.id=i.server_id LEFT JOIN clients c ON c.id=i.client_id
  LEFT JOIN environments se ON se.id=i.environment_id LEFT JOIN sites ss ON ss.id=se.site_id`;

const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'service';

export function registerServiceInstances(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const supported = () => ctx.orch.name === 'native' || ctx.orch.name === 'fake';
  const requireEngine = () => { if (!supported()) throw new HttpError(501, t('Services need the Navirack engine (not available with this orchestrator)')); };
  const values = (row: any): Record<string, string> => JSON.parse(decryptSecret(ctx.cfg.appKey, row.values_enc));

  async function load(a: Actor, sid: number, manage: boolean) {
    const row = (await db.query(`${SELECT} WHERE i.id=$1 AND i.status <> 'removed'`, [sid])).rows[0];
    if (!row || !canView(a, row) || await hiddenFromStaff(db, a, row.client_id)) throw notFound('Service');
    if (manage && !canManage(a, row)) throw forbidden();
    return row;
  }

  async function connectionsOf(instanceId: number) {
    return (await db.query(`SELECT sc.id, sc.environment_id, sc.alias, sc.env_keys, e.slug AS env_slug, e.name AS env_name, si.name AS site_name, si.id AS site_id, si.client_id, cl.private AS client_private
      FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id JOIN clients cl ON cl.id=si.client_id WHERE sc.instance_id=$1 ORDER BY sc.id`, [instanceId])).rows;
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
    const spec = buildSpec(tpl, vals, row.domain, conns.map((c: any) => ({ envSlug: c.env_slug, alias: c.alias })), ctx.cfg.publicUrl ?? '');
    const { jobId } = await ctx.agent.engineSvcApply(row.slug, spec);
    await db.query(`UPDATE service_instances SET status='deploying', last_job=$2, last_error=NULL, updated_at=now() WHERE id=$1`, [row.id, jobId]);
    return jobId;
  }

  async function checkDomain(domain: string, exceptId: number | null) {
    if (!DOMAIN.test(domain)) throw new HttpError(422, t('Invalid domain name'));
    await assertDomainsFree(db, ctx.cfg.publicUrl, [domain], { serviceId: exceptId });
  }

  /** Connects an environment: checks the scope, picks the alias and the variables, writes them, joins the network (live). */
  async function connectEnvironment(a: Actor, row: any, env: any, o: { alias?: string; prefix?: string; redeploy: boolean; live: boolean }) {
    if (row.scope === 'environment' && row.environment_id !== env.id) throw new HttpError(422, t('This service is private to another site: share it first'));
    if (row.scope === 'client' && env.client_id !== row.client_id) throw new HttpError(422, t('This site belongs to another client'));
    const e2 = (await db.query(`SELECT server_id, env_vars FROM environments WHERE id=$1`, [env.id])).rows[0];
    if (e2.server_id !== row.server_id) throw new HttpError(422, t('This site is on another server: the private network only links services and sites of the same server'));
    if ((await db.query(`SELECT 1 FROM service_connections WHERE instance_id=$1 AND environment_id=$2`, [row.id, env.id])).rows.length) throw new HttpError(409, t('This site is already connected to this service'));

    const tpl = row.template as ServiceTemplate;
    const base = o.alias ?? slugify(row.template_id ?? row.name).slice(0, 30);
    const taken = new Set<string>((await db.query(`SELECT alias FROM service_connections WHERE environment_id=$1`, [env.id])).rows.map((r: any) => r.alias));
    let alias = base;
    for (let i = 2; taken.has(alias) || RESERVED_ALIASES.has(alias) || alias.startsWith('navirack'); i++) {
      if (o.alias) throw new HttpError(409, t('This name is already used on the site network'));
      alias = `${base}-${i}`;
    }
    const baseVars = connectionVariables(tpl, values(row), row.domain, alias, o.prefix ?? row.template_id ?? row.name);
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
      const candidates = o.prefix ? [prefixed(o.prefix)] : [baseVars, ...[row.template_id, row.name].filter(Boolean).map((p: string) => { try { return prefixed(p); } catch { return null; } }).filter((v): v is Record<string, string> => !!v)];
      vars = candidates.find((v) => clashes(v).length === 0) ?? candidates[0];
    }
    const clash = clashes(vars);
    if (clash.length) throw new HttpError(409, t('The site already has the variables {vars}: remove them or choose another prefix', { vars: clash.join(', ') }));

    if (o.live) {
      const container = tpl.provides?.container ?? tpl.web?.container ?? tpl.containers.at(-1)!.name;
      try { await ctx.agent.engineSvcConnect(row.slug, { envSlug: env.slug, container, alias }, true); }
      catch (e) { throw new HttpError(409, (e as Error).message); }
    }
    await db.query(`INSERT INTO service_connections (instance_id, environment_id, alias, env_keys, created_by) VALUES ($1,$2,$3,$4,$5)`, [row.id, env.id, alias, JSON.stringify(Object.keys(vars)), a.id]);
    await db.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify(vars)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'service_instance.connected', details: { slug: row.slug, alias, variables: Object.keys(vars) } });
    let deploymentId: number | null = null;
    if (o.redeploy) deploymentId = (await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id, commitMessage: t('Service {name} connected ({vars})', { name: row.name, vars: Object.keys(vars).join(', ') }) })).id;
    return { alias, variables: Object.keys(vars), deploymentId };
  }

  async function disconnect(a: Actor, row: any, c: any, redeploy: boolean) {
    const tpl = row.template as ServiceTemplate;
    const container = tpl.provides?.container ?? tpl.web?.container ?? tpl.containers.at(-1)!.name;
    try { await ctx.agent.engineSvcConnect(row.slug, { envSlug: c.env_slug, container, alias: c.alias }, false); } catch { /* already gone */ }
    await db.query(`DELETE FROM service_connections WHERE id=$1`, [c.id]);
    const keys: string[] = c.env_keys ?? [];
    if (keys.length) await db.query(`UPDATE environments SET env_vars = env_vars - $2::text[] WHERE id=$1`, [c.environment_id, keys]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: c.client_id ?? undefined, environmentId: c.environment_id, action: 'service_instance.disconnected', details: { slug: row.slug, alias: c.alias } });
    if (!redeploy) return null;
    return (await createDeployment(ctx, c.environment_id, { trigger: 'config', authorId: a.id, commitMessage: t('Service {name} disconnected', { name: row.name }) })).id;
  }

  const view = (row: any, a: Actor, conns: any[]) => {
    const tpl = row.template as ServiceTemplate;
    const manage = canManage(a, row);
    let shown: { key: string; label: string; value: string }[] = [];
    if (manage) {
      const v = values(row);
      shown = (tpl.variables ?? []).filter((x) => x.show).map((x) => ({ key: x.key, label: x.label ?? x.key, value: v[x.key] ?? '' }));
    }
    return {
      id: row.id, slug: row.slug, name: row.name, source: row.source, template_id: row.template_id, status: row.status, last_error: row.last_error,
      domain: row.domain, url: row.domain ? `https://${row.domain}` : null, client_id: row.client_id, client_name: row.client_name,
      scope: row.scope, environment_id: row.environment_id, environment_label: row.environment_id ? `${row.env_site_name} · ${row.env_name}` : null,
      server_id: row.server_id, server_name: row.server_name, created_at: row.created_at,
      containers: tpl.containers.map((c) => ({ name: c.name, image: c.image, memory_mb: c.memory_mb ?? 256 })),
      memory_mb: memoryOf(tpl), web: tpl.web ?? null, connectable: true, notes: tpl.notes ?? null, can_manage: manage,
      secrets: shown, connections: conns.filter((c) => c.client_id === a.clientId || (isStaff(a) ? !c.client_private : manage)).map((c) => ({ id: c.id, environment_id: c.environment_id, env_name: c.env_name, site_id: c.site_id, site_name: c.site_name, alias: c.alias, variables: c.env_keys })),
    };
  };

  // ---- catalogue
  app.get('/api/service-catalog', async (req) => {
    const a = me(req);
    const staff = isStaff(a);
    const { entries, errors } = await loadCatalog();
    const policy = await catalogPolicyFor(db, staff ? null : a.clientId);
    return {
      available: supported(),
      services: entries.map((e) => ({ e, availability: availability(e, staff, policy) })).filter((x) => x.availability !== 'hidden').map(({ e, availability: av }) => ({
        id: e.id, name: e.name, category: e.category, description: e.description, details: e.details ?? null, tags: e.tags ?? [],
        website: e.website ?? null, license: e.license ?? null, resale: e.resale, memory_mb: e.memoryMb, disk_mb: e.requirements?.disk_mb ?? null,
        containers: e.containers.length, web: e.web ?? null, provides: e.provides ? Object.keys(e.provides.variables) : [],
        variables: (e.variables ?? []).filter((v) => !v.generate).map((v) => ({ key: v.key, label: v.label ?? v.key, default: v.default ?? '', required: !!v.required })),
        ask: e.ask ?? (e.variables ?? []).filter((v) => !v.generate && (v.required || !v.default)).map((v) => v.key).slice(0, 3),
        screenshots: e.screenshots.map((f) => `/api/service-catalog/${e.id}/screenshots/${f}`),
        theme: e.theme ?? null, notes: e.notes ?? null,
        // The customer's own right to install it; for the team, the platform's choices.
        installable: av === 'ok',
        ...(staff ? { hidden: policy.hidden.includes(e.id), offered: !!policy.offered[e.id] } : {}),
      })),
      errors: staff ? errors : [],
    };
  });

  // Screenshots of an application sheet: only 1-4.webp|png of a catalogue folder, never another path.
  app.get('/api/service-catalog/:id/screenshots/:file', async (req, reply) => {
    me(req);
    const p = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/), file: z.string().regex(SCREENSHOT) }).parse(req.params);
    const entry = (await loadCatalog()).entries.find((e) => e.id === p.id);
    const dir = defaultServicesDir();
    if (!entry || !dir || !entry.screenshots.includes(p.file)) throw notFound();
    const path = join(dir, p.id, 'screenshots', p.file);
    if (!existsSync(path)) throw notFound();
    reply.header('cache-control', 'private, max-age=86400').type(p.file.endsWith('.png') ? 'image/png' : 'image/webp');
    return reply.send(createReadStream(path));
  });

  // What the platform offers: applications hidden from customers, licences confirmed for those not resellable by default.
  app.get('/api/settings/catalog-policy', async (req) => {
    const a = me(req); if (a.role !== 'superadmin') throw forbidden();
    return readCatalogPolicy(db);
  });
  app.put('/api/settings/catalog-policy', async (req) => {
    const a = me(req); if (a.role !== 'superadmin') throw forbidden();
    const b = z.object({ hidden: z.array(z.string().max(60)).max(500), offered: z.array(z.string().max(60)).max(500) }).strict().parse(req.body);
    const known = new Set((await loadCatalog()).entries.map((e) => e.id));
    const before = await readCatalogPolicy(db);
    const offered: Record<string, { by: number; at: string }> = {};
    for (const id of b.offered) if (known.has(id)) offered[id] = before.offered[id] ?? { by: a.id, at: new Date().toISOString() };
    const next = catalogPolicySchema.parse({ hidden: [...new Set(b.hidden.filter((id) => known.has(id)))].sort(), offered });
    await writeCatalogPolicy(db, next);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'settings.catalog_policy',
      details: auditChanges({ hidden: before.hidden, offered: Object.keys(before.offered).sort() }, { hidden: next.hidden, offered: Object.keys(next.offered).sort() }) });
    return next;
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
    try { return await importCompose(b.compose); } catch (e) { throw new HttpError(422, (e as Error).message); }
  });

  // ---- instances
  app.get('/api/services', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const params: unknown[] = []; let where = `i.status <> 'removed'`;
    if (!isStaff(a)) { params.push(a.clientId ?? 0); where += ` AND (i.client_id=$${params.length} OR i.scope='server')`; }
    else {
      where += ` AND ${notPrivateSql('i.client_id')}`;
      if (q.client_id) { params.push(q.client_id); where += ` AND i.client_id=$${params.length}`; }
    }
    const rows = (await db.query(`${SELECT} WHERE ${where} ORDER BY i.id DESC`, params)).rows;
    const out = [];
    for (const r of rows) { const row = await refresh(r); out.push(view(row, a, await connectionsOf(row.id))); }
    return { services: out, available: supported() };
  });

  /** Servers a service can go on: any active server for the team, the client's own servers (or the main one) for a client. */
  app.get('/api/services/targets', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional(), server_id: id.optional() }).parse(req.query ?? {});
    const clientId = isStaff(a) ? (q.client_id ?? null) : a.clientId;
    if (isStaff(a)) await assertNotPrivateForStaff(db, a, clientId);
    const clients = isStaff(a) ? (await db.query(`SELECT id, name FROM clients WHERE status <> 'terminated' AND NOT private ORDER BY name`)).rows : (await db.query(`SELECT id, name FROM clients WHERE id=$1`, [a.clientId ?? 0])).rows;
    const servers = isStaff(a)
      ? (await db.query(`SELECT id, name, is_local FROM servers WHERE status='active' ORDER BY is_local DESC, name`)).rows
      : (await db.query(`SELECT DISTINCT s.id, s.name, s.is_local FROM servers s WHERE s.status='active' AND (s.is_local OR s.id IN (SELECT e.server_id FROM environments e JOIN sites si ON si.id=e.site_id WHERE si.client_id=$1)) ORDER BY s.is_local DESC, s.name`, [clientId ?? 0])).rows;
    // The team connecting a server-wide service: every site of that server, whoever the client.
    const environments = clientId
      ? (await db.query(`SELECT e.id, e.name, e.slug, e.server_id, si.name AS site_name FROM environments e JOIN sites si ON si.id=e.site_id WHERE si.client_id=$1 ORDER BY si.name, e.id`, [clientId])).rows
      : isStaff(a) && q.server_id ? (await db.query(`SELECT e.id, e.name, e.slug, e.server_id, si.name AS site_name FROM environments e JOIN sites si ON si.id=e.site_id WHERE e.server_id=$1 AND ${notPrivateSql('si.client_id')} ORDER BY si.name, e.id`, [q.server_id])).rows : [];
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

  /** All the services a customer adds share what the plan gives its sites: the memory and processors of one (one processor at least, the default of a container), times their number. */
  const assertWithinPlan = async (clientId: number, tpl: ServiceTemplate) => {
    const p = (await db.query(`SELECT p.memory_mb * p.max_sites AS mem, GREATEST(p.cpu_limit, 1) * p.max_sites AS cpu FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [clientId])).rows[0];
    const others = (await db.query(`SELECT template FROM service_instances WHERE client_id=$1 AND status <> 'removed'`, [clientId])).rows.map((r: any) => r.template as ServiceTemplate);
    const mem = [...others, tpl].reduce((n, x) => n + memoryOf(x), 0), cpu = [...others, tpl].reduce((n, x) => n + cpuOf(x), 0);
    if (mem > Number(p.mem)) throw new HttpError(409, t('Your plan allows {max} MB of memory for all your services: with this one they would use {used} MB', { max: Number(p.mem), used: mem }));
    if (cpu > Number(p.cpu)) throw new HttpError(409, t('Your plan allows {max} processors for all your services: with this one they would use {used}', { max: Number(p.cpu), used: Math.round(cpu * 100) / 100 }));
  };

  app.post('/api/services', async (req) => {
    const a = me(req);
    requireEngine();
    const b = z.object({
      client_id: id.optional(), server_id: id.optional(), name: z.string().trim().min(1).max(60).optional(),
      catalog_id: z.string().max(60).optional(), template: z.unknown().optional(), source: z.enum(['image', 'compose']).optional(),
      variables: z.record(z.string(), z.string().max(2000)).default({}), domain: z.string().max(253).nullable().optional(),
      connect_environment_id: id.optional(), scope: z.enum(['environment', 'client', 'server']).optional(),
    }).parse(req.body);
    // Where it lives: added from a site, private to that environment; from the Services page, shared by the
    // client's sites; open to the whole server, by the hosting team only.
    const scope: Scope = b.scope ?? (b.connect_environment_id ? 'environment' : 'client');
    if (scope === 'server' && !isStaff(a)) throw forbidden(t('Only the hosting team can open a service to the whole server'));
    if (scope === 'environment' && !b.connect_environment_id) throw new HttpError(422, t('Choose the site the service is private to'));
    let connectEnv: any = null;
    if (b.connect_environment_id) connectEnv = await envFor(db, a, b.connect_environment_id, 'settings');
    const clientId: number | null = scope === 'server' ? null : (connectEnv?.client_id ?? (isStaff(a) ? b.client_id : a.clientId) ?? null);
    if (scope !== 'server') {
      if (!clientId) throw new HttpError(422, t('Choose the client the service belongs to'));
      if (!canManageClient(a, clientId)) throw forbidden();
      if (!isStaff(a)) await requireFeature(db, clientId, 'services');
      await assertNotPrivateForStaff(db, a, clientId);
      if (connectEnv && connectEnv.client_id !== clientId) throw new HttpError(422, t('This site belongs to another client'));
      const client = (await db.query(`SELECT id, status FROM clients WHERE id=$1`, [clientId])).rows[0];
      if (!client) throw notFound('Client');
      if (client.status !== 'active') throw new HttpError(409, t('This client is suspended: no new service'));
      if (Number((await db.query(`SELECT count(*) AS n FROM service_instances WHERE client_id=$1 AND status <> 'removed'`, [clientId])).rows[0].n) >= MAX_PER_CLIENT) throw new HttpError(409, t('Limit reached: {n} services per client', { n: MAX_PER_CLIENT }));
    }

    let tpl: ServiceTemplate; let source: 'catalog' | 'image' | 'compose'; let templateId: string | null = null; let name = b.name;
    if (b.catalog_id) {
      const entry = (await loadCatalog()).entries.find((e) => e.id === b.catalog_id);
      if (!entry) throw notFound('Service');
      const av = availability(entry, isStaff(a), await catalogPolicyFor(db, isStaff(a) ? null : a.clientId));
      if (av === 'hidden') throw notFound('Service');
      if (av === 'licence') throw forbidden(t('The licence of {name} does not allow the hosting provider to offer it to customers: ask the hosting team to install it', { name: entry.name }));
      tpl = templateOf(entry);
      source = 'catalog'; templateId = entry.id; name ??= entry.name;
    } else {
      if (!b.template || !b.source) throw new HttpError(422, t('Choose a service from the catalogue, or import an image or a compose file'));
      const parsed = templateSchema.safeParse(b.template);
      if (!parsed.success) throw new HttpError(422, t('Invalid service: {issue}', { issue: parsed.error.issues[0]?.message ?? '' }));
      tpl = parsed.data; source = b.source; name ??= tpl.containers[0].name;
    }

    // Server: the one asked, else the environment to connect to's, else the main one.
    let serverId = b.server_id ?? null;
    if (connectEnv) {
      const envServer = (await db.query(`SELECT server_id FROM environments WHERE id=$1`, [connectEnv.id])).rows[0].server_id;
      if (serverId && serverId !== envServer) throw new HttpError(422, t('This site is on another server: the private network only links services and sites of the same server'));
      serverId = envServer;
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

    if (!isStaff(a) && clientId) await assertWithinPlan(clientId, tpl);
    let vals: Record<string, string>;
    try { vals = resolveVariables(tpl, b.variables); } catch (e) { throw new HttpError(422, (e as Error).message); }
    const slug = `svc-${slugify(name)}-${randomBytes(3).toString('hex')}`;
    const row = (await db.query(`INSERT INTO service_instances (slug, client_id, server_id, name, source, template_id, template, values_enc, domain, created_by, scope, environment_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [slug, clientId, serverId, name, source, templateId, JSON.stringify(tpl), encryptSecret(ctx.cfg.appKey, JSON.stringify(vals)), domain, a.id, scope, scope === 'environment' ? connectEnv.id : null])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: clientId ?? undefined, action: 'service_instance.created', details: { slug, source, template: templateId, domain, scope } });
    // The site is connected at once: the first apply joins its network, the site is redeployed with the variables.
    let connection: { alias: string; variables: string[] } | null = null;
    if (connectEnv) {
      try { connection = await connectEnvironment(a, row, connectEnv, { live: false, redeploy: true }); }
      catch (e) { await db.query(`DELETE FROM service_instances WHERE id=$1`, [row.id]); throw e; }
    }
    try { await apply(row, tpl, vals); }
    catch (e) {
      await db.query(`UPDATE service_instances SET status='failed', last_error=$2 WHERE id=$1`, [row.id, (e as Error).message.slice(0, 500)]);
      throw new HttpError(502, (e as Error).message);
    }
    return { id: row.id, slug, status: 'deploying', scope, connection };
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
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id ?? undefined, action: `service_instance.${b.action}`, details: { slug: row.slug } });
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
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id ?? undefined, action: 'service_instance.domain', details: { slug: row.slug, domain } });
    // The address can be inside the service's own variables ({{url}}): the containers are recreated.
    try { await apply({ ...row, domain }, tpl, values(row)); } catch (e) { throw new HttpError(502, (e as Error).message); }
    return { ok: true, domain };
  });

  // ---- connections to a site (private network)
  app.post('/api/services/:id/connections', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), false));
    if (row.scope !== 'server' && !canManage(a, row)) throw forbidden();
    const b = z.object({ environment_id: id, alias: z.string().regex(ALIAS).optional(), prefix: z.string().max(30).optional(), redeploy: z.boolean().default(true) }).parse(req.body);
    const env = await envFor(db, a, b.environment_id, 'settings');
    if (row.status === 'deploying' || row.status === 'failed') throw new HttpError(409, t('The service must be installed first'));
    return connectEnvironment(a, row, env, { alias: b.alias, prefix: b.prefix, redeploy: b.redeploy, live: true });
  });

  app.delete('/api/services/:id/connections/:cid', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), false);
    const c = (await db.query(`SELECT sc.*, e.slug AS env_slug, si.client_id FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id WHERE sc.id=$1 AND sc.instance_id=$2`, [id.parse((req.params as any).cid), row.id])).rows[0];
    if (!c) throw notFound('Connexion');
    await envFor(db, a, c.environment_id, 'settings');
    if (!canManage(a, row) && row.scope !== 'server') throw forbidden();
    if (row.scope === 'environment') throw new HttpError(409, t('This service is private to this site: remove it, or share it first'));
    return { ok: true, deploymentId: await disconnect(a, row, c, true) };
  });

  /** Private to one site, shared by the client's sites, or open to the whole server (the team only). */
  app.put('/api/services/:id/scope', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true);
    const b = z.object({ scope: z.enum(['environment', 'client', 'server']), client_id: id.optional() }).parse(req.body);
    if (b.scope === row.scope) return { ok: true, scope: row.scope };
    const conns = await connectionsOf(row.id);
    let clientId: number | null = row.client_id; let envId: number | null = null;
    if (b.scope === 'server') { if (!isStaff(a)) throw forbidden(t('Only the hosting team can open a service to the whole server')); clientId = null; }
    else {
      if (row.scope === 'server') {
        clientId = b.client_id ?? null;
        if (!clientId) throw new HttpError(422, t('Choose the client the service belongs to'));
        await assertNotPrivateForStaff(db, a, clientId);
        if (conns.some((c: any) => c.client_id !== clientId)) throw new HttpError(409, t('Sites of other clients are connected: disconnect them first'));
      }
      if (b.scope === 'environment') {
        if (conns.length !== 1) throw new HttpError(409, t('A private service is connected to exactly one site: keep only one'));
        envId = conns[0].environment_id;
      }
    }
    await db.query(`UPDATE service_instances SET scope=$2, client_id=$3, environment_id=$4, updated_at=now() WHERE id=$1`, [row.id, b.scope, clientId, envId]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: clientId ?? row.client_id ?? undefined, action: 'service_instance.scope', details: { slug: row.slug, from: row.scope, to: b.scope } });
    return { ok: true, scope: b.scope };
  });

  /** The resources of one environment, as in Coolify: its private ones, the shared ones it uses, and what it could connect. */
  app.get('/api/environments/:id/resources', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'view');
    const serverId = (await db.query(`SELECT server_id FROM environments WHERE id=$1`, [env.id])).rows[0].server_id;
    const rows = (await db.query(`${SELECT} WHERE i.status <> 'removed' AND i.server_id=$1 AND (i.environment_id=$2 OR i.client_id=$3 OR i.scope='server'
      OR i.id IN (SELECT instance_id FROM service_connections WHERE environment_id=$2)) ORDER BY i.id`, [serverId, env.id, env.client_id])).rows;
    const attached = []; const available = [];
    for (const r of rows) {
      const row = await refresh(r);
      const conns = await connectionsOf(row.id);
      const mine = conns.find((c: any) => c.environment_id === env.id);
      const v = { ...view(row, a, conns), here: mine ? { connection_id: mine.id, alias: mine.alias, variables: mine.env_keys } : null };
      if (mine || row.environment_id === env.id) attached.push(v);
      else if (row.scope !== 'environment') available.push(v);
    }
    return { available_engine: supported(), server_id: serverId, client_id: env.client_id, attached, available };
  });

  app.delete('/api/services/:id', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true);
    const b = z.object({ confirm: z.string(), keep_data: z.boolean().default(false) }).parse(req.body ?? {});
    if (b.confirm !== row.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: row.name }));
    const conns = (await db.query(`SELECT sc.*, e.slug AS env_slug, si.client_id FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id WHERE sc.instance_id=$1`, [row.id])).rows;
    // A private service goes with its site's variables; a shared one first needs its sites disconnected.
    if (conns.length && row.scope !== 'environment') throw new HttpError(409, t('Disconnect the sites first: they would lose their variables'));
    for (const c of conns) await disconnect(a, row, c, true);
    try { await ctx.agent.engineSvcAction(row.slug, b.keep_data ? 'remove' : 'purge'); } catch (e) { throw new HttpError(502, (e as Error).message); }
    // The slug and the encrypted values stay with "removed" when the data is kept: reinstalling is a team gesture.
    if (b.keep_data) await db.query(`UPDATE service_instances SET status='removed', domain=NULL, updated_at=now() WHERE id=$1`, [row.id]);
    else await db.query(`DELETE FROM service_instances WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id ?? undefined, action: 'service_instance.deleted', details: { slug: row.slug, keep_data: b.keep_data } });
    return { ok: true };
  });
}

/**
 * Before environments are deleted: a service private to one of them holds data that no backup of the site contains, so
 * it is removed by hand first. The shared ones are only unplugged from the site's network, which could not go otherwise.
 */
export async function assertNoPrivateService(ctx: Ctx, envIds: number[]) {
  const names = (await ctx.db.query(`SELECT name FROM service_instances WHERE environment_id = ANY($1::int[]) AND scope='environment' AND status <> 'removed' ORDER BY id`, [envIds])).rows.map((r: any) => r.name);
  if (names.length) throw new HttpError(409, t('This site has its own services ({names}): remove them first, their data is not in the backups of the site', { names: names.join(', ') }));
}
export async function unplugServices(ctx: Ctx, envId: number, envSlug: string) {
  const rows = (await ctx.db.query(`SELECT sc.alias, i.slug, i.template FROM service_connections sc JOIN service_instances i ON i.id=sc.instance_id WHERE sc.environment_id=$1`, [envId])).rows;
  for (const r of rows as { alias: string; slug: string; template: ServiceTemplate }[]) {
    const container = r.template.provides?.container ?? r.template.web?.container ?? r.template.containers.at(-1)!.name;
    try { await ctx.agent.engineSvcConnect(r.slug, { envSlug, container, alias: r.alias }, false); } catch { /* already gone */ }
  }
}
