/**
 * Site import: a cPanel full backup or a site archive (WordPress, PHP or static) replaces an environment.
 * The archive is uploaded by SFTP into the site (or given as an https:// link, e.g. a presigned download).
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
import { t } from '../lib/i18n.js';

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
    return (await db.query(`SELECT i.id, i.source, i.status, i.report, i.error, i.safety_backup_id, i.created_at, i.finished_at, u.name AS created_by_name
                              FROM site_imports i LEFT JOIN users u ON u.id=i.created_by WHERE i.environment_id=$1 ORDER BY i.created_at DESC LIMIT 20`, [env.id])).rows;
  });

  app.post('/api/environments/:id/import', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'files');
    await assertSitePermission(db, a, env.site_id, env.client_id, 'database');
    const b = z.object({ source: importSourceSchema, confirm: z.string() }).parse(req.body);
    if (!IMPORTABLE.has(env.runtime_pack)) throw new HttpError(422, t('Import available for PHP sites (WordPress included) and static sites'));
    if (b.confirm !== env.name) throw new HttpError(422, t('Type the environment name (“{name}”) to confirm: its content will be replaced', { name: env.name }));
    await checkImportSource(a, b.source);
    if ((await db.query(`SELECT 1 FROM site_imports WHERE environment_id=$1 AND status IN ('queued','running')`, [env.id])).rows.length) throw new HttpError(409, t('An import is already running on this environment'));
    return queueImport(ctx, a, env, b.source);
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

/** Queues an import (after anything already queued on the environment: a new site imports after its first deploy). */
export async function queueImport(ctx: Ctx, a: Actor, env: { id: number; client_id: number }, source: string) {
  const { db } = ctx;
  const imp = (await db.query(`INSERT INTO site_imports (environment_id, source, created_by) VALUES ($1,$2,$3) RETURNING id, source, status, created_at`,
    [env.id, displaySource(source), a.id])).rows[0];
  // The source travels encrypted (a presigned link is a credential) and is dropped from the operation once used.
  const op = await enqueue(db, env.id, 'import', { importId: imp.id, source_enc: encryptSecret(ctx.cfg.appKey, source) }, a.id);
  await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'site.import_requested', details: { source: imp.source } });
  return { import: imp, operationId: op.id };
}

