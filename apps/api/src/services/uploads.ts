/**
 * Files sent from a browser for an import. They go piece by piece straight to the server of the site, out of its web
 * root: nothing is kept in the panel, whatever their size, and a transfer cut short goes on from the last byte received.
 * One file at a time per use and per environment.
 */
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { uploadError } from './agent-text.js';

/** Small enough for any proxy in front of the panel (Cloudflare: 100 MB) and for a slow line. */
export const PIECE_BYTES = 8 * 1024 * 1024;

/** files, database: the two halves of a site to import. sql: the database alone, for a site already here. */
export type UploadPurpose = 'files' | 'database' | 'sql';
export interface SiteUpload { id: string; environment_id: number; purpose: UploadPurpose; filename: string; size_bytes: number; received: number; modified_ms: number }

const row = (r: any): SiteUpload => ({ ...r, size_bytes: Number(r.size_bytes), received: Number(r.received), modified_ms: Number(r.modified_ms) });
export const uploadSource = (u: SiteUpload) => `upload:${u.id}`;

export async function uploadOf(ctx: Ctx, envId: number, id: string): Promise<SiteUpload> {
  const r = (await ctx.db.query(`SELECT * FROM site_uploads WHERE id=$1 AND environment_id=$2`, [id, envId])).rows[0];
  if (!r) throw new HttpError(404, t('the file sent is no longer on the server: send it again'));
  return row(r);
}

/** Opens an upload, or finds the one already begun (or finished) for the very same file. */
export async function startUpload(ctx: Ctx, env: { id: number; slug: string }, by: number, f: { purpose: UploadPurpose; filename: string; size: number; modified: number }): Promise<SiteUpload> {
  const had = (await ctx.db.query(`SELECT * FROM site_uploads WHERE environment_id=$1 AND purpose=$2`, [env.id, f.purpose])).rows.map(row)[0];
  if (had && had.filename === f.filename && had.size_bytes === f.size && had.modified_ms === f.modified) {
    // The agent knows best what it holds: an empty piece asks for it.
    const received = await ctx.agent.uploadPiece(env.slug, had.id, -1, Buffer.alloc(0)).catch(() => null);
    if (received !== null) return setReceived(ctx, had, received);
  }
  if (had) await dropUpload(ctx, env.slug, had);
  const id = randomBytes(16).toString('hex');
  try { await ctx.agent.uploadStart(env.slug, id, f.size, f.purpose); } catch (e) { throw uploadError(e); }
  return row((await ctx.db.query(`INSERT INTO site_uploads (id, environment_id, purpose, filename, size_bytes, modified_ms, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (environment_id, purpose) DO UPDATE SET id=EXCLUDED.id, filename=EXCLUDED.filename, size_bytes=EXCLUDED.size_bytes, modified_ms=EXCLUDED.modified_ms, received=0, created_by=EXCLUDED.created_by, created_at=now()
    RETURNING *`, [id, env.id, f.purpose, f.filename, f.size, f.modified, by])).rows[0]);
}

export async function setReceived(ctx: Ctx, u: SiteUpload, received: number): Promise<SiteUpload> {
  await ctx.db.query(`UPDATE site_uploads SET received=$2 WHERE id=$1`, [u.id, received]);
  return { ...u, received };
}

export async function dropUpload(ctx: Ctx, slug: string, u: Pick<SiteUpload, 'id'>): Promise<void> {
  await ctx.db.query(`DELETE FROM site_uploads WHERE id=$1`, [u.id]);
  await ctx.agent.uploadDrop(slug, u.id).catch(() => { /* the agent sweeps what is left behind */ });
}
