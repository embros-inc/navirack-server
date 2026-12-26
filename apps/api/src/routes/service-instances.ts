/**
 * Services: applications from the catalogue (services/<id>/service.yaml), a Docker image or a compose file, run by
 * the engine on one server in their own private network. A site of the same client on the same server can be
 * connected to a service: the service joins the site's network under an alias and the site receives its address
 * in variables (then is redeployed). A service with a web entry point can have its own domain, served by the proxy.
 *
 * Who: the hosting team for every client; a client owner for their own client, within what the plan allows.
 * Collaborators only see the services of the sites they may see. A service of the whole server is only shown to the
 * customer accounts the team chose for it.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, envFor, hiddenFromStaff, isStaff, notPrivateSql } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { requireFeature } from './api.js';
import { envRecipients, queueMail } from '../services/mail.js';
import { disabledFeatures } from '../services/branding.js';
import { DISK_ALERT_PCT } from '../services/usage.js';
import { audit, decryptSecret, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { buildSpec, connectionVariables, cpuOf, loadCatalog, memoryOf, resolveVariables, sharesLogin, templateOf, templateSchema, type ServiceTemplate } from '../lib/service-catalog.js';
import { importCompose, importImage } from '../lib/compose-import.js';
import { availability, catalogPolicyFor, catalogPolicySchema, readCatalogPolicy, writeCatalogPolicy } from '../lib/catalog-policy.js';
import { auditChanges } from '../lib/audit-diff.js';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultServicesDir, SCREENSHOT } from '../lib/service-catalog.js';
import { createDeployment } from '../services/operations.js';
import { normalizeDomain } from './domains.js';
import { assertDomainsFree } from '../lib/domain-claims.js';
import { APP_FREE, appLocked, lockedMessage } from '../lib/moved.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
const ALIAS = /^[a-z0-9][a-z0-9-]{0,40}$/;
const RESERVED_ALIASES = new Set(['site', 'localhost', 'db', 'database']);
/** Names of a site's own network that no service may take. */
export const aliasReserved = (alias: string) => RESERVED_ALIASES.has(alias) || alias.startsWith('navirack');

type Scope = 'environment' | 'client' | 'server';
const canManageClient = (a: Actor, clientId: number | null) => isStaff(a) || (clientId !== null && a.clientId === clientId && a.clientRole === 'owner');
/** A server-wide service belongs to the hosting team: clients see it and connect their sites to it, never change it. */
const canManage = (a: Actor, row: { scope: Scope; client_id: number | null }) => isStaff(a) || (row.scope !== 'server' && canManageClient(a, row.client_id));
const canView = (a: Actor, row: { scope: Scope; client_id: number | null; shared_clients: number[] }) => isStaff(a) || (a.clientId !== null && (row.scope === 'server' ? row.shared_clients.includes(a.clientId) : a.clientId === row.client_id));
const SELECT = `SELECT i.*, s.name AS server_name, c.name AS client_name, se.name AS env_name, ss.name AS env_site_name
  FROM service_instances i JOIN servers s ON s.id=i.server_id LEFT JOIN clients c ON c.id=i.client_id
  LEFT JOIN environments se ON se.id=i.environment_id LEFT JOIN sites ss ON ss.id=se.site_id`;

export const sumsOf = (vars: Record<string, unknown>) => Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, createHash('sha256').update(String(v)).digest('hex')]));
export const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'service';

async function serviceConnections(q: Queryable, instanceId: number) {
  return (await q.query(`SELECT sc.id, sc.environment_id, sc.alias, sc.env_keys, e.slug AS env_slug, e.name AS env_name, si.name AS site_name, si.id AS site_id, si.client_id, cl.private AS client_private
    FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id JOIN clients cl ON cl.id=si.client_id WHERE sc.instance_id=$1 ORDER BY sc.id`, [instanceId])).rows;
}

export async function serviceSpec(ctx: Ctx, row: any, tpl: ServiceTemplate, vals: Record<string, string>) {
  return buildSpec(tpl, vals, row.domain, (await serviceConnections(ctx.db, row.id)).map((c: any) => ({ envSlug: c.env_slug, alias: c.alias })), ctx.cfg.publicUrl ?? '');
}

/** Creates the containers of a service again, as a job of its server. */
export async function applyService(ctx: Ctx, row: any, tpl: ServiceTemplate, vals: Record<string, string>, localImages = false): Promise<string> {
  const spec = await serviceSpec(ctx, row, tpl, vals);
  if (row.domain) await ctx.db.query(`UPDATE service_instances SET held_domains = array_append(array_remove(held_domains, $2), $2) WHERE id=$1`, [row.id, row.domain]);
  const { jobId } = await ctx.agent.engineSvcApply(row.slug, { ...spec, ...(localImages && { localImages }) });
  await ctx.db.query(`UPDATE service_instances SET status='deploying', last_job=$2, last_error=NULL, updated_at=now() WHERE id=$1`, [row.id, jobId]);
  return jobId;
}

