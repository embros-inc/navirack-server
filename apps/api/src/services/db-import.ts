/**
 * Database import: the export sent in pieces (services/uploads.ts) replaces the database of a site, in the background.
 * Checked before anything is touched, then: safety backup, load, addresses and table prefix of WordPress. A failure at any
 * moment, a restart included, puts the site back as it was.
 */
import type { Ctx } from '../app-context.js';
import type { DatabaseLoadReport } from '../agent.js';
import { audit, HttpError } from '../lib/core.js';
import { getResources } from '../lib/resources.js';
import { t } from '../lib/i18n.js';
import { followSite, reportPhase } from './op-progress.js';
import { markWriting, putBack, requestedByStaff, runBackup } from './operations.js';
import { agentText } from './agent-text.js';
import { siteDatabase } from './site-database.js';
import { dropUpload } from './uploads.js';
import { databaseHostOf } from '../lib/database-address.js';

export interface DatabaseImportPayload {
  uploadId: string; filename: string; size: number; replace: boolean; addresses: boolean; prefix: string | null;
  /** Filled in as the work goes: the prefixes to choose from, or what was done. */
  choices?: string[]; report?: DatabaseLoadReport;
  /** Safety backup, to go back to later. */
  backupId?: number;
}

export async function runDatabaseImport(ctx: Ctx, env: any, op: { id: number; payload: DatabaseImportPayload; requested_by: number | null }) {
  const p = op.payload;
  const by = op.requested_by;
  const keep = (part: Partial<DatabaseImportPayload>) => ctx.db.query(`UPDATE operations SET payload = payload || $2::jsonb WHERE id=$1`, [op.id, JSON.stringify(part)]);
  const name = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0]?.name as string | undefined;
  const account = await siteDatabase(ctx, name);
  // The host itself may go over a plan; a customer may not.
  const maxBytes = await requestedByStaff(ctx, by) ? undefined : env.disk_mb * 1048576;
  if (!name || !account) throw new Error(t('This environment has no database'));
  const main = (env.domains as string[]).find((d) => !d.endsWith('.localhost')) ?? env.domains[0];
  const load = { uploadId: p.uploadId, replace: p.replace, addresses: p.addresses && !!main, prefix: p.prefix ?? '', url: main ? `https://${main}` : '', maxBytes, db: { host: databaseHostOf(env), ...account } };
  try {
    // A file that will not do is refused here: nothing was changed, there is nothing to put back.
    await reportPhase(ctx.db, op.id, 'check');
    const found = await followSite(ctx, op.id, env.slug, ctx.agent.checkDatabase(env.slug, load));
    if (p.replace && found.wordpress && !found.prefix && found.prefixes.length > 1) {
      await keep({ choices: found.prefixes });
      throw new Error(t('This file holds several WordPress sites: choose the one to use'));
    }
    const pre = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change',$2,$3) RETURNING id`,
      [env.id, t('Before importing {filename}', { filename: p.filename }), by])).rows[0];
    await runBackup(ctx, env, pre.id, op.id);
    await keep({ backupId: pre.id });
    await markWriting(ctx, op.id, pre.id);
    let report: DatabaseLoadReport;
    try {
      await reportPhase(ctx.db, op.id, 'load');
      // The account is read again: a password changed during the check or the backup is the one that counts.
      report = await followSite(ctx, op.id, env.slug, ctx.agent.loadDatabase(env.slug, { ...load, db: { ...load.db, ...(await siteDatabase(ctx, name))! } }));
    } catch (e) {
      const pending = await putBack(ctx, env, pre.id, name);
      throw new Error(t('Import failed, database put back in its previous state: {value}', { value: agentText((e as Error).message) }) + pending);
    }
    await keep({ report });
    // Kept when the import fails, so that nothing has to be sent again.
    await dropUpload(ctx, env.slug, { id: p.uploadId }).catch((e) => console.error(`${env.slug}: file sent for the import not removed`, e));
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'database.imported', details: { file: p.filename, bytes: p.size, tables: report.tables, safetyBackupId: pre.id } });
  } catch (e) {
    (e as Error).message = agentText((e as Error).message);
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'database.import_failed', details: { file: p.filename, error: (e as Error).message } });
    throw e;
  }
}

/** Whether an export of this size can be imported here; the panel's owner sets the limit (Resources). */
export async function assertDatabaseImport(ctx: Ctx, env: { id: number }, size: number) {
  if (!(await ctx.db.query(`SELECT 1 FROM databases WHERE environment_id=$1`, [env.id])).rows.length) throw new HttpError(422, t('This environment has no database'));
  const max = (await getResources(ctx.db)).dbImportMaxMb;
  if (size > max * 1024 * 1024) throw new HttpError(413, t('This file is larger than the limit set for database imports ({max} MB): the administrator of the server can raise it in Server > Resources', { max }));
}
