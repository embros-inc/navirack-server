import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { SECURITY_TOOLS } from '../agent.js';
import { nudgeWorker } from '../services/operations.js';
import { agentOfServer } from '../services/security-tools.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

/** Security tools of each server: state for the staff, install/remove/switch for the platform owner. */
export function registerSecurityTools(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const serverOf = async (req: FastifyRequest) => {
    const s = (await db.query(`SELECT id, name, is_local FROM servers WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!s) throw notFound(t('Server'));
    return s;
  };
  const opsOf = async (serverId: number) => (await db.query(
    `SELECT id, status, error, payload->>'tool' AS tool, payload->>'action' AS action, created_at, finished_at FROM operations
      WHERE kind='security-tool' AND (payload->>'serverId')::int = $1 ORDER BY id DESC LIMIT 20`, [serverId])).rows;

  app.get('/api/servers/:id/security-tools', async (req) => {
    requireStaff(me(req));
    const s = await serverOf(req);
    const operations = await opsOf(s.id);
    if (!s.is_local && !ctx.hub.online(s.id)) return { available: false, tools: [], operations, error: t("This server's agent is not connected") };
    try {
      return { available: true, tools: await agentOfServer(ctx, s).securityTools(), operations, error: null };
    } catch (e) {
      return { available: false, tools: [], operations, error: (e as Error).message };
    }
  });

  app.post('/api/servers/:id/security-tools/:tool', async (req) => {
    const a = me(req);
    if (a.role !== 'superadmin') throw new HttpError(403, t('Reserved for the platform owner'));
    const s = await serverOf(req);
    const tool = z.enum(SECURITY_TOOLS).parse((req.params as any).tool);
    const { action } = z.object({ action: z.enum(['install', 'uninstall', 'enable', 'disable']) }).parse(req.body ?? {});
    if (!s.is_local && !ctx.hub.online(s.id)) throw new HttpError(409, t("This server's agent is not connected"));
    const busy = (await db.query(`SELECT 1 FROM operations WHERE kind='security-tool' AND status IN ('queued','running') AND (payload->>'serverId')::int=$1 AND payload->>'tool'=$2`, [s.id, tool])).rows.length;
    if (busy) throw new HttpError(409, t('A change of this tool is already under way on this server'));
    const op = (await db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'security-tool',$1,$2) RETURNING id`,
      [JSON.stringify({ serverId: s.id, tool, action }), a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'server.security_tool_requested', details: { server: s.name, tool, action } });
    nudgeWorker();
    return { operationId: op.id };
  });
}