export function registerServiceInstances(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const supported = () => ctx.orch.name === 'native' || ctx.orch.name === 'fake';
  const requireEngine = () => { if (!supported()) throw new HttpError(501, t('Services need the Navirack engine (not available with this orchestrator)')); };
  const values = (row: any): Record<string, string> => JSON.parse(decryptSecret(ctx.cfg.appKey, row.values_enc));

  /** What a collaborator may see: the sites they have a right on, and the services of these sites. null: no such limit. */
  async function reachOf(a: Actor): Promise<{ sites: Set<number>; services: Set<number> } | null> {
    if (isStaff(a) || a.clientRole === 'owner') return null;
    const sites = (await db.query(`SELECT site_id FROM site_permissions WHERE user_id=$1 AND jsonb_array_length(permissions) > 0`, [a.id])).rows.map((r: any) => r.site_id as number);
    const services = (await db.query(`SELECT sc.instance_id AS id FROM service_connections sc JOIN environments e ON e.id=sc.environment_id WHERE e.site_id = ANY($1::int[])
      UNION SELECT i.id FROM service_instances i JOIN environments e ON e.id=i.environment_id WHERE e.site_id = ANY($1::int[])`, [sites])).rows.map((r: any) => r.id as number);
    return { sites: new Set(sites), services: new Set(services) };
  }
  const engineError = (e: unknown) => new HttpError(502, /unknown method/.test((e as Error).message) ? t('The agent of this server is too old for the services: update it, then try again.') : (e as Error).message);

  /** What the plan allows, for what a customer adds or starts themselves. */
  async function assertWithinPlan(q: Queryable, a: Actor, clientId: number | null, tpl: ServiceTemplate, exceptId: number | null) {
    if (isStaff(a) || !clientId) return;
    // Simultaneous requests of one customer queue here, so each one counts what the previous ones wrote.
    await q.query(`SELECT id FROM clients WHERE id=$1 FOR UPDATE`, [clientId]);
    await requireFeature(q, clientId, 'services');
    const p = (await q.query(`SELECT p.services_max, p.services_cpu, p.services_memory_mb, p.services_disk_mb FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [clientId])).rows[0];
    const others = (await q.query(`SELECT template, status, disk_mb FROM service_instances WHERE client_id=$1 AND status <> 'removed' AND id IS DISTINCT FROM $2`, [clientId, exceptId])).rows as { template: ServiceTemplate; status: string; disk_mb: number | null }[];
    if (others.length >= p.services_max) throw new HttpError(409, t('Your plan includes {n} services: remove one, or ask your host', { n: p.services_max }));
    const on = others.filter((o) => o.status !== 'stopped');
    const memory = on.reduce((s, o) => s + memoryOf(o.template), memoryOf(tpl)), cpu = on.reduce((s, o) => s + cpuOf(o.template), cpuOf(tpl));
    if (memory > p.services_memory_mb) throw new HttpError(409, t('Your plan gives {max} MB of memory to the services, {n} MB would be needed: stop one, or ask your host', { max: p.services_memory_mb, n: memory }));
    if (cpu > Number(p.services_cpu)) throw new HttpError(409, t('Your plan gives {max} processor core(s) to the services, {n} would be needed: stop one, or ask your host', { max: Number(p.services_cpu), n: Math.round(cpu * 100) / 100 }));
    const disk = others.reduce((s, o) => s + (o.disk_mb ?? 0), 0);
    if (disk >= p.services_disk_mb) throw new HttpError(409, t('The services already use {n} MB of the {max} MB of disk of your plan: free some space, or ask your host', { n: disk, max: p.services_disk_mb }));
  }

  async function load(a: Actor, sid: number, manage: boolean, away = false) {
    const row = (await db.query(`${SELECT} WHERE i.id=$1 AND i.status <> 'removed'`, [sid])).rows[0];
    if (!row || !canView(a, row) || await hiddenFromStaff(db, a, row.client_id) || (await reachOf(a))?.services.has(row.id) === false) throw notFound('Service');
    if (manage && !canManage(a, row)) throw forbidden();
    if (manage && !away && appLocked(row.moved)) throw new HttpError(409, lockedMessage(row.moved));
    return row;
  }

  const connectionsOf = (instanceId: number) => serviceConnections(db, instanceId);

  /** Follows the running job: when someone looks, and every minute (servicesTick). */
  async function refresh(row: any) {
    if (row.status !== 'deploying' || !row.last_job) return row;
    try {
      const job = await ctx.agent.engineSvcJob(row.slug, row.last_job);
      if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
        const status = job.status === 'succeeded' ? 'running' : 'failed';
        const err = status === 'failed' ? (job.logs.filter((l) => /error|erreur/i.test(l)).at(-1) ?? job.logs.at(-1) ?? null) : null;
        const mine = (await db.query(`UPDATE service_instances SET status=$2, last_error=$3, held_domains=CASE WHEN $2='running' THEN array_remove(ARRAY[domain], NULL) ELSE held_domains END, updated_at=now()
          WHERE id=$1 AND status='deploying' AND last_job=$4 RETURNING id`, [row.id, status, err, row.last_job])).rows.length > 0;
        if (mine && status === 'running') await redeployPending(row);
        return { ...row, status, last_error: err };
      }
    } catch (e) {
      // The server was rebuilt since: that installation is gone. Otherwise the agent is unreachable, and the last known status is kept.
      if (/unknown job/.test((e as Error).message)) {
        const err = t('The installation was interrupted: redeploy the service');
        await db.query(`UPDATE service_instances SET status='failed', last_error=$2, updated_at=now() WHERE id=$1 AND status='deploying' AND last_job=$3`, [row.id, err, row.last_job]);
        return { ...row, status: 'failed', last_error: err };
      }
    }
    return row;
  }

  /** The sites connected while it was being installed get their variables now that it answers. */
  async function redeployPending(row: any) {
    const rows = (await db.query(`UPDATE service_connections SET pending_redeploy=FALSE WHERE instance_id=$1 AND pending_redeploy RETURNING environment_id, env_keys, created_by`, [row.id])).rows;
    for (const c of rows) {
      try { await createDeployment(ctx, c.environment_id, { trigger: 'config', authorId: c.created_by, commitMessage: t('Service {name} connected ({vars})', { name: row.name, vars: c.env_keys.join(', ') }) }); }
      catch { /* the variables are saved: the next deployment of the site takes them */ }
    }
  }

  ctx.servicesTick = async () => {
    for (const row of (await db.query(`SELECT * FROM service_instances WHERE status='deploying'`)).rows) await refresh(row);
    // The panel stopped between the record of a service and its installation: said, so that it can be started again.
    await db.query(`UPDATE service_instances SET status='failed', last_error=$1, updated_at=now() WHERE status='deploying' AND last_job IS NULL AND updated_at < now() - interval '10 minutes'`, [t('The installation was interrupted: redeploy the service')]);
    // A suspended customer: their services stop, and come back with them. A failed one may still have containers running.
    const move = (await db.query(`SELECT i.*, c.status AS client_status FROM service_instances i JOIN clients c ON c.id=i.client_id
      WHERE ((c.status <> 'active' AND i.status IN ('running','failed')) OR (c.status='active' AND i.suspended)) AND ${APP_FREE.replace('moved', 'i.moved')}`)).rows;
    for (const r of move) {
      const stop = r.client_status !== 'active';
      if (!(await reserve(db, r))) continue;
      try {
        if (stop) {
          await ctx.agent.engineSvcAction(r.slug, 'stop');
          await db.query(`UPDATE service_instances SET status='stopped', suspended=TRUE, updated_at=now() WHERE id=$1`, [r.id]);
        } else {
          await turnOn(r, 'start');
          await db.query(`UPDATE service_instances SET suspended=FALSE WHERE id=$1`, [r.id]);
        }
      } catch { await release(r); /* tried again in a minute */ }
    }
  };

  ctx.servicesDisk = async (now = new Date()) => {
    for (const r of (await db.query(`SELECT id, slug FROM service_instances WHERE status IN ('running','stopped','failed')`)).rows) {
      try { await db.query(`UPDATE service_instances SET disk_mb=$2 WHERE id=$1`, [r.id, Math.round(await ctx.agent.engineSvcDisk(r.slug))]); } catch { /* measured next time */ }
    }
    const full = (await db.query(`SELECT c.id, c.name, sum(i.disk_mb)::int AS used, p.services_disk_mb AS max FROM service_instances i JOIN clients c ON c.id=i.client_id JOIN plans p ON p.id=c.plan_id
      WHERE i.status <> 'removed' GROUP BY c.id, c.name, p.services_disk_mb HAVING sum(i.disk_mb) * 100 >= p.services_disk_mb::bigint * $1`, [DISK_ALERT_PCT])).rows;
    for (const f of full) {
      // At most one alert per customer per day.
      const first = (await db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=EXCLUDED.last_run
        WHERE scheduler_runs.last_run < $2::timestamptz - interval '24 hours' RETURNING job`, [`services-disk:${f.id}`, now.toISOString()])).rows.length;
      if (!first) continue;
      for (const to of await envRecipients(db, f.id)) await queueMail(db, to, 'services.disk_quota', { client: f.name, used: f.used, limit: f.max, pct: Math.round((f.used / f.max) * 100) });
      await audit(db, { clientId: f.id, action: 'service_instance.disk_alert', details: { usedMb: f.used, limitMb: f.max } });
    }
  };

  /**
   * One change of a service at a time: whoever gets it from its known status to "deploying" goes on, the others are
   * refused. Two of them together could leave its containers on one address and the record on another. The new address
   * is written in the same step. release puts everything back when the agent refused.
   */
  async function reserve(q: Queryable, row: any, domain: string | null = row.domain): Promise<boolean> {
    return (await q.query(`UPDATE service_instances SET status='deploying', last_job=NULL, domain=$3, updated_at=now() WHERE id=$1 AND status=$2 AND domain IS NOT DISTINCT FROM $4 AND ${APP_FREE} RETURNING id`, [row.id, row.status, domain, row.domain])).rows.length > 0;
  }
  const release = (row: any) => db.query(`UPDATE service_instances SET status=$2, last_job=$3, domain=$4, updated_at=now() WHERE id=$1 AND status='deploying' AND last_job IS NULL`, [row.id, row.status, row.last_job, row.domain]);
  const busy = () => new HttpError(409, t('Wait for the end of the installation'));

  /**
   * Starts or restarts a reserved service. Its containers keep the address they were created with: they are created again when it
   * changed since, when the last installation failed, or when they are not there (server rebuilt from a backup).
   */
  async function turnOn(row: any, action: 'start' | 'restart') {
    const current = (row.held_domains as string[]).join() === (row.domain ?? '');
    if (row.status === 'failed' || !current || !(await ctx.agent.engineSvcStatus(row.slug)).length) { await apply(row, row.template, values(row)); return; }
    await ctx.agent.engineSvcAction(row.slug, action);
    await db.query(`UPDATE service_instances SET status='running', updated_at=now() WHERE id=$1`, [row.id]);
  }

  const apply = (row: any, tpl: ServiceTemplate, vals: Record<string, string>) => applyService(ctx, row, tpl, vals);

  async function checkDomain(domain: string, exceptId: number | null) {
    if (!DOMAIN.test(domain)) throw new HttpError(422, t('Invalid domain name'));
    await assertDomainsFree(db, ctx.cfg.publicUrl, [domain], { serviceId: exceptId });
  }

  /** Connects an environment: checks the scope, picks the alias and the variables, writes them, joins the network (live). */
  async function connectEnvironment(a: Actor, row: any, env: any, o: { alias?: string; prefix?: string; redeploy: boolean; live: boolean }) {
    // live: the service runs, its network is joined now. Otherwise it is being installed: it joins by itself, and the site is redeployed after.
    if (row.scope === 'environment' && row.environment_id !== env.id) throw new HttpError(422, t('This service is private to another site: share it first'));
    if (row.scope === 'client' && env.client_id !== row.client_id) throw new HttpError(422, t('This site belongs to another client'));
    if (row.scope === 'server') {
      if (!row.shared_clients.includes(env.client_id)) throw new HttpError(422, t('This service is not open to the account of this site: add it to the accounts first'));
      if (sharesLogin(row.template) && (await connectionsOf(row.id)).some((c: any) => c.client_id !== env.client_id)) throw new HttpError(409, t('This service has a single password, already used by another customer: they would read each other\'s data. Install one for each customer.'));
    }
    const e2 = (await db.query(`SELECT server_id, env_vars FROM environments WHERE id=$1`, [env.id])).rows[0];
    if (e2.server_id !== row.server_id) throw new HttpError(422, t('This site is on another server: the private network only links services and sites of the same server'));
    if ((await db.query(`SELECT 1 FROM service_connections WHERE instance_id=$1 AND environment_id=$2`, [row.id, env.id])).rows.length) throw new HttpError(409, t('This site is already connected to this service'));

    const tpl = row.template as ServiceTemplate;
    const base = o.alias ?? slugify(row.template_id ?? row.name).slice(0, 30);
    const taken = new Set<string>((await db.query(`SELECT alias FROM service_connections WHERE environment_id=$1`, [env.id])).rows.map((r: any) => r.alias));
    let alias = base;
    for (let i = 2; taken.has(alias) || aliasReserved(alias); i++) {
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
      catch (e) { throw new HttpError(409, engineError(e).message); }
    }
    const cid = await db.tx(async (q) => {
      const r = await q.query(`INSERT INTO service_connections (instance_id, environment_id, alias, env_keys, created_by, pending_redeploy, env_sums) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [row.id, env.id, alias, JSON.stringify(Object.keys(vars)), a.id, o.redeploy && !o.live, JSON.stringify(sumsOf(vars))]);
      await q.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify(vars)]);
      return r.rows[0].id as number;
    });
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'service_instance.connected', details: { slug: row.slug, alias, variables: Object.keys(vars) } });
    let deploymentId: number | null = null;
    if (o.redeploy && o.live) {
      try { deploymentId = (await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id, commitMessage: t('Service {name} connected ({vars})', { name: row.name, vars: Object.keys(vars).join(', ') }) })).id; }
      catch (e) { // refused: nothing of the connection stays behind, its password included
        await disconnect(a, row, { id: cid, environment_id: env.id, env_slug: env.slug, alias, env_keys: Object.keys(vars), client_id: env.client_id }, false);
        throw e;
      }
    }
    return { alias, variables: Object.keys(vars), deploymentId };
  }

  async function disconnect(a: Actor, row: any, c: any, redeploy: boolean) {
    const tpl = row.template as ServiceTemplate;
    const container = tpl.provides?.container ?? tpl.web?.container ?? tpl.containers.at(-1)!.name;
    try { await ctx.agent.engineSvcConnect(row.slug, { envSlug: c.env_slug, container, alias: c.alias }, false); } catch { /* already gone */ }
    const sums = ((await db.query(`DELETE FROM service_connections WHERE id=$1 RETURNING env_sums`, [c.id])).rows[0]?.env_sums ?? {}) as Record<string, string>;
    // A variable its owner has since given another value is theirs now.
    const now = sumsOf((await db.query(`SELECT env_vars FROM environments WHERE id=$1`, [c.environment_id])).rows[0]?.env_vars ?? {});
    const keys = ((c.env_keys ?? []) as string[]).filter((k) => !sums[k] || sums[k] === now[k]);
    if (keys.length) await db.query(`UPDATE environments SET env_vars = env_vars - $2::text[] WHERE id=$1`, [c.environment_id, keys]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: c.client_id ?? undefined, environmentId: c.environment_id, action: 'service_instance.disconnected', details: { slug: row.slug, alias: c.alias } });
    if (!redeploy) return null;
    return (await createDeployment(ctx, c.environment_id, { trigger: 'config', authorId: a.id, commitMessage: t('Service {name} disconnected', { name: row.name }) })).id;
  }

  const view = (row: any, a: Actor, conns: any[], reach: { sites: Set<number> } | null = null) => {
    const tpl = row.template as ServiceTemplate;
    const manage = canManage(a, row);
    let shown: { key: string; label: string; value: string }[] = [];
    if (manage) {
      const v = values(row);
      shown = (tpl.variables ?? []).filter((x) => x.show).map((x) => ({ key: x.key, label: x.label ?? x.key, value: v[x.key] ?? '' }));
    }
    return {
      id: row.id, slug: row.slug, name: row.name, source: row.source, template_id: row.template_id, status: row.status, last_error: manage ? row.last_error : null,
      moved: appLocked(row.moved) ? { state: row.moved.state, message: lockedMessage(row.moved) } : null, domain: row.domain, url: row.domain ? `https://${row.domain}` : null, client_id: row.client_id, client_name: row.client_name,
      scope: row.scope, environment_id: row.environment_id, environment_label: row.environment_id ? `${row.env_site_name} · ${row.env_name}` : null,
      server_id: row.server_id, server_name: row.server_name, created_at: row.created_at,
      containers: tpl.containers.map((c) => ({ name: c.name, image: c.image, memory_mb: c.memory_mb ?? 256 })),
      ...(manage ? { disk_mb: row.disk_mb, suspended: row.suspended } : {}), ...(isStaff(a) ? { shared_clients: row.shared_clients } : {}),
      memory_mb: memoryOf(tpl), web: tpl.web ?? null, connectable: true, notes: tpl.notes ?? null, can_manage: manage,
      secrets: shown, connections: conns.filter((c) => (c.client_id === a.clientId && (!reach || reach.sites.has(c.site_id))) || (isStaff(a) ? !c.client_private : manage)).map((c) => ({ id: c.id, environment_id: c.environment_id, env_name: c.env_name, site_id: c.site_id, site_name: c.site_name, alias: c.alias, variables: c.env_keys })),
    };
  };

  // ---- catalogue
  app.get('/api/service-catalog', async (req) => {
    const a = me(req);
    const staff = isStaff(a);
    const { entries, errors } = await loadCatalog();
    const policy = await catalogPolicyFor(db, staff ? null : a.clientId);
    const planned = staff || (!!a.clientId && !(await disabledFeatures(db as any, a.clientId)).includes('services'));
    return {
      planned, // the plan lets this customer add services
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
        installable: av === 'ok' && planned,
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
    if (!isStaff(a)) { params.push(a.clientId ?? 0); where += ` AND (i.client_id=$${params.length} OR (i.scope='server' AND $${params.length} = ANY(i.shared_clients)))`; }
    else {
      where += ` AND ${notPrivateSql('i.client_id')}`;
      if (q.client_id) { params.push(q.client_id); where += ` AND i.client_id=$${params.length}`; }
    }
    const rows = (await db.query(`${SELECT} WHERE ${where} ORDER BY i.id DESC`, params)).rows;
    const out = [];
    const reach = await reachOf(a);
    for (const r of rows) { if (reach && !reach.services.has(r.id)) continue; const row = await refresh(r); out.push(view(row, a, await connectionsOf(row.id), reach)); }
    return { services: out, available: supported() };
  });

  /** Servers a service can go on: any active server for the team, the client's own servers (or the main one) for a client. */
  app.get('/api/services/targets', async (req) => {
    const a = me(req);
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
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
      : isStaff(a) && q.server_id ? (await db.query(`SELECT e.id, e.name, e.slug, e.server_id, si.name AS site_name, si.client_id FROM environments e JOIN sites si ON si.id=e.site_id WHERE e.server_id=$1 AND ${notPrivateSql('si.client_id')} ORDER BY si.name, e.id`, [q.server_id])).rows : [];
    return { clients, servers, environments };
  });

  app.get('/api/services/:id', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), false));
    let status: { name: string; state: string; restarts: number }[] = [];
    try { status = await ctx.agent.engineSvcStatus(row.slug); } catch { /* agent unreachable */ }
    return { ...view(row, a, await connectionsOf(row.id), await reachOf(a)), runtime: status };
  });

  app.get('/api/services/:id/job', async (req) => {
    const a = me(req);
    // The installation log can show addresses and settings of the service: its managers only.
    const row = await load(a, id.parse((req.params as any).id), true, true);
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
      connect_environment_id: id.optional(), scope: z.enum(['environment', 'client', 'server']).optional(),
      /** scope server: the customer accounts that see it. */
      client_ids: z.array(id).max(5000).default([]),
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
      await assertNotPrivateForStaff(db, a, clientId);
      if (connectEnv && connectEnv.client_id !== clientId) throw new HttpError(422, t('This site belongs to another client'));
      const client = (await db.query(`SELECT id, status FROM clients WHERE id=$1`, [clientId])).rows[0];
      if (!client) throw notFound('Client');
      if (client.status !== 'active') throw new HttpError(409, t('This client is suspended: no new service'));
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

    let vals: Record<string, string>;
    try { vals = resolveVariables(tpl, b.variables); } catch (e) { throw new HttpError(422, (e as Error).message); }
    const slug = `svc-${slugify(name)}-${randomBytes(3).toString('hex')}`;
    const shared = scope === 'server' ? await knownClients(b.client_ids) : [];
    const row = await db.tx(async (q) => {
      await assertWithinPlan(q, a, clientId, tpl, null);
      return (await q.query(`INSERT INTO service_instances (slug, client_id, server_id, name, source, template_id, template, values_enc, domain, created_by, scope, environment_id, shared_clients)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`, [slug, clientId, serverId, name, source, templateId, JSON.stringify(tpl), encryptSecret(ctx.cfg.appKey, JSON.stringify(vals)), domain, a.id, scope, scope === 'environment' ? connectEnv.id : null, shared])).rows[0];
    });
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: clientId ?? undefined, action: 'service_instance.created', details: { slug, source, template: templateId, domain, scope } });
    // The site is connected at once: the first apply joins its network, the site is redeployed once the service runs.
    let connection: { alias: string; variables: string[] } | null = null;
    if (connectEnv) {
      try { connection = await connectEnvironment(a, row, connectEnv, { live: false, redeploy: true }); }
      catch (e) { await db.query(`DELETE FROM service_instances WHERE id=$1`, [row.id]); throw e; }
    }
    try { await apply(row, tpl, vals); }
    catch (e) {
      const err = engineError(e);
      // The answer may be all that was lost, the installation going on: it is undone before the record goes, or the
      // record stays, with its address. An agent that does not know the services has started nothing.
      if (!/unknown method/.test((e as Error).message)) {
        try { await ctx.agent.engineSvcAction(row.slug, 'purge'); }
        catch { await db.query(`UPDATE service_instances SET status='failed', last_error=$2, updated_at=now() WHERE id=$1`, [row.id, err.message]); throw err; }
      }
      // Nothing is left, the site's variables included.
      for (const c of await connectionsOf(row.id)) await disconnect(a, row, c, false);
      await db.query(`DELETE FROM service_instances WHERE id=$1`, [row.id]);
      throw err;
    }
    return { id: row.id, slug, status: 'deploying', scope, connection };
  });

  app.post('/api/services/:id/actions', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), true));
    const b = z.object({ action: z.enum(['start', 'stop', 'restart', 'redeploy']) }).parse(req.body);
    if (row.status === 'deploying') throw busy();
    if (b.action !== 'stop' && row.client_id && (await db.query(`SELECT status FROM clients WHERE id=$1`, [row.client_id])).rows[0].status !== 'active') throw new HttpError(409, t('This client is suspended: no new service'));
    // Reserved in the same step as the plan is checked: another start at the same moment counts it.
    await db.tx(async (q) => {
      if (b.action !== 'stop') await assertWithinPlan(q, a, row.client_id, row.template, row.id);
      if (!(await reserve(q, row))) throw busy();
    });
    try {
      if (b.action === 'redeploy') await apply(row, row.template, values(row));
      else if (b.action === 'stop') {
        await ctx.agent.engineSvcAction(row.slug, 'stop');
        await db.query(`UPDATE service_instances SET status='stopped', updated_at=now() WHERE id=$1`, [row.id]);
      } else await turnOn(row, b.action);
    } catch (e) {
      await release(row);
      throw engineError(e);
    }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id ?? undefined, action: `service_instance.${b.action}`, details: { slug: row.slug } });
    return { ok: true };
  });

  app.get('/api/services/:id/logs', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true, true);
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
    if (row.status === 'deploying') throw busy();
    const domain = b.domain ? normalizeDomain(b.domain) : null;
    if (domain && !tpl.web) throw new HttpError(422, t('This service has no web interface: it cannot have a domain'));
    if (!domain && tpl.web?.domain === 'required') throw new HttpError(422, t('This service needs a domain'));
    if (domain) await checkDomain(domain, row.id);
    // The address can be inside the service's own variables ({{url}}): the containers are recreated.
    // A stopped one takes it at its next start (turnOn); its former address stays its own until then.
    if (!(await reserve(db, row, domain))) throw busy();
    try {
      if (row.status === 'stopped') await release({ ...row, domain });
      else await apply({ ...row, domain }, tpl, values(row));
    } catch (e) { await release(row); throw engineError(e); }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id ?? undefined, action: 'service_instance.domain', details: { slug: row.slug, domain } });
    return { ok: true, domain };
  });

  // ---- connections to a site (private network)
  app.post('/api/services/:id/connections', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), false));
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    const b = z.object({ environment_id: id, alias: z.string().regex(ALIAS).optional(), prefix: z.string().max(30).optional(), redeploy: z.boolean().default(true) }).parse(req.body);
    if (appLocked(row.moved)) throw new HttpError(409, lockedMessage(row.moved));
    const env = await envFor(db, a, b.environment_id, 'settings');
    if (row.status === 'deploying' || row.status === 'failed') throw new HttpError(409, t('The service must be installed first'));
    // Not while its containers are being created again: they would join the sites of the list read before.
    if (!(await reserve(db, row))) throw busy();
    try { return await connectEnvironment(a, row, env, { alias: b.alias, prefix: b.prefix, redeploy: b.redeploy, live: true }); }
    finally { await release(row); }
  });

  app.delete('/api/services/:id/connections/:cid', async (req) => {
    const a = me(req);
    const row = await refresh(await load(a, id.parse((req.params as any).id), false));
    const c = (await db.query(`SELECT sc.*, e.slug AS env_slug, si.client_id FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id WHERE sc.id=$1 AND sc.instance_id=$2`, [id.parse((req.params as any).cid), row.id])).rows[0];
    if (!c) throw notFound('Connexion');
    if (appLocked(row.moved)) throw new HttpError(409, lockedMessage(row.moved));
    await envFor(db, a, c.environment_id, 'settings');
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    if (row.scope === 'environment') throw new HttpError(409, t('This service is private to this site: remove it, or share it first'));
    if (row.status === 'deploying' || !(await reserve(db, row))) throw busy();
    try { return { ok: true, deploymentId: await disconnect(a, row, c, true) }; }
    finally { await release(row); }
  });

  const knownClients = async (ids: number[]) => (await db.query(`SELECT id FROM clients WHERE id = ANY($1::int[]) ORDER BY id`, [ids])).rows.map((r: any) => r.id as number);
  /** The customer accounts a service of the whole server is shown to. */
  app.put('/api/services/:id/clients', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true);
    if (!isStaff(a)) throw forbidden();
    if (row.scope !== 'server') throw new HttpError(409, t('This service is not open to the whole server'));
    const ids = await knownClients(z.object({ client_ids: z.array(id).max(5000) }).parse(req.body).client_ids);
    const used = (await connectionsOf(row.id)).filter((c: any) => !ids.includes(c.client_id));
    if (used.length) throw new HttpError(409, t('{site} is still connected to it: disconnect it first', { site: used[0].client_private ? t('A site of a private customer') : used[0].site_name }));
    await db.query(`UPDATE service_instances SET shared_clients=$2, updated_at=now() WHERE id=$1`, [row.id, ids]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'service_instance.clients', details: { slug: row.slug, clients: ids } });
    return { ok: true, client_ids: ids };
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
    // Opened to the whole server: shown to the customer who had it, to nobody else until the team says so.
    await db.query(`UPDATE service_instances SET scope=$2, client_id=$3, environment_id=$4, shared_clients=$5, updated_at=now() WHERE id=$1`, [row.id, b.scope, clientId, envId, b.scope === 'server' && row.client_id ? [row.client_id] : []]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: clientId ?? row.client_id ?? undefined, action: 'service_instance.scope', details: { slug: row.slug, from: row.scope, to: b.scope } });
    return { ok: true, scope: b.scope };
  });

  /** The resources of one environment, as in Coolify: its private ones, the shared ones it uses, and what it could connect. */
  app.get('/api/environments/:id/resources', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'view');
    const serverId = (await db.query(`SELECT server_id FROM environments WHERE id=$1`, [env.id])).rows[0].server_id;
    const rows = (await db.query(`${SELECT} WHERE i.status <> 'removed' AND i.server_id=$1 AND (i.environment_id=$2 OR i.client_id=$3 OR (i.scope='server' AND $3 = ANY(i.shared_clients))
      OR i.id IN (SELECT instance_id FROM service_connections WHERE environment_id=$2)) ORDER BY i.id`, [serverId, env.id, env.client_id])).rows;
    const reach = await reachOf(a);
    const attached = []; const available = [];
    for (const r of rows) {
      const row = await refresh(r);
      const conns = await connectionsOf(row.id);
      const mine = conns.find((c: any) => c.environment_id === env.id);
      const v = { ...view(row, a, conns, reach), here: mine ? { connection_id: mine.id, alias: mine.alias, variables: mine.env_keys } : null };
      if (mine || row.environment_id === env.id) attached.push(v);
      else if (row.scope !== 'environment' && !reach) available.push(v);
    }
    return { available_engine: supported(), server_id: serverId, client_id: env.client_id, attached, available };
  });

  app.delete('/api/services/:id', async (req) => {
    const a = me(req);
    const row = await load(a, id.parse((req.params as any).id), true, true);
    // Between two servers: not while something is being copied, closed or put in service.
    if (row.moved?.state === 'closing' || (await db.query(`SELECT 1 FROM move_services WHERE instance_id=$1 AND status IN ('queued','copying','waiting','switching')`, [row.id])).rows.length) throw new HttpError(409, t('This application is being transferred: wait until it is over, or stop the copy first'));
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== row.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: row.name }));
    const conns = (await db.query(`SELECT sc.*, e.slug AS env_slug, si.client_id FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites si ON si.id=e.site_id WHERE sc.instance_id=$1`, [row.id])).rows;
    // A private service goes with its site's variables; a shared one first needs its sites disconnected.
    if (conns.length && row.scope !== 'environment') throw new HttpError(409, t('Disconnect the sites first: they would lose their variables'));
    // Containers first (an installation under way is stopped): nothing the panel no longer knows is left running.
    // Not while another request is about to ask the server for something: it would create them again afterwards.
    if (!(await db.query(`UPDATE service_instances SET status='deploying', last_job=NULL, updated_at=now() WHERE id=$1 AND (status <> 'deploying' OR last_job IS NOT NULL) RETURNING id`, [row.id])).rows.length) throw busy();
    try {
      await ctx.agent.engineSvcAction(row.slug, 'purge');
      if (row.moved) {
        await ctx.agent.engineSvcRoutes(row.slug, [], { labels: {}, chain: [] });
        await ctx.agent.engineCert(row.slug, []).catch(() => undefined); // none without Navirack's own proxy
      }
      // A site that never received the variables has nothing to be redeployed for.
      for (const c of conns) {
        // Deployments refused for now (frozen after an incident): the service is gone all the same, the next one takes the change.
        try { await disconnect(a, row, c, !c.pending_redeploy && !row.moved); } catch (e) { if (!(e instanceof HttpError)) throw e; }
      }
    } catch (e) {
      const err = e instanceof HttpError ? e : engineError(e);
      await db.query(`UPDATE service_instances SET status='failed', last_error=$2, updated_at=now() WHERE id=$1`, [row.id, err.message]);
      throw err;
    }
    await db.query(`DELETE FROM service_instances WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: row.client_id ?? undefined, action: 'service_instance.deleted', details: { slug: row.slug } });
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
/** Before a site changes customer: the services it shares stay with the previous one. Its private ones follow it. */
export async function assertNoSharedService(ctx: Ctx, siteId: number) {
  const names = (await ctx.db.query(`SELECT DISTINCT i.name FROM service_connections sc JOIN service_instances i ON i.id=sc.instance_id JOIN environments e ON e.id=sc.environment_id WHERE e.site_id=$1 AND i.scope <> 'environment' ORDER BY i.name`, [siteId])).rows.map((r: any) => r.name);
  if (names.length) throw new HttpError(409, t('This site is connected to shared services ({names}): disconnect it first', { names: names.join(', ') }));
}
export async function unplugServices(ctx: Ctx, envId: number, envSlug: string) {
  const rows = (await ctx.db.query(`SELECT sc.alias, i.slug, i.template FROM service_connections sc JOIN service_instances i ON i.id=sc.instance_id WHERE sc.environment_id=$1`, [envId])).rows;
  for (const r of rows as { alias: string; slug: string; template: ServiceTemplate }[]) {
    const container = r.template.provides?.container ?? r.template.web?.container ?? r.template.containers.at(-1)!.name;
    try { await ctx.agent.engineSvcConnect(r.slug, { envSlug, container, alias: r.alias }, false); } catch { /* already gone */ }
  }
}
