/**
 * Features that a plan can switch off for its clients. Enforced on the API for client users
 * (staff are never restricted) and used by the interface to hide what is not included.
 */
export const FEATURES = {
  wordpress: 'Boîte à outils et installation WordPress',
  git: 'Déploiement depuis Git',
  ssh: 'Accès SSH',
  cron: 'Tâches planifiées',
  site_mail: 'E-mails des sites (SMTP)',
  mailboxes: 'Boîtes mail',
  database: 'Outils de base de données (export, import)',
  sync: 'Copie entre environnements',
  web_rules: 'Règles web (redirections, protection)',
  api_tokens: "Jetons d'API",
  webhooks: 'Webhooks sortants',
  dns: 'Gestion DNS (Cloudflare ou DNS du serveur)',
  ai_agents: 'Agents IA (accès IA, serveur MCP)',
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
  [/^\/api\/me\/ai-access/, 'POST', 'ai_agents'],
  [/^\/api\/dns(\/|$)/, null, 'dns'],
];

/** Feature needed by a request, judged on its method and path (body-dependent cases are checked in the routes). */
export function featureFor(method: string, url: string): Feature | null {
  const path = url.split('?')[0];
  for (const [re, m, f] of RULES) if (re.test(path) && (!m || m === method)) return f;
  return null;
}
