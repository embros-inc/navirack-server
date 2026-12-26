/**
 * Site import: a cPanel full backup or a site archive (WordPress, PHP or static) replaces an environment.
 * The archive and its database are sent from the browser (routes/uploads.ts); or a single archive is uploaded by SFTP
 * into the site, or given as an https:// link, e.g. a presigned download.
 * The run happens in the background: safety backup, import, automatic restore on failure.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertSitePermission, envFor, isStaff } from '../app-context.js';
import { customerHostAllowed } from '../lib/egress.js';
import { isLocalHost } from '../lib/local-host.js';
import { audit, encryptSecret, HttpError } from '../lib/core.js';
import { enqueue } from '../services/operations.js';
import { uploadOf, uploadSource } from '../services/uploads.js';
import { assertNoImport } from './uploads.js';
import { t } from '../lib/i18n.js';
import { assertNotMoving } from '../services/server-move.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const ARCHIVE = /\.(tar|tar\.gz|tgz|zip)$/i;
const IMPORTABLE = new Set(['php', 'static']);

/** What is shown and stored about a source: never the query string or credentials of a link. */
export function displaySource(s: string): string {
  if (!s.startsWith('https://')) return s;
  const u = new URL(s);
  return `${u.origin}${u.pathname}${u.search ? '?…' : ''}`;
}

export function registerImports(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/environments/:id/imports', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'files');
    return (await db.query(`SELECT i.id, i.source, i.status, i.report, i.error, i.safety_backup_id, i.created_at, i.finished_at, u.name AS created_by_name,
                                    (SELECT o.payload->'progress' FROM operations o WHERE o.environment_id=i.environment_id AND o.kind='import' AND (o.payload->>'importId')::int=i.id ORDER BY o.id DESC LIMIT 1) AS progress
                              FROM site_imports i LEFT JOIN users u ON u.id=i.created_by WHERE i.environment_id=$1 ORDER BY i.created_at DESC LIMIT 20`, [env.id])).rows;
  });

  app.post('/api/environments/:id/import', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'files');
    await assertSitePermission(db, a, env.site_id, env.client_id, 'database');
    const b = z.object({ source: importSourceSchema.optional(), files_upload: z.string().optional(), database_upload: z.string().optional(), confirm: z.string() }).parse(req.body);
    if (env.client_status !== 'active') throw new HttpError(423, 'Client suspendu : fichiers en lecture seule');
    assertImportable(env);
    if (b.confirm !== env.name) throw new HttpError(422, t('Type the environment name (“{name}”) to confirm: its content will be replaced', { name: env.name }));
    if (!b.files_upload === !b.source || (b.database_upload && !b.files_upload)) throw new HttpError(422, t('Choose the files of the site to import'));
    await assertNoImport(ctx, env.id);
    if (b.source) {
      await checkImportSource(a, b.source);
      return queueImport(ctx, a, env, b.source);
    }
    const sent = [await uploadOf(ctx, env.id, b.files_upload!), ...(b.database_upload ? [await uploadOf(ctx, env.id, b.database_upload)] : [])];
    if (sent[0].purpose !== 'files' || (sent[1] && sent[1].purpose !== 'database')) throw new HttpError(422, t('Choose the files of the site to import'));
    for (const u of sent) if (u.received !== u.size_bytes) throw new HttpError(409, t('{name} has not been fully sent yet', { name: u.filename }));
    if (sent[1] && !(await db.query(`SELECT 1 FROM databases WHERE environment_id=$1`, [env.id])).rows.length) throw new HttpError(422, t('this site has no database: only its files can be imported'));
    return queueImport(ctx, a, env, uploadSource(sent[0]), { label: sent.map((u) => u.filename).join(' + '), dbSource: sent[1] && uploadSource(sent[1]), uploads: sent.map((u) => u.id) });
  });
}

/** Archive to import: a path in the site (uploaded by SFTP) or an https:// link the server downloads. */
export const importSourceSchema = z.string().trim().min(2).max(2000)
  .refine((s) => !s.includes('\0') && (s.startsWith('/') || s.startsWith('https://')), t('Path in the site (starting with /) or https:// link'));

/** Checks an import source before anything is queued: archive name, no credentials, no private address for customers. */
export async function checkImportSource(a: Actor, source: string): Promise<void> {
  let pathPart = source;
  if (source.startsWith('https://')) {
    let u: URL;
    try { u = new URL(source); } catch { throw new HttpError(422, 'Lien invalide'); }
    if (u.username || u.password) throw new HttpError(422, t('No credentials in the link: use a temporary download link'));
    // The server downloads the archive itself: a customer's link cannot point at its machine or private network.
    if (!isStaff(a) && (isLocalHost(u.hostname) || !(await customerHostAllowed(u.hostname)))) throw new HttpError(422, t('private or local address refused'));
    pathPart = u.pathname;
  } else if (/(^|\/)\.\.(\/|$)/.test(source)) throw new HttpError(422, 'Chemin invalide');
  if (!ARCHIVE.test(pathPart)) throw new HttpError(422, t('Archive expected: .tar, .tar.gz, .tgz or .zip (full cPanel backup accepted)'));
}

export const canImportInto = (runtimePack: string) => IMPORTABLE.has(runtimePack);

/** The web root of a Git site comes from its repository: files put there would vanish at the next deploy. */
export function assertImportable(env: { runtime_pack: string; mode: string }) {
  if (!IMPORTABLE.has(env.runtime_pack)) throw new HttpError(422, t('Import available for PHP sites (WordPress included) and static sites'));
  if (env.mode === 'git') throw new HttpError(422, t('The files of this site come from its Git repository: change them there'));
}

/** Queues an import, after anything already queued on the environment. */
export async function queueImport(ctx: Ctx, a: Actor, env: { id: number; client_id: number }, source: string, sent?: { label: string; dbSource?: string; uploads: string[] }) {
  const { db } = ctx;
  await assertNotMoving(db, env.id);
  const imp = (await db.query(`INSERT INTO site_imports (environment_id, source, created_by) VALUES ($1,$2,$3) RETURNING id, source, status, created_at`,
    [env.id, sent?.label ?? displaySource(source), a.id])).rows[0];
  // The source travels encrypted (a presigned link is a credential) and is dropped from the operation once used.
  const op = await enqueue(db, env.id, 'import', { importId: imp.id, source_enc: encryptSecret(ctx.cfg.appKey, source), dbSource: sent?.dbSource, uploads: sent?.uploads }, a.id);
  await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'site.import_requested', details: { source: imp.source } });
  return { import: imp, operationId: op.id };
}

