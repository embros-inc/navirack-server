/**
 * Sending the files of a site from a browser (services/uploads.ts): open, send the pieces, give up. The import then
 * names them (routes/imports.ts).
 */
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertSitePermission, envFor, isStaff } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { uploadError } from '../services/agent-text.js';
import { dropUpload, PIECE_BYTES, setReceived, startUpload, uploadOf, type SiteUpload, type UploadPurpose } from '../services/uploads.js';
import { assertDatabaseImport } from '../services/db-import.js';
import { assertNotMoving } from '../services/server-move.js';
import { assertImportable } from './imports.js';

const id = z.coerce.number().int().positive();
const SQL = /\.(sql|sql\.gz|gz|zip)$/i;
const NAMES = { files: /\.(zip|tar|tar\.gz|tgz)$/i, database: SQL, sql: SQL };
export const shownUpload = (u: SiteUpload) => ({ id: u.id, purpose: u.purpose, filename: u.filename, size: u.size_bytes, received: u.received, piece_bytes: PIECE_BYTES });

export function registerUploads(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  async function load(req: FastifyRequest) {
    const a: Actor | null | undefined = req.actor;
    if (!a) throw new HttpError(401, t('Not signed in'));
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'database');
    if (env.client_status !== 'active') throw new HttpError(423, 'Client suspendu : fichiers en lecture seule');
    return { a, env };
  }
  /** The database alone asks for no right on the files. */
  const allow = async (a: Actor, env: any, purpose: UploadPurpose) => {
    if (purpose !== 'sql') await assertSitePermission(db, a, env.site_id, env.client_id, 'files');
  };
  const uploadId = (req: FastifyRequest) => z.string().regex(/^[0-9a-f]{32}$/).parse((req.params as { uploadId: string }).uploadId);

  app.post('/api/environments/:id/uploads', async (req) => {
    const { a, env } = await load(req);
    const b = z.object({
      purpose: z.enum(['files', 'database', 'sql']), filename: z.string().trim().min(1).max(255).refine((n) => !/[\0-\x1f/\\]/.test(n)),
      size: z.number().int().positive(), modified: z.number().int().min(0),
    }).parse(req.body);
    await allow(a, env, b.purpose);
    if (b.purpose === 'sql') await assertDatabaseImport(ctx, env, b.size); else assertImportable(env);
    if (!NAMES[b.purpose].test(b.filename)) {
      throw new HttpError(422, b.purpose === 'files' ? t('Files of the site: a .zip, .tar.gz or .tar archive is expected') : t('Database: a .sql, .sql.gz or .zip file is expected'));
    }
    if (!isStaff(a) && b.size > env.disk_mb * 1048576) {
      throw new HttpError(422, b.purpose === 'sql' ? t('this file is larger than the disk space of the plan: choose a larger plan') : t('this file is larger than the disk space of the plan: leave the mailboxes and the old backups out of it, or choose a larger plan'));
    }
    await assertNoImport(ctx, env.id);
    await assertNotMoving(db, env.id);
    return shownUpload(await startUpload(ctx, env, a.id, b));
  });

  const receiving = new Set<string>();
  /** Pieces in memory for each person: a slow line, or somebody sending everything at once, only holds up their own. */
  const inMemory = new Map<number, number>();
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, body, done) => done(null, body)); // read below, once allowed
    scope.put('/api/environments/:id/uploads/:uploadId/piece', { bodyLimit: PIECE_BYTES }, async (req) => {
      const { a, env } = await load(req);
      const u = await uploadOf(ctx, env.id, uploadId(req));
      await allow(a, env, u.purpose);
      const { offset } = z.object({ offset: z.coerce.number().int().min(0) }).parse(req.query);
      const body = req.body as Readable | undefined;
      if (typeof body?.pipe !== 'function') throw new HttpError(415, t('Send the file as application/octet-stream'));
      if (receiving.has(u.id)) throw new HttpError(409, t('A piece of this file is already being received'));
      const mine = inMemory.get(a.id) ?? 0;
      if (mine >= 3) throw new HttpError(429, t('Too many files being sent at once'));
      receiving.add(u.id); inMemory.set(a.id, mine + 1);
      try {
        const piece = await readPiece(body, Math.min(PIECE_BYTES, u.size_bytes - offset));
        return shownUpload(await setReceived(ctx, u, await toAgent(() => ctx.agent.uploadPiece(env.slug, u.id, offset, piece)).catch((e) => { throw uploadError(e, 503); /* 503: sent again */ })));
      } finally {
        receiving.delete(u.id);
        const left = inMemory.get(a.id)! - 1;
        if (left) inMemory.set(a.id, left); else inMemory.delete(a.id);
      }
    });
  });

  app.delete('/api/environments/:id/uploads/:uploadId', async (req) => {
    const { a, env } = await load(req);
    const u = await uploadOf(ctx, env.id, uploadId(req));
    await allow(a, env, u.purpose);
    await assertNoImport(ctx, env.id);
    await dropUpload(ctx, env.slug, u);
    return { ok: true };
  });
}

async function readPiece(body: Readable, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of body) {
    if ((size += c.length) > max) throw new HttpError(413, t('Piece too large'));
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** The agent holds each piece several times over while it writes it: a few at a time, the others wait here. */
const AT_ONCE = 3;
let busy = 0;
const waiting: (() => void)[] = [];
async function toAgent<T>(send: () => Promise<T>): Promise<T> {
  if (busy >= AT_ONCE) await new Promise<void>((go) => { waiting.push(go); }); else busy++;
  try { return await send(); } finally { const next = waiting.shift(); if (next) next(); else busy--; }
}

/** An import reads the files sent: they do not change under it. */
export async function assertNoImport(ctx: Ctx, envId: number) {
  if ((await ctx.db.query(`SELECT 1 FROM operations WHERE environment_id=$1 AND kind IN ('import','db-import') AND status IN ('queued','running')`, [envId])).rows.length) throw new HttpError(409, t('An import is already running on this environment'));
}
