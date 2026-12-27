/**
 * Root terminal of a server, from the panel: browser ⇄ WebSocket ⇄ panel ⇄ agent (local socket, or join
 * mode's signed calls). Superadmin only; the server's owner can switch it off on the server itself.
 * What the terminal shows is recorded (gzip, first 4 MB) with who, from where and how long.
 */
import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { HostAgent } from '../agent-host.js';
import type { Agent } from '../agent.js';
import { sessionCookie } from '../services/auth.js';
import { terminalActor } from '../services/terminal.js';
import { relayAgentTerminal } from '../services/agent-terminal.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const TRANSCRIPT_MAX = 4 * 1024 * 1024;
const MAX_OPEN = 2;

function requireSuperadmin(a: Actor) { if (a.role !== 'superadmin') throw new HttpError(403, t('Reserved for the platform owner')); }

export function registerServerTerminal(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const agentOf = (s: { id: number; name: string; is_local: boolean }): Agent =>
    s.is_local ? ctx.agent : HostAgent.over((m, args, tm) => ctx.hub.call(s.id, s.name, m, args, tm));

  app.post('/api/servers/:id/terminal', async (req) => {
    const a = me(req); requireSuperadmin(a);
    if (a.token) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    const s = (await db.query(`SELECT id, name, is_local, status FROM servers WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!s) throw notFound(t('Server'));
    if (!s.is_local && !ctx.hub.online(s.id)) throw new HttpError(409, t("This server's agent is not connected"));
    const open = (await db.query(`SELECT count(*)::int AS n FROM host_terminal_sessions WHERE user_id=$1 AND status IN ('pending','open') AND created_at > now() - interval '8 hours'`, [a.id])).rows[0].n;
    if (open >= MAX_OPEN) throw new HttpError(429, t('{value} root terminals open at most: close one first', { value: MAX_OPEN }));
    const allowed = await agentOf(s).termCall('termAllowed', {}, 30_000).catch(() => null);
    if (allowed && allowed.allowed === false) throw new HttpError(423, t('The root terminal is switched off on this server by its owner'));
    const sid = randomBytes(24).toString('base64url');
    await db.query(`INSERT INTO host_terminal_sessions (id, server_id, user_id, ip) VALUES ($1,$2,$3,$4)`, [sid, s.id, a.id, a.ip]);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.terminal_opened', details: { server: s.name, session: sid } });
    return { id: sid };
  });

  app.get('/api/servers/:id/terminal/sessions', async (req) => {
    const a = me(req); requireSuperadmin(a);
    return (await db.query(`SELECT CASE WHEN h.status='pending' THEN NULL ELSE h.id END AS id, h.status, h.ip, h.created_at, h.opened_at, h.closed_at, h.bytes_in, h.bytes_out, h.close_reason, h.transcript_truncated,
                                   h.transcript IS NOT NULL AS has_transcript, u.name AS user_name
                              FROM host_terminal_sessions h LEFT JOIN users u ON u.id=h.user_id WHERE h.server_id=$1 ORDER BY h.created_at DESC LIMIT 50`,
      [id.parse((req.params as any).id)])).rows;
  });

  app.get('/api/servers/:id/terminal/sessions/:sid/transcript', async (req, reply) => {
    const a = me(req); requireSuperadmin(a);
    const r = (await db.query(`SELECT transcript, created_at FROM host_terminal_sessions WHERE server_id=$1 AND id=$2`, [id.parse((req.params as any).id), String((req.params as any).sid)])).rows[0];
    if (!r?.transcript) throw notFound(t('Recording'));
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.terminal_transcript_read', details: { session: (req.params as any).sid } });
    return reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="terminal-${String((req.params as any).sid).slice(0, 8)}.txt"`).send(gunzipSync(r.transcript));
  });

  app.get('/api/server-terminal/:sid', { websocket: true }, (socket, req) => {
    const sid = String((req.params as any).sid);
    const fail = (msg: string) => { try { socket.send(JSON.stringify({ t: 'error', message: msg })); } catch { /* closed */ } socket.close(1008, 'refused'); };
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return fail(t('Origin refused'));
    if (!req.actor || req.actor.role !== 'superadmin') return fail(t('Reserved for the platform owner'));
    if (req.actor.token) return fail(t('Action reserved for a session opened in the panel'));
    const actor = req.actor;
    void (async () => {
      const row = (await db.query(`SELECT h.*, s.name AS server_name, s.is_local FROM host_terminal_sessions h JOIN servers s ON s.id=h.server_id WHERE h.id=$1`, [sid])).rows[0];
      if (!row || row.user_id !== actor.id || row.status !== 'pending') return fail(t('Unknown or already used terminal session'));
      const agent = agentOf({ id: row.server_id, name: row.server_name, is_local: row.is_local });
      const chunks: Buffer[] = []; let kept = 0, truncated = false;
      await relayAgentTerminal(socket, {
        agent, session: sid, fail, open: { method: 'termOpen' },
        stillAllowed: async () => {
          const now = await terminalActor(db, sessionCookie(req.cookies), req.ip, actor.id);
          return typeof now === 'string' ? now : now.role === 'superadmin' ? null : t('Reserved for the platform owner');
        },
        onOpen: () => db.query(`UPDATE host_terminal_sessions SET status='open', opened_at=now() WHERE id=$1`, [sid]),
        onOutput: (b) => {
          if (kept < TRANSCRIPT_MAX) { const part = b.subarray(0, TRANSCRIPT_MAX - kept); chunks.push(part); kept += part.length; if (part.length < b.length) truncated = true; } else truncated = true;
        },
        onClose: async (reason, bytesIn, bytesOut) => {
          await db.query(`UPDATE host_terminal_sessions SET status='closed', closed_at=now(), bytes_in=$2, bytes_out=$3, close_reason=$4, transcript=$5, transcript_truncated=$6 WHERE id=$1`,
            [sid, bytesIn, bytesOut, reason, chunks.length ? gzipSync(Buffer.concat(chunks)) : null, truncated]);
          await audit(db, { actorId: actor.id, ip: actor.ip, action: 'server.terminal_closed', details: { server: row.server_name, session: sid, reason, bytes_in: bytesIn, bytes_out: bytesOut } });
        },
      });
    })().catch((e) => fail((e as Error).message));
  });
}
