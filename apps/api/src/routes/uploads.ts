/**
 * Sending the files of a site from a browser (services/uploads.ts): open, send the pieces, give up. The import then
 * names them (routes/imports.ts).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertSitePermission, envFor } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { dropUpload, PIECE_BYTES, setReceived, startUpload, uploadOf, type SiteUpload } from '../services/uploads.js';
import { assertImportable } from './imports.js';

const id = z.coerce.number().int().positive();
const NAMES = { files: /\.(zip|tar|tar\.gz|tgz)$/i, database: /\.(sql|sql\.gz|gz|zip)$/i };
const shown = (u: SiteUpload) => ({ id: u.id, purpose: u.purpose, filename: u.filename, size: u.size_bytes, received: u.received, piece_bytes: PIECE_BYTES });

export function registerUploads(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  async function load(req: FastifyRequest) {
    const a: Actor | null | undefined = req.actor;
    if (!a) throw new HttpError(401, t('Not signed in'));
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'files');
    await assertSitePermission(db, a, env.site_id, env.client_id, 'database');
    if (env.client_status !== 'active') throw new HttpError(423, 'Client suspendu : fichiers en lecture seule');
    return { a, env };
  }
  const uploadId = (req: FastifyRequest) => z.string().regex(/^[0-9a-f]{32}$/).parse((req.params as { uploadId: string }).uploadId);

  app.post('/api/environments/:id/uploads', async (req) => {
    const { a, env } = await load(req);
    const b = z.object({
      purpose: z.enum(['files', 'database']), filename: z.string().trim().min(1).max(255).refine((n) => !/[\0-\x1f/\\]/.test(n)),
      size: z.number().int().positive(), modified: z.number().int().min(0),
    }).parse(req.body);
    assertImportable(env);
    if (!NAMES[b.purpose].test(b.filename)) {
      throw new HttpError(422, b.purpose === 'files' ? t('Files of the site: a .zip, .tar.gz or .tar archive is expected') : t('Database: a .sql, .sql.gz or .zip file is expected'));
    }
    await assertNoImport(ctx, env.id);
    return shown(await startUpload(ctx, env, a.id, b));
  });

  const receiving = new Set<string>();
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: PIECE_BYTES }, (_req, body, done) => done(null, body));
    scope.put('/api/environments/:id/uploads/:uploadId/piece', { bodyLimit: PIECE_BYTES }, async (req) => {
      const { env } = await load(req);
      const u = await uploadOf(ctx, env.id, uploadId(req));
      const { offset } = z.object({ offset: z.coerce.number().int().min(0) }).parse(req.query);
      if (!Buffer.isBuffer(req.body)) throw new HttpError(415, t('Send the file as application/octet-stream'));
      if (offset + req.body.length > u.size_bytes) throw new HttpError(413, t('Piece too large'));
      if (receiving.has(u.id)) throw new HttpError(409, t('A piece of this file is already being received'));
      receiving.add(u.id);
      try {
        return shown(await setReceived(ctx, u, await ctx.agent.uploadPiece(env.slug, u.id, offset, req.body)));
      } finally { receiving.delete(u.id); }
    });
  });

  app.delete('/api/environments/:id/uploads/:uploadId', async (req) => {
    const { env } = await load(req);
    await assertNoImport(ctx, env.id);
    await dropUpload(ctx, env.slug, await uploadOf(ctx, env.id, uploadId(req)));
    return { ok: true };
  });
}

/** An import reads the files sent: they do not change under it. */
export async function assertNoImport(ctx: Ctx, envId: number) {
  if ((await ctx.db.query(`SELECT 1 FROM site_imports WHERE environment_id=$1 AND status IN ('queued','running')`, [envId])).rows.length) throw new HttpError(409, t('An import is already running on this environment'));
}
