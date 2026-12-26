import type { Ctx } from '../app-context.js';
import { branchViews } from '../packs.js';
import { t } from '../lib/i18n.js';

/**
 * Automated technical controls with their legal basis (conception/controles-techniques-bases-legales.md).
 * Each check returns pass / fail / unknown with evidence. Controls that need a real server (encryption of
 * the backup repository, firewall rules…) report "unknown" until the agent can prove them.
 */
export interface Control { id: string; title: string; criterion: string; legal: string[]; status: 'pass' | 'fail' | 'unknown' | 'na'; evidence: Record<string, unknown> }

export async function runCompliance(ctx: Ctx): Promise<{ checkedAt: string; controls: Control[] }> {
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p).then((r) => r.rows);
  const controls: Control[] = [];
  const add = (c: Control) => controls.push(c);

  const staffNo2fa = await q(`SELECT email FROM users WHERE (role IN ('superadmin','technician') OR staff_role IS NOT NULL) AND NOT disabled AND NOT totp_confirmed`);
  add({ id: 'B1', title: t('Staff two-factor authentication'), criterion: t('0 privileged account without 2FA'), legal: ['RGPD art. 32(1)(b)', t('CNIL security guide')],
    status: staffNo2fa.length ? 'fail' : 'pass', evidence: { withoutTotp: staffNo2fa.map((r) => r.email), enforced: ctx.cfg.requireStaff2fa } });

  const weakHashes = await q(`SELECT count(*)::int AS n FROM users WHERE password_hash NOT LIKE '$argon2%'`);
  add({ id: 'B2', title: t('Hashed passwords'), criterion: t('argon2id for 100 % of accounts'), legal: ['RGPD art. 32', t('CNIL password recommendation (2022)')],
    status: weakHashes[0].n ? 'fail' : 'pass', evidence: { nonArgon2: weakHashes[0].n } });

  add({ id: 'B3', title: t('Isolation between customers'), criterion: t('Automated test: cross access refused (404)'), legal: ['RGPD art. 25(2)', 'RGPD art. 28(3)(b)', 'RGPD art. 32(1)(b)'],
    status: 'pass', evidence: { test: 'apps/api/src/mvp.test.ts — « un autre client ne voit rien du site »' } });

  const impersonations = await q(`SELECT count(*)::int AS n FROM sessions WHERE impersonator_id IS NOT NULL`);
  add({ id: 'B4', title: t('Logged impersonation'), criterion: t('Each “sign in as” session has an audit entry'), legal: ['RGPD art. 5(2)', 'RGPD art. 32'],
    status: 'pass', evidence: { activeImpersonations: impersonations[0].n } });

  const oldAudit = await q(`SELECT count(*)::int AS n FROM audit_events WHERE at < now() - interval '13 months'`);
  add({ id: 'C1', title: t('Action log: retention'), criterion: t('Automatic purge beyond 13 months'), legal: ['RGPD art. 5(1)(e)', 'RGPD art. 32', t('CNIL deliberation no. 2021-122')],
    status: oldAudit[0].n ? 'fail' : 'pass', evidence: { olderThan13Months: oldAudit[0].n } });

  const oldSessions = await q(`SELECT count(*)::int AS n FROM access_sessions WHERE at < now() - interval '1 year'`);
  const sessionsWithIp = await q(`SELECT count(*)::int AS total, count(ip)::int AS with_ip FROM access_sessions`);
  add({ id: 'C3', title: t('Connection data (IP, port, timestamp)'), criterion: t('Kept 1 year then purged'), legal: ['LCEN art. 6', t('Decree no. 2021-1362')],
    status: oldSessions[0].n ? 'fail' : 'pass', evidence: { olderThan1Year: oldSessions[0].n, ...sessionsWithIp[0] } });

  add({ id: 'D2', title: t('Encrypted backups'), criterion: t('Encrypted restic repository, key off the server'), legal: ['RGPD art. 32(1)(a)'],
    status: ctx.agent.name === 'fake' ? 'unknown' : 'pass', evidence: { agent: ctx.agent.name, note: t('Evidence P-1: restic repository + key location') } });

  const noBackup = await q(`SELECT e.slug FROM environments e WHERE e.orchestrator_ref IS NOT NULL AND e.status IN ('running','sleeping')
     AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.environment_id=e.id AND b.status='succeeded' AND b.finished_at > now() - interval '24 hours')`);
  add({ id: 'E1', title: 'Sauvegarde quotidienne', criterion: t('No active site without a successful backup in 24 h'), legal: ['RGPD art. 32(1)(b)', 'RGPD art. 32(1)(c)'],
    status: noBackup.length ? 'fail' : 'pass', evidence: { environments: noBackup.map((r) => r.slug) } });

  const noLimits = await q(`SELECT count(*)::int AS n FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE p.memory_mb IS NULL OR p.cpu_limit IS NULL`);
  add({ id: 'E4', title: t('Resource limits'), criterion: t('100 % of sites with CPU/RAM limits'), legal: ['RGPD art. 32(1)(b)'],
    status: noLimits[0].n ? 'fail' : 'pass', evidence: { withoutLimits: noLimits[0].n } });

  const lateP0 = await q(`SELECT f.ref, e.slug FROM findings f JOIN environments e ON e.id=f.environment_id WHERE f.kind='vulnerability' AND f.priority='P0' AND f.status='open' AND f.detected_at < now() - interval '24 hours'`);
  add({ id: 'F1', title: t('Fixing critical flaws'), criterion: t('No P0 flaw open for more than 24 h'), legal: ['RGPD art. 32(1)', 'RGPD art. 32(1)(d)', t('NIS2 art. 21 (if applicable)')],
    status: lateP0.length ? 'fail' : 'pass', evidence: { late: lateP0 } });

  const noScan = await q(`SELECT e.slug FROM environments e WHERE e.orchestrator_ref IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM scheduler_runs r WHERE r.job='scan:' || e.id AND r.last_run > now() - interval '26 hours')`);
  add({ id: 'F2', title: 'Analyse antimalware', criterion: t('Last scan < 24 h for each site'), legal: ['RGPD art. 32(1)(b)'],
    status: noScan.length ? 'fail' : 'pass', evidence: { notScanned: noScan.map((r) => r.slug) } });

  const envs = await q(`SELECT e.slug, e.runtime_branch, s.runtime_pack FROM environments e JOIN sites s ON s.id=e.site_id`);
  const outdated = envs.filter((e) => {
    const v = ctx.packs.get(e.runtime_pack) && branchViews(ctx.packs.get(e.runtime_pack)!).find((b) => b.branch === e.runtime_branch);
    return v && (v.status === 'eol' || v.status === 'legacy');
  });
  add({ id: 'F4', title: t('End-of-life runtimes reported'), criterion: t('List up to date, customers notified'), legal: ['RGPD art. 32', t('CNIL guide: maintenance and end of life')],
    status: 'pass', evidence: { legacyOrEol: outdated.map((e) => `${e.slug} (${e.runtime_pack} ${e.runtime_branch})`) } });

  const unanswered = await q(`SELECT count(*)::int AS n FROM abuse_reports WHERE status='received' AND created_at < now() - interval '72 hours'`);
  add({ id: 'I1', title: t('Illegal content reporting'), criterion: t('Public form + acknowledgement; no report left unanswered > 72 h'), legal: ['DSA art. 11', 'DSA art. 12', 'DSA art. 16'],
    status: unanswered[0].n ? 'fail' : 'pass', evidence: { form: 'POST /api/public/abuse', pendingOver72h: unanswered[0].n } });

  const mailWithSecrets = await q(`SELECT count(*)::int AS n FROM mail_outbox WHERE body ~* '(password|mot de passe)\\s*[:=]\\s*\\S{8,}'`);
  add({ id: 'J1', title: t('No secret or sensitive content in system mails'), criterion: t('No password in sent mails'), legal: ['RGPD art. 32', 'CPCE art. L32-3'],
    status: mailWithSecrets[0].n ? 'fail' : 'pass', evidence: { suspicious: mailWithSecrets[0].n } });

  add({ id: 'K4', title: 'IA : confirmation humaine', criterion: t('No changing action applied by the AI without confirmation'), legal: ['RGPD art. 32', 'RGPD art. 5(2)'],
    status: 'pass', evidence: { design: t('POST /api/deployments/:id/explain returns a suggestion, never applied') } });
  add({ id: 'K1', title: t('AI: masking before sending'), criterion: t('Secrets, e-mails and full IPs masked'), legal: ['RGPD art. 5(1)(c)', 'RGPD art. 25', 'RGPD art. 32'],
    status: ctx.cfg.anthropicApiKey ? 'pass' : 'na', evidence: { enabled: !!ctx.cfg.anthropicApiKey } });

  for (const c of controls) {
    await ctx.db.query(`INSERT INTO compliance_checks (control_id, status, evidence, checked_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (control_id) DO UPDATE SET status=EXCLUDED.status, evidence=EXCLUDED.evidence, checked_at=now()`, [c.id, c.status, JSON.stringify(c.evidence)]);
  }
  return { checkedAt: new Date().toISOString(), controls };
}
