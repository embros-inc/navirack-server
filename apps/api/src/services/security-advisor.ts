/**
 * Security advisor: a short list of checks on the platform's settings and state, each with what to do and where.
 * Read from the database and the configuration only (no call to the servers), so it answers at once.
 * Score: 100, minus 20 per failed check and 7 per warning.
 */
import type { Ctx } from '../app-context.js';
import { t } from '../lib/i18n.js';
import { egressPolicy, loadEgressPolicy, parseNetwork } from '../lib/egress.js';
import { getBackupPolicy } from './backup-policy.js';
import { getBanSettings } from './ip-bans.js';
import { domainConflicts } from '../lib/domain-claims.js';

export type AdviceStatus = 'ok' | 'warn' | 'fail';
export interface Advice { id: string; status: AdviceStatus; title: string; detail: string; to?: string }

const n = (r: { rows: any[] }) => Number(r.rows[0]?.n ?? 0);

export async function securityAdvice(ctx: Ctx): Promise<{ score: number; checks: Advice[] }> {
  const { db } = ctx;
  const checks: Advice[] = [];
  const add = (id: string, status: AdviceStatus, title: string, detail: string, to?: string) => checks.push({ id, status, title, detail, to });

  // Team accounts without a second factor.
  const no2fa = (await db.query(
    `SELECT u.email, COALESCE(u.staff_role, u.role) AS role FROM users u
      WHERE (u.role IN ('superadmin','technician') OR u.staff_role IS NOT NULL) AND NOT u.disabled AND NOT COALESCE(u.is_service, false)
        AND NOT u.totp_confirmed AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id=u.id) ORDER BY u.id`)).rows;
  const owners = no2fa.filter((u: any) => u.role === 'superadmin');
  add('staff-2fa', owners.length ? 'fail' : no2fa.length ? 'warn' : 'ok', t('Second factor for the team'),
    no2fa.length ? t('{count} team account(s) sign in with a password only: {emails}.', { count: no2fa.length, emails: no2fa.slice(0, 5).map((u: any) => u.email).join(', ') })
      : t('Every team account has a two-factor code or a passkey.'), '/team');

  // The panel over HTTPS.
  let https = false;
  try { https = new URL(ctx.cfg.publicUrl).protocol === 'https:'; } catch { /* not set */ }
  add('panel-https', https ? 'ok' : 'fail', t('Panel served over HTTPS'),
    https ? t('Sessions and passwords travel encrypted.') : t('The panel address is not https://: give the panel a domain so that it gets a certificate.'), '/server');

  // Automatic IP bans.
  const bans = await getBanSettings(db);
  add('ip-bans', bans.enabled ? 'ok' : 'warn', t('Banning after failed sign-ins'),
    bans.enabled ? t('On: addresses that keep failing are banned on the panel and every server.') : t('Off: password guessing on SFTP, SSH and WordPress is not stopped.'), '/security/blocked');
  const syncRaw = (await db.query(`SELECT value, updated_at FROM navirack_meta WHERE key='ip-bans-sync'`)).rows[0];
  if (bans.enabled && syncRaw) {
    let servers: Record<string, string> = {};
    try { servers = JSON.parse(syncRaw.value).servers ?? {}; } catch { /* none */ }
    const behind = Object.entries(servers).filter(([, v]) => !/^\d+$/.test(String(v)) && v !== 'offline');
    if (behind.length) add('ip-bans-sync', 'warn', t('Bans on the servers'), t('Not applied on: {servers}.', { servers: behind.map(([k, v]) => `${k} (${v})`).join(', ') }), '/security/blocked');
  }

  // Domains: none of the platform's own hosts on a site or service, no host served twice (lib/domain-claims.ts).
  const conflicts = await domainConflicts(db, ctx.cfg.publicUrl);
  add('domain-claims', conflicts.length ? 'fail' : 'ok', t('Domains of the sites and services'),
    conflicts.length ? t('Remove these domains from the sites or services that hold them: {domains}.', { domains: conflicts.slice(0, 5).map((c) => `${c.domain} (${c.reason === 'reserved' ? t('address of the platform') : t('served twice')})`).join(', ') })
      : t('No site or service holds the panel\'s address or a domain served elsewhere.'), '/sites');

  // Outgoing requests.
  await loadEgressPolicy(db);
  const wide = egressPolicy().allowNetworks.filter((s) => { const x = parseNetwork(s); return x && x.prefix < (x.family === 'ipv4' ? 16 : 48); });
  add('egress', wide.length ? 'warn' : 'ok', t('Outgoing requests'),
    wide.length ? t("Wide private networks are open to customers' webhooks: {networks}.", { networks: wide.join(', ') }) : t('Webhooks and checks cannot reach your internal network.'), '/security/egress');

  // Open vulnerabilities and malware.
  const crit = n(await db.query(`SELECT count(*)::int AS n FROM findings WHERE status IN ('open','fixing') AND kind='vulnerability' AND priority IN ('P0','P1')`));
  add('vulnerabilities', crit ? 'fail' : 'ok', t('Urgent vulnerabilities'),
    crit ? t('{count} urgent flaw(s) are open on the sites.', { count: crit }) : t('No urgent flaw is open.'), '/security');
  const malware = n(await db.query(`SELECT count(*)::int AS n FROM findings WHERE status='open' AND kind='malware'`));
  add('malware', malware ? 'fail' : 'ok', t('Suspicious files'),
    malware ? t('{count} suspicious file(s) found and not handled yet.', { count: malware }) : t('No suspicious file waiting.'), '/security');

  // Backups: switched on, recent, and stored off the server.
  const policy = await getBackupPolicy(db);
  const off = n(await db.query(`SELECT count(*)::int AS n FROM environments WHERE status='running' AND backup_off`));
  add('backups-automatic', !policy.enabled ? 'fail' : off ? 'warn' : 'ok', t('Automatic backups'),
    !policy.enabled ? t('Automatic backups are switched off for the whole platform: nothing new is saved.')
      : off ? t('{count} running site environment(s) have their automatic backups switched off.', { count: off }) : t('Automatic backups are on for every running site.'), '/backups');
  const stale = n(await db.query(
    `SELECT count(*)::int AS n FROM environments e WHERE e.status='running'
        AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.environment_id=e.id AND b.status='succeeded' AND b.created_at > now() - interval '48 hours')`));
  add('backups-recent', stale ? 'warn' : 'ok', t('Recent backups'),
    stale ? t('{count} running site environment(s) have no successful backup in the last 48 hours.', { count: stale }) : t('Every running site has a backup from the last 48 hours.'), '/backups');
  const local = n(await db.query(`SELECT count(*)::int AS n FROM environments WHERE status='running' AND backup_target_id IS NULL`));
  add('backups-offsite', local ? 'warn' : 'ok', t('Backups off the server'),
    local ? t('{count} environment(s) keep their backups only on the server disk: a lost server loses them too.', { count: local }) : t('Every running site sends its backups to another place.'), '/backups');

  // The panel itself: a recent backup of its database and secrets, kept off the server.
  const panel = (await db.query(
    `SELECT p.created_at, t.provider FROM platform_backups p LEFT JOIN backup_targets t ON t.id=p.target_id
      WHERE p.panel_ref IS NOT NULL AND p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 1`)).rows[0];
  const fresh = panel && Date.now() - new Date(panel.created_at).getTime() < 48 * 3600_000;
  const offsite = panel && panel.provider && panel.provider !== 'local';
  add('panel-backup', !fresh ? 'fail' : !offsite ? 'warn' : 'ok', t('Backup of the panel'),
    !fresh ? t('No backup of the panel in the last 48 hours: a lost server would lose the accounts, customers and settings.')
      : !offsite ? t('The panel is backed up on this server only: choose an S3 destination for the nightly backup and keep the recovery kit elsewhere.')
        : t('The panel is backed up every night off this server.'), '/backups');

  const score = Math.max(0, 100 - checks.filter((c) => c.status === 'fail').length * 20 - checks.filter((c) => c.status === 'warn').length * 7);
  return { score, checks };
}
