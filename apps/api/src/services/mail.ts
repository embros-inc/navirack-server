import type { Queryable } from '../db/index.js';
import { brandingFor, mailFooter } from './branding.js';
import { renderMailHtml } from './mail-html.js';

/** Platform (system) mail. Every message goes through the outbox table: retries, proof of sending, no lost alerts. */
export interface MailMessage { to: string; subject: string; text: string; html?: string }
export interface Mailer {
  send(msg: MailMessage): Promise<void>;
}

export class LogMailer implements Mailer {
  sent: MailMessage[] = [];
  async send(msg: MailMessage) { this.sent.push(msg); }
}

export function smtpMailer(url: string, from: string): Mailer {
  // nodemailer is loaded on the first send only.
  let t: Promise<{ sendMail(o: object): Promise<unknown> }> | null = null;
  return { send: async (m) => {
    t ??= import('nodemailer').then((n) => n.default.createTransport(url));
    await (await t).sendMail({ from, to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) });
  } };
}

type TemplateFn = (v: Record<string, any>) => { subject: string; text: string; critical?: boolean };

// Mail catalog (see conception/gestion-email.md §5.1). Never put a secret in a mail body, except the
// one-time sign-in codes of NO_IN_APP_COPY below (short-lived, masked in the outbox once sent).
export const TEMPLATES: Record<string, TemplateFn> = {
  'account.password_reset': (v) => ({ subject: 'Votre mot de passe a été réinitialisé', text: `Bonjour ${v.name},\n\nVotre mot de passe a été réinitialisé par un administrateur de votre compte. Il vous communiquera le nouveau mot de passe par un autre canal.\nSi vous n'êtes pas à l'origine de cette demande, contactez-le.\n`, critical: true }),
  'mail.blocked': (v) => ({ subject: `Envois d'e-mails bloqués : ${v.site}`, text: `Bonjour,\n\nLe site ${v.site} (${v.environment}) a dépassé son quota de ${v.limit} e-mails par jour. Par précaution, ses envois sont bloqués : c'est souvent le signe d'un formulaire détourné ou d'un site compromis.\nNotre équipe vérifie et vous recontacte. Vous pouvez lancer une analyse de sécurité depuis l'onglet « Sécurité ».\n`, critical: true }),
  'site.disk_quota': (v) => ({ subject: `Espace disque presque plein — ${v.site}`, text: `Bonjour,\n\nL'environnement ${v.environment} de ${v.site} utilise ${v.used} Mo sur ${v.limit} Mo (${v.pct} %).\nAu-delà, les envois de fichiers et les mises à jour échoueront. Supprimez des fichiers inutiles (sauvegardes manuelles, médias en double) ou passez à un forfait supérieur.\n`, critical: true }),
  'site.down': (v) => ({ subject: `Site injoignable — ${v.domain}`, text: `Bonjour,\n\n${v.site} (${v.environment}) ne répond plus à l'adresse https://${v.domain}/ depuis deux vérifications consécutives (${v.error}).\nConsultez l'onglet « Journal » du site pour les logs d'erreurs. Vous serez prévenu dès son retour.\n`, critical: true }),
  'site.announcement': (v) => ({ subject: `${v.level === 'incident' ? 'Incident' : v.level === 'maintenance' ? 'Maintenance prévue' : 'Information'} — ${v.title}`, text: `Bonjour,\n\n${v.title}\n${v.when ? `\n${v.when}\n` : ''}${v.body ? `\n${v.body}\n` : ''}` }),
  'site.transferred': (v) => ({ subject: v.incoming ? `Nouveau site sur votre compte — ${v.site}` : `Site transféré — ${v.site}`, text: v.incoming
    ? `Bonjour,\n\nLe site ${v.site} (auparavant chez ${v.from}) est maintenant rattaché à votre compte, avec ses environnements, sauvegardes et domaines.\nVos collaborateurs n'y ont pas encore accès : attribuez leurs droits depuis la page Équipe.\n`
    : `Bonjour,\n\nLe site ${v.site} a été transféré au compte ${v.to}. Il n'apparaît plus dans votre espace et vos collaborateurs n'y ont plus accès.\n`, critical: true }),
  'security.certificate': (v) => ({ subject: `Certificat HTTPS bientôt expiré — ${v.domain}`, text: `Bonjour,\n\nLe certificat de ${v.domain} (${v.site}, émis par ${v.issuer}) expire dans ${v.days} jour(s). Il est normalement renouvelé automatiquement : vérifiez que le domaine pointe toujours vers le serveur (onglet Domaines). Sans renouvellement, les visiteurs verront une alerte de sécurité.\n`, critical: true }),
  'server.alert': (v) => ({ subject: `Serveur : ${v.kind === 'cpu' ? 'processeur saturé' : v.kind === 'memory' ? 'mémoire presque pleine' : 'disque presque plein'}`, text: `Bonjour,\n\n${v.text}\n\nDétail et historique : page Serveur du panneau.\n`, critical: true }),
  'security.host_login': (v) => ({ subject: `Connexion SSH au serveur depuis une nouvelle adresse (${v.ip})`, text: `Bonjour,\n\nConnexion SSH réussie au serveur avec le compte ${v.user}${v.method ? ` (${v.method})` : ''} depuis ${v.ip}, une adresse jamais vue jusqu'ici, le ${new Date(v.at).toLocaleString('fr-FR', { timeZone: 'UTC' })} UTC.\n\nSi ce n'est pas vous ou un membre de l'équipe : changez les clés et mots de passe SSH et consultez la page Sécurité.\n`, critical: true }),
  'site.up': (v) => ({ subject: `Site de nouveau en ligne — ${v.domain}`, text: `Bonjour,\n\n${v.site} (${v.environment}) répond de nouveau à l'adresse https://${v.domain}/.\n` }),
  'cron.failed': (v) => ({ subject: `Tâche planifiée en échec : ${v.job}`, text: `Bonjour,\n\nLa tâche « ${v.job} » de ${v.site} (${v.environment}) a échoué (code ${v.exitCode}).\nConsultez sa sortie dans l'onglet « Tâches planifiées ». Vous ne serez pas relancé tant qu'elle reste en échec.\n`, critical: false }),
  'account.invitation': (v) => ({ subject: 'Votre accès au gestionnaire de sites', text: `Bonjour ${v.name},\n\nUn compte a été créé pour vous. Définissez votre mot de passe avec ce lien (valable 48 h) :\n${v.link}\n`, critical: true }),
  'account.login_code': (v) => ({ subject: 'Votre code de connexion', text: `Bonjour ${v.name},\n\nVotre code de connexion : ${v.code}\n\nIl est valable 10 minutes et ne sert qu'une fois. Ne le communiquez à personne : notre équipe ne vous le demandera jamais.\nSi vous n'avez pas demandé ce code, ignorez ce message : sans lui, personne ne peut se connecter à votre place.\n`, critical: true }),
  'account.passkey_added': (v) => ({ subject: 'Nouvelle clé d\'accès sur votre compte', text: `Bonjour ${v.name},\n\nUne clé d'accès « ${v.passkey} » a été ajoutée à votre compte depuis ${v.ip}.\nSi ce n'est pas vous, supprimez-la depuis la page « Mon profil » et changez votre mot de passe.\n`, critical: true }),
  'account.new_login': (v) => ({ subject: 'Nouvelle connexion à votre compte', text: `Connexion depuis ${v.ip} le ${v.at}.\nSi ce n'est pas vous, changez votre mot de passe immédiatement.`, critical: true }),
  'deployment.failed': (v) => ({ subject: `Échec du déploiement #${v.number} — ${v.env}`, text: `Le déploiement #${v.number} de ${v.env} a échoué. Le site continue de fonctionner sur la version précédente.\n\nJournal : ${v.link}`, critical: true }),
  'deployment.succeeded': (v) => ({ subject: `Déploiement #${v.number} réussi — ${v.env}`, text: `Le déploiement #${v.number} de ${v.env} est en ligne.\n${v.link}` }),
  'backup.failed': (v) => ({ subject: `Sauvegarde échouée — ${v.env}`, text: `La sauvegarde de ${v.env} a échoué : ${v.error}`, critical: true }),
  'site.suspended': (v) => ({ subject: `Site suspendu — ${v.site}`, text: `Le site ${v.site} a été suspendu. Motif : ${v.reason}`, critical: true }),
  'security.token_suspended': (v) => ({ subject: `Jeton d'API suspendu — ${v.token}`, text: `Bonjour ${v.name},\n\nVotre jeton d'API « ${v.token} » a été suspendu automatiquement : ${v.reason}${v.ip ? ` (dernière adresse : ${v.ip})` : ''}. Un script ou un agent IA qui l'utilise a tenté d'accéder à des ressources qui lui sont refusées.\n\nSi c'est un réglage à corriger, réactivez le jeton depuis « Mon profil ». Si vous ne reconnaissez pas cette activité, révoquez-le.\n`, critical: true }),
  'security.ai_new_ip': (v) => ({ subject: `Accès IA utilisé depuis une nouvelle adresse — ${v.access}`, text: `Bonjour ${v.name},\n\nVotre accès IA « ${v.access} » vient d'être utilisé depuis ${v.ip}, une adresse jamais vue pour cet accès.\n\nSi ce n'est pas vous ou votre agent, révoquez-le immédiatement depuis « Mon profil » et consultez l'activité IA de votre compte.\n`, critical: true }),
  'security.alert': (v) => ({ subject: `Alerte de sécurité — ${v.count} site(s)`, text: `${v.summary}\n\nDétails : ${v.link}`, critical: true }),
};

