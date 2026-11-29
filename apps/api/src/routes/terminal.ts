/** Web terminal per environment: browser ⇄ WebSocket ⇄ panel ⇄ SSH (disposable key) ⇄ gateway ⇄ tool container. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { checkGatewayHostKey, closeTerminalSession, createTerminalSession, IDLE_LIMIT_MS, MAX_DURATION_MS, MAX_OPEN_PER_USER, takePrivateKey } from '../services/terminal.js';
import { requireFeature } from './api.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerTerminal(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.post('/api/environments/:id/terminal', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'ssh');
    if (!isStaff(a) && a.clientId) await requireFeature(db, a.clientId, 'ssh');
    if (!ctx.terminalTarget) throw new HttpError(409, 'Terminal indisponible : la passerelle SSH n\'est pas configurée sur ce serveur (TERMINAL_SSH_HOST).');
    const open = (await db.query(`SELECT count(*)::int AS n FROM terminal_sessions WHERE user_id=$1 AND status IN ('pending','open') AND created_at > now() - interval '4 hours'`, [a.id])).rows[0].n;
    if (open >= MAX_OPEN_PER_USER) throw new HttpError(429, `${MAX_OPEN_PER_USER} terminaux ouverts au plus : fermez-en un d'abord`);
    const sid = await createTerminalSession(ctx, env.id, a.id, a.ip);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'terminal.opened', details: { session: sid } });
    return { id: sid };
  });

  app.get('/api/environments/:id/terminal/sessions', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'ssh');
    return (await db.query(`SELECT t.id, t.status, t.ip, t.created_at, t.opened_at, t.closed_at, t.bytes_in, t.bytes_out, t.close_reason, u.name AS user_name
                              FROM terminal_sessions t LEFT JOIN users u ON u.id=t.user_id WHERE t.environment_id=$1 ORDER BY t.created_at DESC LIMIT 20`, [env.id])).rows;
  });

  app.get('/api/terminal/:sid', { websocket: true }, (socket, req) => {
    const sid = String((req.params as any).sid);
    const fail = (msg: string) => { try { socket.send(JSON.stringify({ t: 'error', message: msg })); } catch { /* closed */ } socket.close(1008, 'refused'); };
    // Cross-site WebSocket protection: the page must come from this panel.
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return fail('Origine refusée');
    if (!req.actor) return fail('Non connecté');
    const actor = req.actor;
    void (async () => {
      const s = (await db.query(`SELECT * FROM terminal_sessions WHERE id=$1`, [sid])).rows[0];
      if (!s || s.user_id !== actor.id || s.status !== 'pending') return fail('Session de terminal inconnue ou déjà utilisée');
      const privateKey = takePrivateKey(sid);
      if (!privateKey || !ctx.terminalTarget) { await closeTerminalSession(ctx, sid, 'clé expirée', 0, 0); return fail('Session expirée : rouvrez le terminal'); }
      const { Client } = await (await import('../lib/ssh2.js')).loadSsh2();
      const conn = new Client();
      let bytesIn = 0, bytesOut = 0, closed = false, last = Date.now();
      const started = Date.now();
      const finish = async (reason: string) => {
        if (closed) return; closed = true;
        clearInterval(timer);
        conn.end();
        try { socket.close(1000, reason.slice(0, 100)); } catch { /* closed */ }
        await closeTerminalSession(ctx, sid, reason, bytesIn, bytesOut);
      };
      const timer = setInterval(() => {
        if (Date.now() - last > IDLE_LIMIT_MS) void finish('inactivité (15 min)');
        else if (Date.now() - started > MAX_DURATION_MS) void finish('durée maximale (4 h)');
      }, 30_000);
      socket.on('close', () => void finish('fermé par l\'utilisateur'));
      let cols = 100, rows = 30;
      conn.on('ready', () => {
        conn.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
          if (err) { fail(`Shell refusé : ${err.message}`); return void finish('shell refusé'); }
          socket.send(JSON.stringify({ t: 'ready' }));
          stream.on('data', (d: Buffer) => { bytesOut += d.length; last = Date.now(); if (socket.readyState === 1) socket.send(d); });
          stream.stderr.on('data', (d: Buffer) => { bytesOut += d.length; if (socket.readyState === 1) socket.send(d); });
          stream.on('close', () => void finish('session terminée'));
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
      conn.on('error', (e) => { fail(`Connexion à la passerelle impossible : ${e.message}`); void finish('erreur de connexion'); });
      let hostOk = true;
      conn.connect({
        host: ctx.terminalTarget.host, port: ctx.terminalTarget.port, username: `t-${sid}`, privateKey, readyTimeout: 15_000,
        hostVerifier: (key: Buffer, cb: (ok: boolean) => void) => { void checkGatewayHostKey(ctx, key).then((ok) => { hostOk = ok; if (!ok) fail('Clé du serveur SSH inattendue : connexion refusée'); cb(ok); }); },
      } as any);
      void hostOk;
    })().catch((e) => fail((e as Error).message));
  });
}
