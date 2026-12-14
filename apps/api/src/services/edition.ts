import type { Ctx } from '../app-context.js';

/**
 * Compliance features (legal controls, public abuse form, notice-and-action) are always on in the cloud
 * edition, where Navirack is the host. On a self-hosted server the owner is responsible for what runs on it:
 * off by default, to switch on when hosting third-party clients. Existing installs that already
 * received abuse reports keep them on.
 */
export async function complianceEnabled(ctx: Ctx): Promise<boolean> {
  if (ctx.cfg.edition === 'cloud') return true;
  const r = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='compliance_enabled'`)).rows[0];
  if (r) return r.value === '1';
  return !!(await ctx.db.query(`SELECT 1 FROM abuse_reports LIMIT 1`)).rows.length;
}
