import type { Queryable } from '../db/index.js';
import { brandingFor, mailFooter } from './branding.js';
import { renderMailHtml } from './mail-html.js';
import { t } from '../lib/i18n.js';

/** Platform (system) mail. Every message goes through the outbox table: retries, proof of sending, no lost alerts. */
/** expiresAt: a one-time code is worth nothing after that. */
export interface MailMessage { to: string; subject: string; text: string; html?: string; expiresAt?: Date }
export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

export class LogMailer implements Mailer {
  sent: MailMessage[] = [];
  async send(msg: MailMessage) { this.sent.push(msg); }
}

type TemplateFn = (v: Record<string, any>) => { subject: string; text: string; critical?: boolean };

// Mail catalog (see conception/gestion-email.md §5.1). Never put a secret in a mail body, except the
// one-time sign-in codes of NO_IN_APP_COPY below (short-lived, masked in the outbox once sent).
/** Name of a server health check in alert subjects. */
function healthLabel(kind: string): string {
  const labels: Record<string, string> = { cpu: t('CPU saturated'), load: t('load too high'), memory: t('memory almost full'), disk: t('disk almost full'), 'disk-forecast': t('disk full soon') };
  return labels[kind] ?? kind;
}

export const TEMPLATES: Record<string, TemplateFn> = {
  'account.password_reset': (v) => ({ subject: t('Your password was reset'), text: t('Hello {name},\n\nYour password was reset by an administrator of your account. They will give you the new password through another channel.\nIf you did not ask for this, contact them.\n', { name: v.name }), critical: true }),
  'mail.blocked': (v) => ({ subject: t('E-mail sending blocked: {site}', { site: v.site }), text: t('Hello,\n\nThe site {site} ({environment}) went over its quota of {limit} e-mails per day. As a precaution, its sending is blocked: this is often the sign of a hijacked form or a compromised site.\nOur team is checking and will get back to you. You can run a security scan from the “Security” tab.\n', { site: v.site, environment: v.environment, limit: v.limit }), critical: true }),
  'site.disk_quota': (v) => ({ subject: t('Disk almost full: {site}', { site: v.site }), text: t('Hello,\n\nThe environment {environment} of {site} uses {used} MB of {limit} MB ({pct} %).\nBeyond that, file uploads and updates will fail. Delete unneeded files (manual backups, duplicate media) or move to a bigger plan.\n', { environment: v.environment, site: v.site, used: v.used, limit: v.limit, pct: v.pct }), critical: true }),
  'services.disk_quota': (v) => ({ subject: t('Disk of the services almost full: {client}', { client: v.client }), text: t('Hello,\n\nThe services of {client} use {used} MB of {limit} MB ({pct} %).\nBeyond that, no service can be added or started. Free some space in them, or move to a bigger plan.\n', { client: v.client, used: v.used, limit: v.limit, pct: v.pct }), critical: true }),
  'site.down': (v) => ({ subject: t('Site unreachable: {domain}', { domain: v.domain }), text: t('Hello,\n\n{site} ({environment}) no longer answers at https://{domain}/ for two checks in a row ({error}).\nSee the site\'s “Log” tab for the error logs. You will be told as soon as it is back.\n', { site: v.site, environment: v.environment, domain: v.domain, error: v.error }), critical: true }),
  'site.announcement': (v) => ({ subject: t('{value}: {title}', { value: v.level === 'incident' ? 'Incident' : v.level === 'maintenance' ? 'Maintenance prévue' : 'Information', title: v.title }), text: `Bonjour,\n\n${v.title}\n${v.when ? `\n${v.when}\n` : ''}${v.body ? `\n${v.body}\n` : ''}` }),
  'site.transferred': (v) => ({ subject: v.incoming ? t('New site on your account: {site}', { site: v.site }) : t('Site transferred: {site}', { site: v.site }), text: v.incoming
    ? t('Hello,\n\nThe site {site} (previously with {from}) is now attached to your account, with its environments, backups and domains.\nYour collaborators do not have access to it yet: give them rights from the Team page.\n', { site: v.site, from: v.from })
    : t('Hello,\n\nThe site {site} was transferred to the account {to}. It no longer shows in your space and your collaborators no longer have access to it.\n', { site: v.site, to: v.to }), critical: true }),
  'security.certificate': (v) => ({ subject: t('HTTPS certificate expiring soon: {domain}', { domain: v.domain }), text: t('Hello,\n\nThe certificate of {domain} ({site}, issued by {issuer}) expires in {days} day(s). It is normally renewed automatically: check that the domain still points to the server (Domains tab). Without renewal, visitors will see a security warning.\n', { domain: v.domain, site: v.site, issuer: v.issuer, days: v.days }), critical: true }),
  'server.alert': (v) => ({ subject: t('Server: {value}', { value: healthLabel(v.kind) }), text: t('Hello,\n\n{text}\n\nDetails and history: the panel\'s Server page.\n', { text: v.text }), critical: true }),
  'server.recovered': (v) => ({ subject: t('Server back to normal: {value}', { value: healthLabel(v.kind) }), text: t('Hello,\n\nThe problem that started on {since} UTC is over.\n{text}\n', { since: new Date(v.since).toLocaleString('fr-FR', { timeZone: 'UTC' }), text: v.text }) }),
  'security.host_login': (v) => ({ subject: t('SSH login to the server from a new address ({ip})', { ip: v.ip }), text: `Bonjour,\n\nConnexion SSH réussie au serveur avec le compte ${v.user}${v.method ? ` (${v.method})` : ''} depuis ${v.ip}, une adresse jamais vue jusqu'ici, le ${new Date(v.at).toLocaleString('fr-FR', { timeZone: 'UTC' })} UTC.\n\nSi ce n'est pas vous ou un membre de l'équipe : changez les clés et mots de passe SSH et consultez la page Sécurité.\n`, critical: true }),
  'site.notification': (v) => ({ subject: v.subject, text: t('Hello,\n\n{text}\n\nYou receive this message because this address is a notification channel of the environment (Monitoring tab).\n', { text: v.text }) }),
  'site.up': (v) => ({ subject: t('Site back online: {domain}', { domain: v.domain }), text: t('Hello,\n\n{site} ({environment}) answers again at https://{domain}/.\n', { site: v.site, environment: v.environment, domain: v.domain }) }),
  'cron.failed': (v) => ({ subject: t('Scheduled task failed: {job}', { job: v.job }), text: t('Hello,\n\nThe task “{job}” of {site} ({environment}) failed (code {exitCode}).\nSee its output in the “Scheduled tasks” tab. You will not be reminded while it keeps failing.\n', { job: v.job, site: v.site, environment: v.environment, exitCode: v.exitCode }), critical: false }),
  'account.invitation': (v) => ({ subject: t('Your access to the site manager'), text: t('Hello {name},\n\nAn account was created for you. Set your password with this link (valid for 48 h):\n{link}\n', { name: v.name, link: v.link }), critical: true }),
  'account.team_added': (v) => ({ subject: t('You joined the team'), text: t('Hello {name},\n\n{by} added you to the team of the site manager. Sign in with your usual account:\n{link}\n\nYou can switch between the team space and your customer space from the menu.\nIf you did not expect this, contact them.\n', { name: v.name, by: v.by, link: v.link }), critical: true }),
  'account.login_code': (v) => ({ subject: t('Your sign-in code'), text: t('Hello {name},\n\nYour sign-in code: {code}\n\nIt is valid for 10 minutes and works only once. Do not share it with anyone: our team will never ask you for it.\nIf you did not ask for this code, ignore this message: without it, nobody can sign in in your place.\n', { name: v.name, code: v.code }), critical: true }),
  'account.email_change_code': (v) => ({ subject: t('Confirm your new e-mail address'), text: t('Hello {name},\n\nYou asked to use this address for your account. Enter this code in the panel to confirm it: {code}\n\nIt is valid for 15 minutes. Until then, your account keeps its current address.\nIf you did not ask for this, ignore this message.\n', { name: v.name, code: v.code }), critical: true }),
  'account.backup_delete_code': (v) => ({
    subject: v.retention ? t('Confirm that fewer backups are kept') : t('Confirm the deletion of {count} backup(s)', { count: v.count }),
    text: v.retention ? t('Hello {name},\n\nYou asked to keep fewer backups. What it means, within the hour or in the next {days} days:\n\n{list}\n\nEnter this code in the panel to confirm: {code}\n\nIt is valid for 15 minutes, for this setting only. Do not share it with anyone.\nIf you did not ask for this, do not enter it anywhere and change your password: somebody is using your account.\n', { name: v.name, list: v.list, code: v.code, days: v.days })
      : t('Hello {name},\n\nYou asked to delete {count} backup(s) for good:\n\n{list}\n\nEnter this code in the panel to confirm: {code}\n\nIt is valid for 15 minutes, for this deletion only. Do not share it with anyone.\nIf you did not ask for this, do not enter it anywhere and change your password: somebody is using your account.\n', { name: v.name, count: v.count, list: v.list, code: v.code }),
    critical: true,
  }),
  'security.backups_deleted': (v) => ({
    subject: v.retention ? t('{by} chose to keep fewer backups', { by: v.by }) : t('{count} backup(s) deleted by {by}', { count: v.count, by: v.by }),
    text: v.retention ? t('Hello,\n\n{by} changed how long backups are kept, from {ip}. What it means, within the hour or in the next {days} days:\n\n{list}\n\nIf this was not expected, contact them right away and check the audit log: {link}\n', { by: v.by, ip: v.ip, list: v.list, link: v.link, days: v.days })
      : t('Hello,\n\n{by} deleted {count} backup(s) for good, from {ip}:\n\n{list}\n\nIf this was not expected, contact them right away and check the audit log: {link}\n', { by: v.by, count: v.count, ip: v.ip, list: v.list, link: v.link }),
    critical: true,
  }),
  'security.owner_added': (v) => ({ subject: t('New administrator of the platform: {name}', { name: v.name }), text: t('Hello,\n\n{by} gave {name} ({email}) every right on the platform, from {ip}.\n\nIf this was not expected, remove this person from the team right away: {link}\n', { by: v.by, name: v.name, email: v.email, ip: v.ip, link: v.link }), critical: true }),
  'account.email_changed': (v) => ({ subject: t('The e-mail address of your account changed'), text: t('Hello {name},\n\nYour account now uses {email} to sign in and to receive its e-mails. This address no longer opens it.\nIf this was not you, contact your administrator right away.\n', { name: v.name, email: v.email }), critical: true }),
  'account.passkey_added': (v) => ({ subject: t('New passkey on your account'), text: t('Hello {name},\n\nA passkey “{passkey}” was added to your account from {ip}.\nIf this was not you, delete it from the “My profile” page and change your password.\n', { name: v.name, passkey: v.passkey, ip: v.ip }), critical: true }),
  'account.new_login': (v) => ({ subject: t('New sign-in to your account'), text: t('Sign-in from {ip} on {at}.\nIf this was not you, change your password right away.', { ip: v.ip, at: v.at }), critical: true }),
  'deployment.failed': (v) => ({ subject: t('Deploy #{number} failed: {env}', { number: v.number, env: v.env }), text: t('Deploy #{number} of {env} failed. The site keeps running on the previous version.\n\nLog: {link}', { number: v.number, env: v.env, link: v.link }), critical: true }),
  'deployment.succeeded': (v) => ({ subject: t('Deploy #{number} succeeded: {env}', { number: v.number, env: v.env }), text: t('Deploy #{number} of {env} is online.\n{link}', { number: v.number, env: v.env, link: v.link }) }),
  'backup.failed': (v) => ({ subject: t('Backup failed: {env}', { env: v.env }), text: t('The backup of {env} failed: {error}', { env: v.env, error: v.error }), critical: true }),
  'backup.stale': (v) => ({ subject: t('No recent backup: {count} item(s)', { count: v.count }), text: t('These sites or mailboxes have had no successful backup for two days, although their automatic backups are on:\n\n{list}\n\nDetails: {link}', { list: v.list, link: v.link }), critical: true }),
  'site.suspended': (v) => ({ subject: t('Site suspended: {site}', { site: v.site }), text: t('The site {site} was suspended. Reason: {reason}', { site: v.site, reason: v.reason }), critical: true }),
  'security.token_suspended': (v) => ({ subject: t('API token suspended: {token}', { token: v.token }), text: `Bonjour ${v.name},\n\nVotre jeton d'API « ${v.token} » a été suspendu automatiquement : ${v.reason}${v.ip ? ` (dernière adresse : ${v.ip})` : ''}. Un script ou un agent IA qui l'utilise a tenté d'accéder à des ressources qui lui sont refusées.\n\nSi c'est un réglage à corriger, réactivez le jeton depuis la page « Jetons d'API ». Si vous ne reconnaissez pas cette activité, révoquez-le.\n`, critical: true }),
  'security.ai_new_ip': (v) => ({ subject: t('AI access used from a new address: {access}', { access: v.access }), text: t('Hello {name},\n\nYour AI access “{access}” was just used from {ip}, an address never seen for this access.\n\nIf this was not you or your agent, revoke it right away from the “AI agents” page and check your account\'s AI activity.\n', { name: v.name, access: v.access, ip: v.ip }), critical: true }),
  'security.alert': (v) => ({ subject: t('Security alert: {count} site(s)', { count: v.count }), text: t('{summary}\n\nDetails: {link}', { summary: v.summary, link: v.link }), critical: true }),
};

