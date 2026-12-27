/**
 * What the panel tells Navirack Cloud beyond its servers (heartbeat v2): the health of the main server, the state of
 * the backups and of their nightly checks, security (active IP bans, security advisor) and the sites in maintenance.
 * Navirack Cloud raises its own alerts from it and shows it in the customer's area, so that a Cloud customer sees
 * the state of the whole fleet without opening each panel.
 *
 * Only counts, dates and short texts leave the panel: never a site name, an address banned, a file or a secret.
 * Each part is read on its own: one that fails is left out instead of stopping the heartbeat.
 */
import type { Ctx } from '../app-context.js';
import { getBackupPolicy } from './backup-policy.js';
import { getMailBackupPolicy, staleMailboxes } from './mail-backup.js';
import { healthChecks } from './monitoring.js';
import { securityAdvice } from './security-advisor.js';

export interface CloudReport {
  health?: { status: 'ok' | 'alert' | 'unknown'; checks: { kind: string; status: 'ok' | 'alert' | 'unknown'; value: number | null; threshold: number }[]; disk_full_in_days: number | null };
  backups?: {
    environments: number; protected: number;
    last_ok_at: string | null; failed_24h: number;
    verify_failed_7d: number; last_verified_at: string | null;
    panel_backup_ok_at: string | null; panel_backup_failed: boolean;
    /** Automatic backups switched on; when off, the date they come back by themselves, if any. */
    automatic: boolean; resume_at: string | null;
  };
  /** Hosted mailboxes (left out when there is none). late: saved by themselves, but not for two days. */
  mail_backups?: { mailboxes: number; late: number; last_ok_at: string | null; failed_24h: number; automatic: boolean };
  security?: { bans_active: number; advisor_score: number | null; advisor_failed: number; advisor_warned: number };
  sites?: { environments: number; maintenance: number };
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

async function part<T>(f: () => Promise<T | undefined>): Promise<T | undefined> {
  try { return await f(); } catch { return undefined; }
}

/** The report changes slowly and the heartbeat runs every minute: it is rebuilt at most every 5 minutes. */
let cached: { at: number; report: CloudReport } | null = null;
export const REPORT_TTL_MS = 5 * 60_000;
export function forgetCloudReport() { cached = null; }

export async function cloudReport(ctx: Ctx, now = new Date()): Promise<CloudReport> {
  if (cached && now.getTime() - cached.at < REPORT_TTL_MS) return cached.report;
  const report = await buildCloudReport(ctx, now);
  cached = { at: now.getTime(), report };
  return report;
}

export async function buildCloudReport(ctx: Ctx, now = new Date()): Promise<CloudReport> {
  const db = ctx.db;
  const [health, backups, mail_backups, security, sites] = await Promise.all([
    part(async () => {
      const checks = await healthChecks(ctx, now);
      const status = checks.some((c) => c.status === 'alert') ? 'alert' as const : checks.every((c) => c.status === 'unknown') ? 'unknown' as const : 'ok' as const;
      const forecast = checks.find((c) => c.kind === 'disk-forecast');
      return { status, checks: checks.map(({ kind, status, value, threshold }) => ({ kind, status, value, threshold })), disk_full_in_days: forecast?.value ?? null };
    }),
    part(async () => {
      const policy = await getBackupPolicy(db, now);
      const r = (await db.query(
        `SELECT (SELECT count(*)::int FROM environments) AS environments,
                (SELECT count(DISTINCT environment_id)::int FROM backups WHERE status='succeeded' AND created_at > $1::timestamptz - interval '8 days') AS protected,
                (SELECT max(finished_at) FROM backups WHERE status='succeeded') AS last_ok_at,
                (SELECT count(*)::int FROM backups WHERE status='failed' AND created_at > $1::timestamptz - interval '24 hours') AS failed_24h,
                (SELECT count(*)::int FROM backups WHERE verify_status='failed' AND verified_at > $1::timestamptz - interval '7 days') AS verify_failed_7d,
                (SELECT max(verified_at) FROM backups WHERE verify_status='ok') AS last_verified_at,
                (SELECT max(finished_at) FROM platform_backups WHERE status='succeeded' AND deleted_at IS NULL) AS panel_ok_at,
                (SELECT status FROM platform_backups WHERE status IN ('succeeded','partial','failed') ORDER BY id DESC LIMIT 1) AS panel_last`,
        [now.toISOString()])).rows[0];
      return {
        environments: r.environments, protected: r.protected, last_ok_at: iso(r.last_ok_at), failed_24h: r.failed_24h,
        verify_failed_7d: r.verify_failed_7d, last_verified_at: iso(r.last_verified_at),
        panel_backup_ok_at: iso(r.panel_ok_at), panel_backup_failed: r.panel_last === 'failed' || r.panel_last === 'partial',
        automatic: policy.enabled, resume_at: iso(policy.resumeAt),
      };
    }),
    part(async () => {
      const r = (await db.query(
        `SELECT (SELECT count(*)::int FROM mailboxes) AS mailboxes,
                (SELECT max(finished_at) FROM mail_backups WHERE status='succeeded') AS last_ok_at,
                (SELECT count(*)::int FROM mail_backups WHERE status='failed' AND created_at > $1::timestamptz - interval '24 hours') AS failed_24h`,
        [now.toISOString()])).rows[0];
      if (!r.mailboxes) return undefined;
      const automatic = (await getBackupPolicy(db, now)).enabled && (await getMailBackupPolicy(db)).enabled;
      return { mailboxes: r.mailboxes, late: automatic ? (await staleMailboxes(db, now)).length : 0, last_ok_at: iso(r.last_ok_at), failed_24h: r.failed_24h, automatic };
    }),
    part(async () => {
      const bans = (await db.query(`SELECT count(*)::int AS n FROM ip_bans WHERE lifted_at IS NULL AND (until IS NULL OR until > $1)`, [now.toISOString()])).rows[0].n;
      const advice = await part(() => securityAdvice(ctx));
      return {
        bans_active: bans, advisor_score: advice ? advice.score : null,
        advisor_failed: advice ? advice.checks.filter((c) => c.status === 'fail').length : 0,
        advisor_warned: advice ? advice.checks.filter((c) => c.status === 'warn').length : 0,
      };
    }),
    part(async () => {
      const r = (await db.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE web_rules->'maintenance'->>'enabled' = 'true')::int AS m FROM environments`)).rows[0];
      return { environments: r.n, maintenance: r.m };
    }),
  ]);
  return { health, backups, mail_backups, security, sites };
}