/** Notification families. Account and security mails cannot be turned off (contract, incident duties). */
export const FAMILIES: Record<string, { label: string; locked: boolean }> = {
  account: { label: 'Compte et connexion', locked: true },
  security: { label: 'Sécurité (failles, fichiers malveillants, envois bloqués)', locked: true },
  operations: { label: 'Exploitation (déploiements, sauvegardes, tâches planifiées)', locked: false },
  sites: { label: 'Sites (suspension, changements de version)', locked: false },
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
  const { rows } = await q.query(`SELECT * FROM mail_outbox WHERE status='queued' AND attempts < 5 ORDER BY id LIMIT $1`, [limit]);
  for (const m of rows) {
    try {
      const u = (await q.query(`SELECT client_id FROM users WHERE lower(email)=lower($1)`, [m.to_address])).rows[0];
      const html = renderMailHtml(m.subject, m.body, await brandingFor(q, u?.client_id ?? null), publicUrl);
      await mailer.send({ to: m.to_address, subject: m.subject, text: m.body, html });
      await q.query(`UPDATE mail_outbox SET status='sent', sent_at=now(), attempts=attempts+1,
                       body=CASE WHEN template = ANY($2::text[]) THEN '[contenu masqué après envoi : code à usage unique]' ELSE body END WHERE id=$1`, [m.id, MASK_AFTER_SEND]);
    } catch (e) {
      await q.query(`UPDATE mail_outbox SET attempts=attempts+1, error=$2, status=CASE WHEN attempts+1>=5 THEN 'failed' ELSE 'queued' END WHERE id=$1`, [m.id, String((e as Error).message).slice(0, 500)]);
    }
  }
  return rows.length;
}

/** Recipients for an environment's notifications: client owners + staff fallback. */
export async function envRecipients(q: Queryable, clientId: number): Promise<string[]> {
  const { rows } = await q.query(`SELECT email FROM users WHERE client_id=$1 AND client_role='owner' AND NOT disabled`, [clientId]);
  return rows.map((r) => r.email);
}
