/**
 * Web terminal per environment: browser ⇄ WebSocket ⇄ panel ⇄ agent of the site's server ⇄ container made from the
 * site's image (agent/siteterm.go). Nothing to configure, on any server. With an SSH gateway set (TERMINAL_SSH_HOST),
 * the panel goes through it instead, with a disposable key.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { checkGatewayHostKey, closeTerminalSession, createTerminalSession, openTerminalSession, IDLE_LIMIT_MS, maxOpenPerCustomer, MAX_DURATION_MS, MAX_OPEN_PER_USER, OPEN_SESSION, takePrivateKey, terminalActor } from '../services/terminal.js';
import { sessionCookie } from '../services/auth.js';
import { CHECK, recordEnd, relayAgentTerminal, stillAllowedCheck } from '../services/agent-terminal.js';
import { agentOfServer, type ServerRef } from '../services/security-tools.js';
import { PRIMARY_SERVER_JOIN } from '../lib/placement.js';
import { requireFeature } from './api.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerTerminal(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const serverOf = async (envId: number) => (await db.query(`SELECT s.id, s.name, s.is_local FROM environments e ${PRIMARY_SERVER_JOIN} WHERE e.id=$1`, [envId])).rows[0] as ServerRef | undefined;

  // A terminal does not survive the panel that relayed it: what was open then no longer counts.
  app.addHook('onReady', async () => { await db.query(`UPDATE terminal_sessions SET status='closed', closed_at=now(), close_reason=$1 WHERE status='open'`, [t('panel restarted')]); });

  app.post('/api/environments/:id/terminal', async (req) => {
    const a = me(req);
    if (a.token) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    const env = await envFor(db, a, id.parse((req.params as any).id), 'ssh');
    if (!isStaff(a) && env.client_status !== 'active') throw new HttpError(403, t('account or customer suspended'));
    if (!isStaff(a) && a.clientId) await requireFeature(db, a.clientId, 'ssh');
    if (!ctx.terminalTarget) {
      if (ctx.cfg.orchestrator === 'kubernetes') throw new HttpError(409, t('The terminal of a site is not available on Kubernetes yet'));
      const s = await serverOf(env.id);
      if (s && !s.is_local && !ctx.hub.online(s.id)) throw new HttpError(409, t("This server's agent is not connected"));
    }
    const sid = await db.tx(async (q) => {
      // Asked several times at once: counted one after the other, so that the limits hold. NO KEY: a plain FOR UPDATE
      // also blocks the foreign key checks of the audit log, which take these rows in the other order (deadlock).
      await q.query(`SELECT 1 FROM clients WHERE id=$1 FOR NO KEY UPDATE`, [env.client_id]);
      await q.query(`SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE`, [a.id]);
      const open = (await q.query(`SELECT count(*)::int AS n FROM terminal_sessions t WHERE t.user_id=$1 AND ${OPEN_SESSION}`, [a.id])).rows[0].n;
      if (open >= MAX_OPEN_PER_USER) throw new HttpError(429, t('{MAX_OPEN_PER_USER} open terminals at most: close one first', { MAX_OPEN_PER_USER }));
      if (!isStaff(a)) {
        const max = maxOpenPerCustomer();
        const used = (await q.query(`SELECT count(*)::int AS n FROM terminal_sessions t JOIN environments e ON e.id=t.environment_id JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1 AND ${OPEN_SESSION}`, [env.client_id])).rows[0].n;
        if (used >= max) throw new HttpError(429, t('{max} terminals open at most for one customer: close one first', { max }));
      }
      return createTerminalSession(q, env.id, a.id, a.ip, !!ctx.terminalTarget);
    });
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'terminal.opened', details: { session: sid } });
    return { id: sid };
  });

  app.get('/api/environments/:id/terminal/sessions', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'ssh');
    return (await db.query(`SELECT CASE WHEN t.status='pending' THEN NULL ELSE t.id END AS id, t.status, t.ip, t.created_at, t.opened_at, t.closed_at, t.bytes_in, t.bytes_out, t.close_reason, u.name AS user_name
                              FROM terminal_sessions t LEFT JOIN users u ON u.id=t.user_id WHERE t.environment_id=$1 ORDER BY t.created_at DESC LIMIT 20`, [env.id])).rows;
  });

  const throughAgent = async (socket: WebSocket, s: { id: string; environment_id: number }, req: FastifyRequest, fail: (msg: string) => void) => {
    // Taken once, whatever two pages ask at the same time.
    const taken = await openTerminalSession(ctx, s.id);
    if (!taken) { await closeTerminalSession(ctx, s.id, t('key expired'), 0, 0); return fail(t('Session expired: reopen the terminal')); }
    try {
      const reason = await refusal(s.environment_id, req);
      if (reason) { await closeTerminalSession(ctx, s.id, reason, 0, 0); return fail(reason); }
      const env = await envFor(db, me(req), s.environment_id, 'ssh');
      const server = await serverOf(env.id);
      const wordpress = env.runtime_pack === 'php' && (await db.query(`SELECT 1 FROM wp_components WHERE environment_id=$1 AND type='core' LIMIT 1`, [env.id])).rows.length > 0;
      await relayAgentTerminal(socket, {
        agent: server ? agentOfServer(ctx, server) : ctx.agent, session: s.id, fail,
        open: { method: 'termOpenSite', args: { envSlug: env.slug, wordpress, static: env.runtime_pack === 'static' && env.build_mode === 'pack' } },
        onOpen: async () => {},
        stillAllowed: () => refusal(s.environment_id, req),
        onClose: (reason, bytesIn, bytesOut) => closeTerminalSession(ctx, s.id, reason, bytesIn, bytesOut),
      });
    } catch (e) {
      await closeTerminalSession(ctx, s.id, t('connection error'), 0, 0);
      throw e;
    }
  };

  /**
   * Why this terminal may not open or stay open, or null. Asked when it opens then every 30 s, from what the database says
   * now: signed out, session ended, account disabled, role or permission withdrawn, customer suspended, plan changed.
   */
  const refusal = async (envId: number, req: FastifyRequest): Promise<string | null> => {
    const actor = await terminalActor(db, sessionCookie(req.cookies), req.ip, req.actor?.id);
    if (typeof actor === 'string') return actor;
    try {
      const env = await envFor(db, actor, envId, 'ssh');
      if (!isStaff(actor)) {
        if (env.client_status !== 'active') return t('account or customer suspended');
        if (actor.clientId) await requireFeature(db, actor.clientId, 'ssh');
      }
      return null;
    } catch (e) { if (e instanceof HttpError) return e.message; throw e; }
  };

  app.get('/api/terminal/:sid', { websocket: true }, (socket, req) => {
    const sid = String((req.params as any).sid);
    const fail = (msg: string) => { try { socket.send(JSON.stringify({ t: 'error', message: msg })); } catch { /* closed */ } socket.close(1008, 'refused'); };
    // Cross-site WebSocket protection: the page must come from this panel.
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return fail(t('Origin refused'));
    if (!req.actor) return fail(t('Not signed in'));
    // Reached with a GET, which the read-only guards let through: a terminal writes, and is opened from the panel only.
    if (req.actor.token) return fail(t('Action reserved for a session opened in the panel'));
    if (req.actor.impersonation?.readOnly) return fail(t('Read-only support session: changes are not allowed'));
    const actor = req.actor;
    void (async () => {
      const s = (await db.query(`SELECT * FROM terminal_sessions WHERE id=$1`, [sid])).rows[0];
      if (!s || s.user_id !== actor.id || s.status !== 'pending') return fail(t('Unknown or already used terminal session'));
      if (!ctx.terminalTarget) return throughAgent(socket, s, req, fail);
      const reason = await refusal(s.environment_id, req);
      if (reason) { await closeTerminalSession(ctx, sid, reason, 0, 0); return fail(reason); }
      const privateKey = takePrivateKey(sid);
      if (!privateKey) { await closeTerminalSession(ctx, sid, t('key expired'), 0, 0); return fail(t('Session expired: reopen the terminal')); }
      const { Client } = await (await import('../lib/ssh2.js')).loadSsh2();
      const conn = new Client();
      let bytesIn = 0, bytesOut = 0, closed = false, last = Date.now();
      const started = Date.now();
      const finish = async (reason: string) => {
        if (closed) return; closed = true;
        clearInterval(timer);
        conn.end();
        try { socket.close(1000, reason.slice(0, 100)); } catch { /* closed */ }
        await recordEnd(sid, () => closeTerminalSession(ctx, sid, reason, bytesIn, bytesOut));
      };
      const check = stillAllowedCheck(() => refusal(s.environment_id, req), (reason) => { if (!closed) { fail(reason); void finish(reason); } });
      const timer = setInterval(() => {
        if (Date.now() - last > IDLE_LIMIT_MS) void finish(t('inactivity (15 min)'));
        else if (Date.now() - started > MAX_DURATION_MS) void finish(t('maximum duration (4 h)'));
        else void check();
      }, CHECK.ms);
      socket.on('close', () => void finish(t('closed by the user')));
      let cols = 100, rows = 30;
      conn.on('ready', () => {
        conn.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
          if (err) { fail(t('Shell refused: {message}', { message: err.message })); return void finish(t('shell refused')); }
          socket.send(JSON.stringify({ t: 'ready' }));
          stream.on('data', (d: Buffer) => { bytesOut += d.length; last = Date.now(); if (socket.readyState === 1) socket.send(d); });
          stream.stderr.on('data', (d: Buffer) => { bytesOut += d.length; if (socket.readyState === 1) socket.send(d); });
          stream.on('close', () => void finish(t('session ended')));
          socket.on('message', (raw: Buffer, isBinary: boolean) => {
            last = Date.now();
            if (isBinary) { bytesIn += raw.length; stream.write(raw); return; }
            try {
              const m = JSON.parse(raw.toString());
              if (m.t === 'd' && typeof m.d === 'string') { bytesIn += m.d.length; stream.write(m.d); }
              else if (m.t === 'r') { cols = Math.min(Math.max(Number(m.c) || 80, 20), 400); rows = Math.min(Math.max(Number(m.r) || 24, 5), 200); stream.setWindow(rows, cols, 0, 0); }
            } catch { /* ignore malformed */ }
          });
        });
      });
      conn.on('error', (e) => { fail(t('Cannot connect to the gateway: {message}', { message: e.message })); void finish(t('connection error')); });
      let hostOk = true;
      conn.connect({
        host: ctx.terminalTarget.host, port: ctx.terminalTarget.port, username: `t-${sid}`, privateKey, readyTimeout: 15_000,
        hostVerifier: (key: Buffer, cb: (ok: boolean) => void) => { void checkGatewayHostKey(ctx, key).then((ok) => { hostOk = ok; if (!ok) fail(t('Unexpected SSH server key: connection refused')); cb(ok); }); },
      } as any);
      void hostOk;
    })().catch((e) => fail((e as Error).message));
  });
}
