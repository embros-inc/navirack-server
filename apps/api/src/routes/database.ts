/** Database export (gzip dump download) and import (safety backup first, automatic restore on failure). */
import type { Readable } from 'node:stream';
import { takeTransferSlot } from '../lib/transfers.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { siteDatabase } from '../services/site-database.js';
import { uploadMaxBytes } from '../lib/resources.js';
import { spoolRequest, type SpooledFile } from '../lib/spool.js';
import { putBack, runBackup } from '../services/operations.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
/** Older JSON imports only: a dump sent as the request's body follows the Resources setting. */
const MAX_INLINE_BYTES = 50 * 1024 * 1024;

/** Accepts gzip or something that starts like a SQL dump; rejects archives, executables, HTML… */
export function looksLikeSql(data: Buffer): boolean {
  if (data.length < 2) return false;
  if (data[0] === 0x1f && data[1] === 0x8b) return true;
  const head = data.subarray(0, 4096).toString('utf8').replace(/^﻿/, '').trimStart();
  return /^(--|\/\*|#|SET\b|CREATE\b|INSERT\b|DROP\b|LOCK\b|USE\b|START\b|BEGIN\b)/i.test(head) && !head.includes('\0');
}

export function registerDatabase(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const dbOf = async (envId: number) => {
    const r = (await db.query(`SELECT name FROM databases WHERE environment_id=$1`, [envId])).rows[0];
    if (!r) throw new HttpError(404, t('This environment has no database'));
    return r.name as string;
  };

  const assertIdle = async (envId: number) => {
    if ((await db.query(`SELECT 1 FROM operations WHERE environment_id=$1 AND status IN ('queued','running')`, [envId])).rows.length) {
      throw new HttpError(409, t('An operation is running on this environment: try again in a moment'));
    }
  };

  app.get('/api/environments/:id/database/export', async (req, reply) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'database');
    const name = await dbOf(env.id);
    const release = await takeTransferSlot(db, env.client_id);
    let dump: Readable;
    try { dump = await ctx.agent.dumpDatabaseStream(name); } catch (e) { release(); throw new HttpError(422, (e as Error).message); }
    release(dump);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'database.exported', details: { streamed: true } });
    const file = `${env.slug}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.sql.gz`;
    return reply.header('content-type', 'application/gzip').header('content-disposition', `attachment; filename="${file}"`).header('cache-control', 'no-store').send(dump);
  });

  /** The dump as the request's body (filename and confirm in the address), or an older JSON call ({dataBase64}). */
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    scope.post('/api/environments/:id/database/import', { bodyLimit: Math.ceil(MAX_INLINE_BYTES * 1.4) + 4096 }, async (req) => {
      const a = me(req);
      const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'database');
      const name = await dbOf(env.id);
      const streamed = typeof (req.body as Readable | undefined)?.pipe === 'function';
      const b = z.object({ filename: z.string().max(255), confirm: z.string().optional() }).parse(streamed ? req.query : req.body);
      if (env.name === 'production' && b.confirm !== 'production') throw new HttpError(422, t('Type “production” to confirm'), { confirm: 'requis' });
      await assertIdle(env.id);
      const body = streamed ? (req.body as Readable) : Buffer.from(z.object({ dataBase64: z.string() }).parse(req.body).dataBase64, 'base64');
      const release = await takeTransferSlot(db, env.client_id);
      let file: SpooledFile | undefined;
      try {
        file = await spoolRequest(req.raw, body, await uploadMaxBytes(db));
        if (!looksLikeSql(file.head)) throw new HttpError(422, t('This file does not look like an SQL export (.sql or .sql.gz)'));
        await assertIdle(env.id); // again: the upload may have taken a while
        const pre = (await db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change',$2,$3) RETURNING id`,
          [env.id, t('Before importing {filename}', { filename: b.filename }), a.id])).rows[0];
        const full = (await db.query(`SELECT e.*, s.client_id, p.backup_retention_days FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE e.id=$1`, [env.id])).rows[0];
        try { await runBackup(ctx, full, pre.id); } catch (e) { throw new HttpError(409, t('Prior backup failed, import cancelled: {value}', { value: (e as Error).message })); }
        try {
          await ctx.agent.importDatabaseFile(name, file, (await siteDatabase(ctx, name))!, env.slug);
        } catch (e) {
          const pending = await putBack(ctx, env, pre.id, name);
          await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'database.import_failed', details: { file: b.filename, error: (e as Error).message } });
          throw new HttpError(422, t('Import failed, database put back in its previous state: {value}', { value: (e as Error).message }) + pending);
        }
        await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'database.imported', details: { file: b.filename, bytes: file.size, safetyBackupId: pre.id } });
        return { ok: true, safetyBackupId: pre.id };
      } finally { release(); await file?.remove(); }
    });
  });
}
