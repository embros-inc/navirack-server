import type { Ctx } from '../app-context.js';
import type { Agent, SecurityToolAction, SecurityToolId } from '../agent.js';
import { HostAgent } from '../agent-host.js';
import { audit } from '../lib/core.js';
import { t } from '../lib/i18n.js';

export interface ServerRef { id: number; name: string; is_local: boolean }

/** The agent of one server: the local one for the panel's host, else through the agent hub. */
export function agentOfServer(ctx: Ctx, s: ServerRef): Agent {
  return s.is_local ? ctx.agent : HostAgent.over((m, args, tm) => ctx.hub.call(s.id, s.name, m, args, tm));
}

/** Runs one queued install/remove/switch of a security tool on its server. */
export async function runSecurityToolOperation(ctx: Ctx, op: { id: number; requested_by: number | null; payload: { serverId: number; tool: SecurityToolId; action: SecurityToolAction } }) {
  const { serverId, tool, action } = op.payload;
  const s = (await ctx.db.query(`SELECT id, name, is_local FROM servers WHERE id=$1`, [serverId])).rows[0] as ServerRef | undefined;
  if (!s) throw new Error(t('server removed'));
  if (!s.is_local && !ctx.hub.online(s.id)) throw new Error(t("This server's agent is not connected"));
  const r = await agentOfServer(ctx, s).securityToolAction(tool, action);
  await ctx.db.query(`UPDATE operations SET payload = payload || $2::jsonb WHERE id=$1`, [op.id, JSON.stringify({ result: r.tool, log: r.log })]);
  await audit(ctx.db, { actorId: op.requested_by, action: `server.security_tool.${action}`, details: { server: s.name, tool } });
}
