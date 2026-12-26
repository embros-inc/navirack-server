/**
 * Moving sites between two Navirack servers (services/server-move.ts): the pages of both sides, reserved for a super
 * administrator in the panel, and the one address the other server calls.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireSuperadmin } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { checkSecondFactor, reserveAttempt } from '../services/auth.js';
import { rpFor } from '../services/passkeys.js';
import { bringCustomers } from '../services/server-move-customers.js';
import { CUSTOMER_BATCH } from '../services/server-move-checks.js';
import { answerMove, cancelItem, closeMove, createMoveCode, describeMove, listMoveCodes, listMoves, liveCode, MOVE_HEADER, openMove, refreshMove, revokeMoveCode, startMove } from '../services/server-move.js';
import { appDns, cancelApp, startApps } from '../services/server-move-apps.js';
import { startMails, stopMail } from '../services/server-move-mail.js';
import { dnsOf, listGone, startAppBack, startBack, startSwitch, takeAppBack, takeBack } from '../services/server-switch.js';

const id = z.coerce.number().int().positive();

/** A person signed in to the panel as super administrator: never a token, never while acting as someone else. */
function owner(req: FastifyRequest): Actor {
  const a = req.actor;
  if (!a) throw new HttpError(401, t('Not signed in'));
  requireSuperadmin(a);
  if (a.token || a.service || a.impersonatorId) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
  return a;
}

