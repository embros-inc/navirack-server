/**
 * Web file manager (Plesk-style) for an environment's volume: browse, edit text files, upload,
 * download, create folders, rename/move, delete. Operations run through the server agent.
 * Every change is written to the audit log (never the file content).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { posix } from 'node:path';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import type { Readable } from 'node:stream';
import { takeTransferSlot } from '../lib/transfers.js';
import { createHash } from 'node:crypto';
import { audit, HttpError } from '../lib/core.js';
import { beforeHook } from '../services/modules.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
export const MAX_EDIT_BYTES = 1024 * 1024;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Normalizes a user-supplied path to an absolute path inside the volume; rejects escapes and control characters. */
export function safePath(input: string): string {
  if (typeof input !== 'string' || input.length > 1024 || /[\0-\x1f\\]/.test(input)) throw new HttpError(422, 'Chemin invalide');
  const parts = input.split('/');
  if (parts.includes('..')) throw new HttpError(422, 'Chemin invalide');
  const p = posix.normalize('/' + input).replace(/\/+$/, '');
  return p === '' ? '/' : p;
}
const safeName = z.string().min(1).max(255).refine((n) => !/[\/\\\0]/.test(n) && n !== '.' && n !== '..', 'Nom invalide');
const pathField = z.string().transform(safePath);

const isText = (b: Buffer) => !b.subarray(0, 8000).includes(0);

export function registerFiles(app: FastifyInstance, ctx: Ctx) {
  const { db, agent } = ctx;
  // Security modules see what is about to be written (content up to 1 MB) and may refuse it.
  const fileHook = (env: any, path: string, data: Buffer, actorId: number) => beforeHook(ctx, 'before:file.write', {
    environment_id: env.id, client_id: env.client_id, path, size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
    content_base64: data.length <= 1024 * 1024 ? data.toString('base64') : null, actor_id: actorId });

  /** Agent errors become 404/422 instead of 500. */
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) {
      if (e instanceof HttpError) throw e;
      const err = e as Error & { code?: string };
      throw new HttpError(err.code === 'ENOENT' ? 404 : 422, err.message);
    }
  }
  async function load(req: FastifyRequest) {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'files');
    if (env.client_status !== 'active') throw new HttpError(423, 'Client suspendu : fichiers en lecture seule');
    return { a, env };
  }
  const log = (a: Actor, env: any, action: string, details: Record<string, unknown>, ip: string) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, clientId: env.client_id, environmentId: env.id, action: `files.${action}`, details, ip });

  app.get('/api/environments/:id/files', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'files');
    const path = safePath(String((req.query as { path?: string }).path ?? '/'));
    const entries = await run(() => agent.fsList(env.slug, path));
    entries.sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name, 'fr') : x.type === 'dir' ? -1 : 1));
    return { path, mode: env.mode, entries };
  });

  app.get('/api/environments/:id/files/content', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'files');
    const path = safePath(String((req.query as { path?: string }).path ?? ''));
    const st = await run(() => agent.fsStat(env.slug, path));
    if (!st) throw new HttpError(404, `introuvable : ${path}`);
    if (st.type !== 'file') throw new HttpError(422, t('{path} is a folder', { path }));
    if (st.size > MAX_EDIT_BYTES) return { path, size: st.size, editable: false, reason: t('File too large for the editor (1 MB max): download it.') };
    const data = await run(() => agent.fsRead(env.slug, path));
    if (!isText(data)) return { path, size: st.size, editable: false, reason: t('Binary file: download it.') };
    return { path, size: st.size, mtime: st.mtime, editable: true, content: data.toString('utf8') };
  });

  app.put('/api/environments/:id/files/content', async (req) => {
    const { a, env } = await load(req);
    const b = z.object({ path: pathField, content: z.string().max(MAX_EDIT_BYTES), expectedMtime: z.string().optional() }).parse(req.body);
    if (b.path === '/') throw new HttpError(422, 'Chemin invalide');
    const st = await run(() => agent.fsStat(env.slug, b.path));
    if (st?.type === 'dir') throw new HttpError(422, t('{path} is a folder', { path: b.path }));
    // Optimistic lock: refuse to overwrite a file changed by someone else (SFTP, deploy) since it was opened.
    if (st && b.expectedMtime && st.mtime !== b.expectedMtime) throw new HttpError(409, t('The file was changed in the meantime (SFTP, deploy or another user). Reload it before saving.'));
    await fileHook(env, b.path, Buffer.from(b.content, 'utf8'), a.id);
    await run(() => agent.fsWrite(env.slug, b.path, Buffer.from(b.content, 'utf8')));
    await log(a, env, st ? 'edit' : 'create', { path: b.path, bytes: Buffer.byteLength(b.content) }, req.ip);
    return { ok: true, ...(await agent.fsStat(env.slug, b.path)) };
  });

  app.post('/api/environments/:id/files/mkdir', async (req) => {
    const { a, env } = await load(req);
    const b = z.object({ path: pathField }).parse(req.body);
    await run(() => agent.fsMkdir(env.slug, b.path));
    await log(a, env, 'mkdir', { path: b.path }, req.ip);
    return { ok: true };
  });

  app.post('/api/environments/:id/files/rename', async (req) => {
    const { a, env } = await load(req);
    const b = z.object({ from: pathField, to: pathField }).parse(req.body);
    if (b.from === '/' || b.to === '/') throw new HttpError(422, t('Cannot rename the root'));
    await run(() => agent.fsRename(env.slug, b.from, b.to));
    await log(a, env, 'rename', { from: b.from, to: b.to }, req.ip);
    return { ok: true };
  });

  app.post('/api/environments/:id/files/delete', async (req) => {
    const { a, env } = await load(req);
    const b = z.object({ paths: z.array(pathField).min(1).max(200) }).parse(req.body);
    if (b.paths.includes('/')) throw new HttpError(422, t('Cannot delete the root'));
    for (const p of b.paths) await run(() => agent.fsDelete(env.slug, p));
    await log(a, env, 'delete', { paths: b.paths }, req.ip);
    return { ok: true, deleted: b.paths.length };
  });

  app.post('/api/environments/:id/files/upload', { bodyLimit: Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 4096 }, async (req) => {
    const { a, env } = await load(req);
    const b = z.object({ dir: pathField, name: safeName, dataBase64: z.string(), overwrite: z.boolean().default(false) }).parse(req.body);
    const data = Buffer.from(b.dataBase64, 'base64');
    if (data.length > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Fichier trop volumineux (20 Mo max) : utiliser SFTP.');
    const path = posix.join(b.dir, b.name);
    const st = await run(() => agent.fsStat(env.slug, path));
    if (st && !b.overwrite) throw new HttpError(409, t('{name} already exists', { name: b.name }));
    if (st?.type === 'dir') throw new HttpError(422, t('{path} is a folder', { path }));
    await fileHook(env, path, data, a.id);
    await run(() => agent.fsWrite(env.slug, path, data));
    await log(a, env, 'upload', { path, bytes: data.length }, req.ip);
    return { ok: true, path };
  });

  app.get('/api/environments/:id/files/download', async (req, reply) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'files');
    const path = safePath(String((req.query as { path?: string }).path ?? ''));
    const release = await takeTransferSlot(db, env.client_id);
    let data: Readable;
    try { data = await run(() => agent.fsReadStream(env.slug, path)); } catch (e) { release(); throw e; }
    release(data);
    const name = posix.basename(path);
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${name.replace(/[^\w.\-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('x-content-type-options', 'nosniff')
      .send(data);
  });
}
