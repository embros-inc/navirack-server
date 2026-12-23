/**
 * Databases next to an environment, created by the engine on the environment's server without public port:
 * native engine, a container on the environment's private network; Coolify connector, a one-click resource
 * in the client's project. Their address goes into a variable of the environment
 * (REDIS_URL, DATABASE_URL) and the environment is redeployed. Only the environment it was created for
 * gets its address.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, HttpError, notFound, randomPassword } from '../lib/core.js';
import { createDeployment } from '../services/operations.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
export const SERVICE_KINDS = {
  redis: { label: 'Redis (Valkey)', envVar: 'REDIS_URL', memoryMb: 128, url: (h: string, pw: string) => `redis://default:${encodeURIComponent(pw)}@${h}:6379/0` },
  postgresql: { label: 'PostgreSQL', envVar: 'DATABASE_URL', memoryMb: 256, url: (h: string, pw: string) => `postgres://app:${encodeURIComponent(pw)}@${h}:5432/app` },
} as const;
const KINDS = SERVICE_KINDS;

export function registerServices(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/environments/:id/services', async (req) => {
    const env = await envFor(db, me(req), id.parse((req.params as any).id), 'view');
    const rows = (await db.query(`SELECT id, kind, env_var, created_at FROM coolify_services WHERE environment_id=$1 ORDER BY id`, [env.id])).rows;
    return { services: rows.map((r: any) => ({ ...r, label: KINDS[r.kind as keyof typeof KINDS].label })), available: !!ctx.orch.createDatabase,
      kinds: Object.entries(KINDS).map(([k, v]) => ({ kind: k, label: v.label, envVar: v.envVar })) };
  });

  app.post('/api/environments/:id/services', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'settings');
    const b = z.object({ kind: z.enum(['redis', 'postgresql']) }).parse(req.body);
    if (!ctx.orch.createDatabase) throw new HttpError(501, t('The engine cannot create databases'));
    if (!env.project_ref) throw new HttpError(409, t('Deploy the environment once before adding a database'));
    if ((await db.query(`SELECT 1 FROM coolify_services WHERE environment_id=$1 AND kind=$2`, [env.id, b.kind])).rows.length) throw new HttpError(409, t('This environment already has this database'));
    const k = KINDS[b.kind];
    const vars = (await db.query(`SELECT env_vars, server_id FROM environments WHERE id=$1`, [env.id])).rows[0];
    if (vars.env_vars?.[k.envVar]) throw new HttpError(409, t('The variable {envVar} already exists: remove it first', { envVar: k.envVar }));
    const server = vars.server_id ? (await db.query(`SELECT orchestrator_ref, destination_ref FROM servers WHERE id=$1`, [vars.server_id])).rows[0] : null;
    const password = randomPassword(32);
    let created: { ref: string; host: string };
    try {
      created = await ctx.orch.createDatabase({ kind: b.kind, projectRef: env.project_ref, serverRef: server?.orchestrator_ref ?? null, destinationRef: server?.destination_ref ?? null,
        name: `navirack-${env.slug}-${b.kind}`.slice(0, 60), password, memoryMb: k.memoryMb, environmentSlug: env.slug });
    } catch (e) { throw new HttpError(502, (e as Error).message); }
    await db.query(`INSERT INTO coolify_services (environment_id, kind, orchestrator_ref, env_var, created_by) VALUES ($1,$2,$3,$4,$5)`, [env.id, b.kind, created.ref, k.envVar, a.id]);
    await db.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify({ [k.envVar]: k.url(created.host, password) })]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'service.created', details: { kind: b.kind, env_var: k.envVar } });
    const dep = await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id, commitMessage: t('{label} added ({envVar})', { label: k.label, envVar: k.envVar }) });
    return { kind: b.kind, env_var: k.envVar, deploymentId: dep.id };
  });

  app.delete('/api/environments/:id/services/:sid', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'settings');
    const s = (await db.query(`SELECT * FROM coolify_services WHERE id=$1 AND environment_id=$2`, [id.parse((req.params as any).sid), env.id])).rows[0];
    if (!s) throw notFound('Base');
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== s.env_var) throw new HttpError(422, t('Type “{env_var}” to confirm: the data of this database will be lost', { env_var: s.env_var }));
    try { await ctx.orch.removeDatabase?.(s.orchestrator_ref); } catch (e) { throw new HttpError(502, (e as Error).message); }
    await db.query(`DELETE FROM coolify_services WHERE id=$1`, [s.id]);
    await db.query(`UPDATE environments SET env_vars = env_vars - $2 WHERE id=$1`, [env.id, s.env_var]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'service.deleted', details: { kind: s.kind } });
    await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id, commitMessage: t('{kind} removed', { kind: s.kind }) });
    return { ok: true };
  });
}
