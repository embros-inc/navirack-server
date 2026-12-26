/**
 * Features that a plan can switch off for its clients. Enforced on the API for client users
 * (staff are never restricted) and used by the interface to hide what is not included.
 */
import { t } from './i18n.js';
export const FEATURES = {
  wordpress: t('Toolbox and WordPress install'),
  git: t('Deploy from Git'),
  ssh: t('SSH access'),
  cron: t('Scheduled tasks'),
  site_mail: t('Site e-mails (SMTP)'),
  mailboxes: t('Mailboxes'),
  database: t('Database tools (export, import)'),
  db_tools: t('phpMyAdmin and Adminer'),
  sync: t('Copy between environments'),
  web_rules: t('Web rules (redirects, protection)'),
  api_tokens: "Jetons d'API",
  webhooks: 'Webhooks sortants',
  dns: t('DNS management (Cloudflare or server DNS)'),
  services: t('Services (databases, applications from the catalogue)'),
  ai_agents: t('AI agents (AI accesses, MCP server)'),
} as const;
export type Feature = keyof typeof FEATURES;
export const FEATURE_KEYS = Object.keys(FEATURES) as Feature[];

const RULES: [RegExp, string | null, Feature][] = [
  [/^\/api\/environments\/\d+\/wordpress/, null, 'wordpress'],
  [/^\/api\/wordpress/, null, 'wordpress'],
  [/^\/api\/environments\/\d+\/cron/, null, 'cron'],
  [/^\/api\/cron\//, null, 'cron'],
  [/^\/api\/environments\/\d+\/mail/, null, 'site_mail'],
  [/^\/api\/(mail|mailboxes)\//, null, 'mailboxes'],
  [/^\/api\/environments\/\d+\/database\//, null, 'database'],
  [/^\/api\/environments\/\d+\/sync/, null, 'sync'],
  [/^\/api\/environments\/\d+\/web-rules/, 'PUT', 'web_rules'],
  [/^\/api\/me\/tokens/, 'POST', 'api_tokens'],
  // Those already there stay visible and removable.
  [/^\/api\/services(\/import\/\w+)?$/, 'POST', 'services'],
  [/^\/api\/me\/ai-access/, 'POST', 'ai_agents'],
  [/^\/api\/dns(\/|$)/, null, 'dns'],
];

/** Feature needed by a request, judged on its method and path (body-dependent cases are checked in the routes). */
export function featureFor(method: string, url: string): Feature | null {
  const path = url.split('?')[0];
  for (const [re, m, f] of RULES) if (re.test(path) && (!m || m === method)) return f;
  return null;
}