/**
 * Notification families. `locked`: cannot be turned off by customers (contract, incident duties). A member of the team
 * may turn any family off, for e-mail and for the panel's bell: it is their call, and it is written to the audit log.
 */
export const FAMILIES: Record<string, { label: string; locked: boolean }> = {
  security: { label: t('Security'), locked: true },
  server: { label: t('Servers'), locked: false },
  operations: { label: t('Operations'), locked: false },
  sites: { label: t('Sites'), locked: false },
  account: { label: t('Account'), locked: true },
};
export function familyOf(template: string): string {
  if (template.startsWith('account.')) return 'account';
  if (template.startsWith('security.') || template === 'mail.blocked') return 'security';
  if (template.startsWith('site.')) return 'sites';
  if (template.startsWith('server.')) return 'server';
  return 'operations';
}

/**
 * No in-app copy of invitations, password resets and one-time codes: they concern someone not (yet) logged in,
 * and a code must only ever reach the mailbox.
 */
const NO_IN_APP_COPY = ['account.invitation', 'account.password_reset', 'account.login_code', 'account.email_change_code', 'account.backup_delete_code'];
/** Steps of something the person (or an administrator) just asked for, and deleted backups: sent whatever the preferences. */
const ALWAYS_SENT = [...NO_IN_APP_COPY, 'account.team_added', 'account.email_changed', 'security.backups_deleted', 'security.owner_added'];
/** Mails carrying a one-time secret: their body is masked in the outbox once delivered. */
const MASK_AFTER_SEND = ['account.login_code', 'account.email_change_code', 'account.backup_delete_code'];

