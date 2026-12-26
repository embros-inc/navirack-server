/**
 * Firewall of each server, from the panel or Navirack Cloud: ports open or closed, to anyone, to the internal
 * networks only or to chosen addresses (IPv4 and IPv6), blocked and trusted addresses. The rules live on the server
 * (the agent keeps them and loads them at boot); a change is applied for a short time and rolled back by the server
 * itself unless it is confirmed, so a mistake cannot lock anyone out. Reading: staff; changes: the platform owner.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { firewallConfig } from '../lib/firewall.js';
import { HostAgent } from '../agent-host.js';
import type { Agent } from '../agent.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

/** The agent answers in English; its firewall messages are translated here (fixed text, then text with values). */
const AGENT_TEXT: [RegExp, string, string[]][] = [
  [/^blocked addresses include (\S+), which is connected \(SSH or panel\): refused, it would cut your own access$/, 'blocked addresses include {ip}, which is connected (SSH or panel): refused, it would cut your own access', ['ip']],
  [/^rule (\d+) closes port (\d+) to everyone: refused, it carries SSH or the panel$/, 'rule {n} closes port {port} to everyone: refused, it carries SSH or the panel', ['n', 'port']],
  [/^rule (\d+) refuses (\S+) on port (\d+), which is connected \(SSH or panel\): refused$/, 'rule {n} refuses {ip} on port {port}, which is connected (SSH or panel): refused', ['n', 'ip', 'port']],
  [/^(.+) is active and can still block the ports opened here$/, '{value} is active and can still block the ports opened here', ['value']],
  [/^rules refused by nftables: (.*)$/s, 'rules refused by nftables: {value}', ['value']],
  [/^rule (\d+): (.*)$/, 'rule {n}: {value}', ['n', 'value']],
];
export function agentText(msg: string): string {
  for (const [re, key, names] of AGENT_TEXT) {
    const m = re.exec(msg);
    if (m) return t(key, Object.fromEntries(names.map((n, i) => [n, n === 'value' && key.startsWith('rule {n}') ? t(m[i + 1]) : m[i + 1]])));
  }
  return t(msg);
}

export function registerFirewall(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  const serverOf = async (req: FastifyRequest) => {
    const s = (await db.query(`SELECT id, name, is_local FROM servers WHERE id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!s) throw notFound(t('Server'));
    if (!s.is_local && !ctx.hub.online(s.id)) throw new HttpError(409, t("This server's agent is not connected"));
    const agent: Agent = s.is_local ? ctx.agent : HostAgent.over((m, args, tm) => ctx.hub.call(s.id, s.name, m, args, tm));
    return { s: s as { id: number; name: string; is_local: boolean }, agent };
  };
  /** The agent's own refusals (protected port, connected address…) are the user's to read; an old agent cannot do it. */
  const agentCall = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) {
      const msg = (e as Error).message;
      if (/unknown method/.test(msg)) throw new HttpError(501, t("This server's agent is too old for the firewall: update it first"));
      throw new HttpError(422, agentText(msg.replace(/^agent : /, '')));
    }
  };

  app.get('/api/servers/:id/firewall', async (req) => {
    requireStaff(me(req));
    const { s, agent } = await serverOf(req);
    return { server: { id: s.id, name: s.name, is_local: s.is_local }, ...(await agentCall(() => agent.firewallStatus())) };
  });

  app.put('/api/servers/:id/firewall', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = z.object({
      config: firewallConfig,
      timeout_s: z.number().int().min(30).max(900).default(120),
      take_over: z.boolean().default(false),
    }).parse(req.body);
    const { s, agent } = await serverOf(req);
    const r = await agentCall(() => agent.firewallApply(b.config, a.ip ?? '', b.timeout_s, b.take_over));
    await audit(db, { actorId: a.id, ip: a.ip, action: r.pending ? 'server.firewall_applied' : 'server.firewall_changed',
      details: { server: s.name, enabled: b.config.enabled, rules: b.config.rules.length, blocked: b.config.blocked.length, trusted: b.config.trusted.length, take_over: b.take_over, deadline: r.deadline || null } });
    return { ...r, warnings: r.warnings.map(agentText) };
  });

  app.post('/api/servers/:id/firewall/confirm', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9]{8,64}$/) }).parse(req.body);
    const { s, agent } = await serverOf(req);
    await agentCall(() => agent.firewallConfirm(token));
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.firewall_confirmed', details: { server: s.name } });
    return { ok: true };
  });

  app.post('/api/servers/:id/firewall/rollback', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { s, agent } = await serverOf(req);
    await agentCall(() => agent.firewallRollback());
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.firewall_rolled_back', details: { server: s.name } });
    return { ok: true };
  });
}
