/** Capacity of each server, from the panel: read by staff, changed by the platform owner (lib/capacity.ts). */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { HostAgent } from '../agent-host.js';
import type { Agent } from '../agent.js';
import { capacitySettings, type CapacityStatus } from '../lib/capacity.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

/** The agent answers in English: its refusals are translated here. */
const AGENT_TEXT: [RegExp, string, string[]][] = [
  [/^proxy memory must be between (\d+) MB and the server's memory \((\d+) MB\)$/, "Proxy memory: between {min} MB and the server's memory ({max} MB)", ['min', 'max']],
  [/^proxy processors must be between 0\.1 and the server's processors \((\d+)\)$/, "Proxy processors: between 0.1 and those of the server ({max})", ['max']],
  [/^service memory must be between (\d+) MB and the server's memory \((\d+) MB\)$/, "Service memory: between {min} MB and the server's memory ({max} MB)", ['min', 'max']],
  [/^database memory must be between (\d+) MB and the server's memory \((\d+) MB\)$/, "Database memory: between {min} MB and the server's memory ({max} MB)", ['min', 'max']],
  [/^UDP port 443 is used by another program$/, 'HTTP/3 needs UDP port 443, which another program of this server uses (often a VPN). Nothing was changed.', []],
  [/^HTTP\/3 was turned off: .*$/, 'HTTP/3 was turned off: the web entrance does not start with it on this server. The sites answer normally.', []],
  [/^connection table nearly full: (\d+) of (\d+)$/, 'The table of connections is nearly full ({count} of {size}): raise "Connections followed by the server" before the sites stop answering', ['count', 'size']],
  [/^tracked connections must be between (\d+) and (\d+) .*$/, 'The connections followed by the server must be between {min} and {max}, a third of its memory', ['min', 'max']],
  [/^Coolify's proxy cuts uploads longer than 60 seconds$/, "Uploads longer than 60 seconds are cut by Coolify's proxy. In Coolify, open Servers > your server > Proxy, add this line under “command”, then restart the proxy: {line}", ['line']],
];
export function capacityText(msg: string): string {
  for (const [re, key, names] of AGENT_TEXT) {
    const m = re.exec(msg);
    if (m) return t(key, Object.fromEntries(names.map((n, i) => [n, n === 'line' ? "- '--entrypoints.https.transport.respondingTimeouts.readTimeout=30m'" : m[i + 1]])));
  }
  return t(msg);
}

export function registerCapacity(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const serverOf = async (req: FastifyRequest) => {
    const s = (await db.query(`SELECT id, name, is_local FROM servers WHERE id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!s) throw notFound(t('Server'));
    if (!s.is_local && !ctx.hub.online(s.id)) throw new HttpError(409, t("This server's agent is not connected"));
    const agent: Agent = s.is_local ? ctx.agent : HostAgent.over((m, args, tm) => ctx.hub.call(s.id, s.name, m, args, tm));
    return { s: s as { id: number; name: string; is_local: boolean }, agent };
  };
  const agentCall = async (f: () => Promise<CapacityStatus>) => {
    try {
      const r = await f();
      return { ...r, warnings: r.warnings.map(capacityText) };
    } catch (e) {
      const msg = (e as Error).message;
      if (/unknown method/.test(msg)) throw new HttpError(501, t("This server's agent is too old for this page: update it first"));
      throw new HttpError(422, capacityText(msg.replace(/^agent : /, '')));
    }
  };

  app.get('/api/servers/:id/capacity', async (req) => {
    requireStaff(me(req));
    const { agent } = await serverOf(req);
    return agentCall(() => agent.capacityStatus());
  });
  app.put('/api/servers/:id/capacity', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const settings = capacitySettings.parse(req.body);
    const { s, agent } = await serverOf(req);
    const r = await agentCall(() => agent.capacityApply(settings));
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.capacity_updated', details: { server: s.name, ...settings } });
    return r;
  });
}