/** What a person receives for a family. Locked families only follow the preferences of a member of the team. */
export function wantedBy(family: string, staff: boolean, pref?: { email: boolean; in_app: boolean }) {
  if (!pref || (FAMILIES[family]?.locked && !staff)) return { email: true, in_app: true };
  return { email: pref.email, in_app: pref.in_app };
}

/**
 * Queues a mail and, when the address belongs to a user, an in-app notification, both within that person's
 * preferences. `clientId`: whose branding applies when the address is not (or no longer) the one of a user.
 */
export async function queueMail(q: Queryable, to: string, template: string, vars: Record<string, any>, opts: { clientId?: number | null } = {}) {
  const t = TEMPLATES[template];
  if (!t) throw new Error(`unknown mail template ${template}`);
  const m = t(vars);
  const family = familyOf(template);
  const user = (await q.query(`SELECT id, client_id, (role <> 'client' OR staff_role IS NOT NULL) AS staff FROM users WHERE lower(email)=lower($1)`, [to])).rows[0];
  const pref = user && !ALWAYS_SENT.includes(template)
    ? (await q.query(`SELECT email, in_app FROM notification_prefs WHERE user_id=$1 AND family=$2`, [user.id, family])).rows[0] : undefined;
  const wanted = wantedBy(family, !!user?.staff, pref);
  if (user && wanted.in_app && !NO_IN_APP_COPY.includes(template)) {
    await q.query(`INSERT INTO notifications (user_id, family, title, body, critical) VALUES ($1,$2,$3,$4,$5)`, [user.id, family, m.subject, m.text.slice(0, 2000), !!m.critical]);
  }
  if (!wanted.email) return;
  const clientId = user ? user.client_id : opts.clientId ?? null;
  await q.query(`INSERT INTO mail_outbox (to_address, template, subject, body, critical, client_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [to, template, m.subject, m.text + await mailFooter(q, clientId), !!m.critical, clientId]);
}

/** Waits between two attempts; the last one repeats until a day has passed, so that an outage of the mail provider loses no alert. */
const MAIL_BACKOFF_S = [10, 30, 60, 300, 900, 1800];
/** Errors about reaching the provider, not about one mail. */
const UNREACHABLE = ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS'];

/** How many times a mail may fail this way; no limit but the day when it certainly did not leave and may still do. */
function maxAttempts(e: { code?: string; responseCode?: number }): number {
  // Refused for good (unknown address, content): insisting harms the sender's reputation.
  if (['EENVELOPE', 'EMESSAGE'].includes(e.code ?? '') && (e.responseCode ?? 0) >= 500) return 5;
  // Cut off without an answer: the provider may already have accepted it, and would deliver each copy.
  if (['ETIMEDOUT', 'ECONNECTION'].includes(e.code ?? '')) return 8;
  return Infinity;
}

/**
 * Sends queued mails; failed ones are retried for a day, less and less often. Each mail goes as plain text plus an HTML version in
 * the recipient's branding (publicUrl serves the logo; without it the header shows the product name).
 */
export async function flushOutbox(q: Queryable, mailer: Mailer, limit = 20, publicUrl?: string): Promise<number> {
  // A one-time code that could not leave before it expired is dropped: it would only confuse.
  await q.query(`UPDATE mail_outbox SET status='failed', body=$2 WHERE status='queued' AND template = ANY($1::text[])
                   AND created_at < now() - CASE template WHEN 'account.login_code' THEN interval '10 minutes' ELSE interval '15 minutes' END`,
    [MASK_AFTER_SEND, t('[content hidden after sending: one-time code]')]);
  // Claimed with a short lease, skipping rows another panel process holds: each mail goes out once.
  const { rows } = await q.query(
    `UPDATE mail_outbox SET locked_until = now() + interval '2 minutes'
      WHERE id IN (SELECT id FROM mail_outbox WHERE status='queued' AND (locked_until IS NULL OR locked_until < now())
                    ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limit]);
  rows.sort((a: any, b: any) => a.id - b.id);
  for (const [i, m] of rows.entries()) {
    try {
      const u = (await q.query(`SELECT client_id FROM users WHERE lower(email)=lower($1)`, [m.to_address])).rows[0];
      const html = renderMailHtml(m.subject, m.body, await brandingFor(q, u ? u.client_id : m.client_id), publicUrl);
      const life = MASK_AFTER_SEND.includes(m.template) ? (m.template === 'account.login_code' ? 10 : 15) * 60_000 : null;
      await mailer.send({ to: m.to_address, subject: m.subject, text: m.body, html, ...(life ? { expiresAt: new Date(new Date(m.created_at).getTime() + life) } : {}) });
      await q.query(`UPDATE mail_outbox SET status='sent', sent_at=now(), attempts=attempts+1, locked_until=NULL,
                       body=CASE WHEN template = ANY($2::text[]) THEN $3 ELSE body END WHERE id=$1`, [m.id, MASK_AFTER_SEND, t('[content hidden after sending: one-time code]')]);
    } catch (e) {
      const wait = MAIL_BACKOFF_S[Math.min(m.attempts, MAIL_BACKOFF_S.length - 1)];
      await q.query(`UPDATE mail_outbox SET attempts=attempts+1, error=$2, locked_until=now() + ($3 || ' seconds')::interval,
                       status=CASE WHEN $4::boolean OR created_at < now() - interval '1 day' THEN 'failed' ELSE 'queued' END WHERE id=$1`,
        [m.id, String((e as Error).message).slice(0, 500), wait, m.attempts + 1 >= maxAttempts(e as { code?: string; responseCode?: number })]);
      // Provider out of reach: the others would each wait for the same timeout, holding notifications and webhooks.
      if (UNREACHABLE.includes((e as { code?: string }).code ?? '')) {
        await q.query(`UPDATE mail_outbox SET locked_until=NULL WHERE id = ANY($1::bigint[])`, [rows.slice(i + 1).map((r: any) => r.id)]);
        break;
      }
    }
  }
  return rows.length;
}

