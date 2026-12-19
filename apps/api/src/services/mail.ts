import type { Queryable } from '../db/index.js';
import { brandingFor, mailFooter } from './branding.js';
import { renderMailHtml } from './mail-html.js';
import { t } from '../lib/i18n.js';

/** Platform (system) mail. Every message goes through the outbox table: retries, proof of sending, no lost alerts. */
export interface MailMessage { to: string; subject: string; text: string; html?: string }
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
  'account.passkey_added': (v) => ({ subject: t('New passkey on your account'), text: t('Hello {name},\n\nA passkey “{passkey}” was added to your account from {ip}.\nIf this was not you, delete it from the “My profile” page and change your password.\n', { name: v.name, passkey: v.passkey, ip: v.ip }), critical: true }),
  'account.new_login': (v) => ({ subject: t('New sign-in to your account'), text: t('Sign-in from {ip} on {at}.\nIf this was not you, change your password right away.', { ip: v.ip, at: v.at }), critical: true }),
  'deployment.failed': (v) => ({ subject: t('Deploy #{number} failed: {env}', { number: v.number, env: v.env }), text: t('Deploy #{number} of {env} failed. The site keeps running on the previous version.\n\nLog: {link}', { number: v.number, env: v.env, link: v.link }), critical: true }),
  'deployment.succeeded': (v) => ({ subject: t('Deploy #{number} succeeded: {env}', { number: v.number, env: v.env }), text: t('Deploy #{number} of {env} is online.\n{link}', { number: v.number, env: v.env, link: v.link }) }),
  'backup.failed': (v) => ({ subject: t('Backup failed: {env}', { env: v.env }), text: t('The backup of {env} failed: {error}', { env: v.env, error: v.error }), critical: true }),
  'site.suspended': (v) => ({ subject: t('Site suspended: {site}', { site: v.site }), text: t('The site {site} was suspended. Reason: {reason}', { site: v.site, reason: v.reason }), critical: true }),
  'security.token_suspended': (v) => ({ subject: t('API token suspended: {token}', { token: v.token }), text: `Bonjour ${v.name},\n\nVotre jeton d'API « ${v.token} » a été suspendu automatiquement : ${v.reason}${v.ip ? ` (dernière adresse : ${v.ip})` : ''}. Un script ou un agent IA qui l'utilise a tenté d'accéder à des ressources qui lui sont refusées.\n\nSi c'est un réglage à corriger, réactivez le jeton depuis « Mon profil ». Si vous ne reconnaissez pas cette activité, révoquez-le.\n`, critical: true }),
  'security.ai_new_ip': (v) => ({ subject: t('AI access used from a new address: {access}', { access: v.access }), text: t('Hello {name},\n\nYour AI access “{access}” was just used from {ip}, an address never seen for this access.\n\nIf this was not you or your agent, revoke it right away from “My profile” and check your account\'s AI activity.\n', { name: v.name, access: v.access, ip: v.ip }), critical: true }),
  'security.alert': (v) => ({ subject: t('Security alert: {count} site(s)', { count: v.count }), text: t('{summary}\n\nDetails: {link}', { summary: v.summary, link: v.link }), critical: true }),
};

/** Notification families. Account and security mails cannot be turned off (contract, incident duties). */
export const FAMILIES: Record<string, { label: string; locked: boolean }> = {
  account: { label: t('Account and sign-in'), locked: true },
  security: { label: t('Security (flaws, malicious files, blocked sending)'), locked: true },
  operations: { label: t('Operations (deploys, backups, scheduled tasks)'), locked: false },
  sites: { label: t('Sites (suspension, version changes)'), locked: false },
};
export function familyOf(template: string): string {
  if (template.startsWith('account.')) return 'account';
  if (template.startsWith('security.') || template === 'mail.blocked') return 'security';
  if (template.startsWith('site.')) return 'sites';
  return 'operations';
}

/**
 * No in-app copy of invitations, password resets and sign-in codes: they concern someone not (yet) logged in,
 * and a sign-in code must only ever reach the mailbox.
 */
const NO_IN_APP_COPY = ['account.invitation', 'account.password_reset', 'account.login_code'];
/** Mails carrying a one-time secret: their body is masked in the outbox once delivered. */
const MASK_AFTER_SEND = ['account.login_code'];

/**
 * Queues a mail and, when the address belongs to a user, an in-app notification.
 * A user may opt out of e-mails of non-locked families; critical alerts still reach them in the panel.
 */
export async function queueMail(q: Queryable, to: string, template: string, vars: Record<string, any>) {
  const t = TEMPLATES[template];
  if (!t) throw new Error(`unknown mail template ${template}`);
  const m = t(vars);
  const family = familyOf(template);
  const user = (await q.query(`SELECT id FROM users WHERE lower(email)=lower($1)`, [to])).rows[0];
  if (user && !NO_IN_APP_COPY.includes(template)) {
    await q.query(`INSERT INTO notifications (user_id, family, title, body, critical) VALUES ($1,$2,$3,$4,$5)`, [user.id, family, m.subject, m.text.slice(0, 2000), !!m.critical]);
  }
  if (user && !FAMILIES[family].locked) {
    const pref = (await q.query(`SELECT email FROM notification_prefs WHERE user_id=$1 AND family=$2`, [user.id, family])).rows[0];
    if (pref && pref.email === false) return;
  }
  await q.query(`INSERT INTO mail_outbox (to_address, template, subject, body, critical) VALUES ($1,$2,$3,$4,$5)`,
    [to, template, m.subject, m.text + await mailFooter(q, to), !!m.critical]);
}

/**
 * Sends queued mails; failed ones are retried up to 5 times. Each mail goes as plain text plus an HTML version in
 * the recipient's branding (publicUrl serves the logo; without it the header shows the product name).
 */
export async function flushOutbox(q: Queryable, mailer: Mailer, limit = 20, publicUrl?: string): Promise<number> {
  // Claimed with a short lease, skipping rows another panel process holds: each mail goes out once.
  const { rows } = await q.query(
    `UPDATE mail_outbox SET locked_until = now() + interval '2 minutes'
      WHERE id IN (SELECT id FROM mail_outbox WHERE status='queued' AND attempts < 5 AND (locked_until IS NULL OR locked_until < now())
                    ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limit]);
  rows.sort((a: any, b: any) => a.id - b.id);
  for (const m of rows) {
    try {
      const u = (await q.query(`SELECT client_id FROM users WHERE lower(email)=lower($1)`, [m.to_address])).rows[0];
      const html = renderMailHtml(m.subject, m.body, await brandingFor(q, u?.client_id ?? null), publicUrl);
      await mailer.send({ to: m.to_address, subject: m.subject, text: m.body, html });
      await q.query(`UPDATE mail_outbox SET status='sent', sent_at=now(), attempts=attempts+1, locked_until=NULL,
                       body=CASE WHEN template = ANY($2::text[]) THEN $3 ELSE body END WHERE id=$1`, [m.id, MASK_AFTER_SEND, t('[content hidden after sending: one-time code]')]);
    } catch (e) {
      await q.query(`UPDATE mail_outbox SET attempts=attempts+1, locked_until=NULL, error=$2, status=CASE WHEN attempts+1>=5 THEN 'failed' ELSE 'queued' END WHERE id=$1`, [m.id, String((e as Error).message).slice(0, 500)]);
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