export function registerServerMoves(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  // ---------------------------------------------------------------- old server
  app.get('/api/server-moves/codes', async (req) => { owner(req); return listMoveCodes(ctx); });

  // The code opens every site of this server: its creation asks for the second factor again.
  app.post('/api/server-moves/codes', async (req) => {
    const a = owner(req);
    const b = z.object({ code: z.string().max(12).optional(), passkey: z.any().optional() }).parse(req.body ?? {});
    const user = (await db.query(`SELECT * FROM users WHERE id=$1`, [a.id])).rows[0];
    // Six digits are not to be guessed from a stolen session: a failure keeps its reservation.
    const attempt = b.code || b.passkey ? await reserveAttempt(db, [{ kind: 'move_code', key: String(a.id), max: 5 }], 15 * 60, t('Too many attempts: try again in a few minutes')) : null;
    // 422, not 401: a missing factor is not a lost session.
    const factor = await checkSecondFactor(db, rpFor(ctx.cfg), user, { code: b.code, passkey: b.passkey }, req.ip)
      .catch((e) => { throw e instanceof HttpError && e.status === 401 ? new HttpError(422, e.message, e.details) : e; });
    if (!factor) throw new HttpError(409, t('Add a passkey or two-factor authentication to your profile first: a transfer code opens every site of this server'));
    await attempt?.release();
    return createMoveCode(ctx, a);
  });

  app.delete('/api/server-moves/codes/:id', async (req) => revokeMoveCode(ctx, owner(req), id.parse((req.params as any).id)));

  // Sites given to another server, and taking one back without it.
  app.get('/api/server-moves/gone', async (req) => { owner(req); return listGone(ctx); });
  app.post('/api/server-moves/gone/apps/:app/back', async (req) => takeAppBack(ctx, owner(req), id.parse((req.params as any).app)));
  app.post('/api/server-moves/gone/:env/back', async (req) => takeBack(ctx, owner(req), id.parse((req.params as any).env)));

  // ---------------------------------------------------------------- new server
  app.get('/api/server-moves', async (req) => { owner(req); return listMoves(ctx); });
  app.post('/api/server-moves', async (req) => openMove(ctx, owner(req), z.object({ code: z.string().min(20).max(5000) }).parse(req.body).code));
  app.get('/api/server-moves/:id', async (req) => { owner(req); return describeMove(ctx, id.parse((req.params as any).id)); });
  app.post('/api/server-moves/:id/refresh', async (req) => { owner(req); return refreshMove(ctx, id.parse((req.params as any).id)); });
  app.post('/api/server-moves/:id/start', async (req) => {
    const a = owner(req);
    return startMove(ctx, a, id.parse((req.params as any).id), z.object({ sites: z.array(id).min(1).max(5000) }).parse(req.body).sites);
  });
  app.post('/api/server-moves/:id/items/:item/cancel', async (req) => cancelItem(ctx, owner(req), id.parse((req.params as any).id), id.parse((req.params as any).item)));
  // Mailboxes, by domain: copied, then followed until the DNS leads here.
  app.post('/api/server-moves/:id/customers', async (req) => bringCustomers(ctx, owner(req), id.parse((req.params as any).id),
    z.object({ clients: z.array(id).max(CUSTOMER_BATCH).default([]), platform: z.boolean().default(false) }).refine((b) => b.clients.length || b.platform).parse(req.body)));
  app.post('/api/server-moves/:id/mail', async (req) => startMails(ctx, owner(req), id.parse((req.params as any).id), z.object({ domains: z.array(id).min(1).max(5000) }).parse(req.body).domains));
  app.post('/api/server-moves/:id/mail/:mail/stop', async (req) => stopMail(ctx, owner(req), id.parse((req.params as any).id), id.parse((req.params as any).mail)));
  // Catalogue applications, with their data.
  const ids = (req: FastifyRequest, k: string) => [id.parse((req.params as any).id), id.parse((req.params as any)[k])] as const;
  app.post('/api/server-moves/:id/apps', async (req) => startApps(ctx, owner(req), id.parse((req.params as any).id), z.object({ apps: z.array(id).min(1).max(5000) }).parse(req.body).apps));
  app.post('/api/server-moves/:id/apps/:app/stop', async (req) => cancelApp(ctx, owner(req), ...ids(req, 'app')));
  app.post('/api/server-moves/:id/apps/:app/back', async (req) => startAppBack(ctx, owner(req), ...ids(req, 'app')));
  app.get('/api/server-moves/:id/apps/:app/dns', async (req) => { owner(req); return appDns(ctx, ...ids(req, 'app')); });
  // Going live here, and back.
  app.post('/api/server-moves/:id/switch', async (req) => {
    const a = owner(req), b = z.object({ items: z.array(id).max(500).default([]), apps: z.array(id).max(500).default([]) }).parse(req.body);
    return startSwitch(ctx, a, id.parse((req.params as any).id), b.items, b.apps);
  });
  app.post('/api/server-moves/:id/items/:item/back', async (req) => startBack(ctx, owner(req), id.parse((req.params as any).id), id.parse((req.params as any).item)));
  app.get('/api/server-moves/:id/items/:item/dns', async (req) => {
    owner(req);
    const e = (await db.query(`SELECT e.id, e.domains FROM move_items i JOIN environments e ON e.id=i.environment_id WHERE i.id=$1 AND i.move_id=$2 AND i.status='switched'`, [id.parse((req.params as any).item), id.parse((req.params as any).id)])).rows[0];
    if (!e) throw new HttpError(404, t('Transfer not found'));
    return dnsOf(ctx, e.id, e.domains);
  });
  app.post('/api/server-moves/:id/close', async (req) => closeMove(ctx, owner(req), id.parse((req.params as any).id)));

  // ---------------------------------------------------------------- the other server
  // Outside /api: no session and no token there, only sealed messages. The code is looked up before the body is read.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    const codes = new WeakMap<object, any>();
    scope.addHook('onRequest', async (req) => { codes.set(req, await liveCode(ctx, req.headers[MOVE_HEADER])); });
    scope.post('/transfer/v1/call', async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw new HttpError(422, t('Invalid data'));
      const answer = await answerMove(ctx, codes.get(req), req.body, req.ip);
      return reply.header('content-type', 'application/octet-stream').header('cache-control', 'no-store, no-transform').send(answer);
    });
  });
}