/** Recipients for an environment's notifications: client owners + staff fallback. */
export async function envRecipients(q: Queryable, clientId: number): Promise<string[]> {
  const { rows } = await q.query(`SELECT email FROM users WHERE client_id=$1 AND client_role='owner' AND NOT disabled`, [clientId]);
  return rows.map((r) => r.email);
}

/**
 * Who hears about an operation on an environment: the client's owners, plus the person who started it
 * (often an administrator working on a client's site, or on a site with no client account at all).
 * When nobody is left (a webhook deploy on a site without owners), the platform staff is told instead.
 */
/** The members of the team (owner and technicians). */
export const teamRecipients = async (q: Queryable): Promise<string[]> =>
  (await q.query(`SELECT email FROM users WHERE (role IN ('superadmin','technician') OR staff_role IS NOT NULL) AND NOT disabled`)).rows.map((r) => r.email as string);

/** One mail to each member of the team. */
export async function mailTeam(q: Queryable, template: string, data: Record<string, unknown>) {
  for (const to of await teamRecipients(q)) await queueMail(q, to, template, data);
}

export async function operationRecipients(q: Queryable, clientId: number, actorId: number | null | undefined): Promise<string[]> {
  const to = new Set(await envRecipients(q, clientId));
  if (actorId) {
    const a = (await q.query(`SELECT email FROM users WHERE id=$1 AND NOT disabled`, [actorId])).rows[0];
    if (a) to.add(a.email);
  }
  if (!to.size) {
    const { rows } = await q.query(`SELECT email FROM users WHERE (role IN ('superadmin','technician') OR staff_role IS NOT NULL) AND NOT disabled`);
    rows.forEach((r) => to.add(r.email));
  }
  return [...to];
}
