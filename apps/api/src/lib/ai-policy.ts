/**
 * Risk levels of the API routes for AI accesses (personal tokens « nvk_ai_… » made for an agent).
 *
 *   N0 read · N1 benign action · N2 reversible action with impact · N3 sensitive (human approval, phase 2) · N4 never.
 *
 * Refusal by default: a route that no rule below names is N4 for an AI access, so a new route stays closed to agents
 * until someone classifies it here (ai-access.test.ts lists the classification of every registered route).
 * Rules match Fastify's route pattern (`/api/environments/:id/backups`), first match wins.
 */
import { t } from './i18n.js';

export const LEVELS = [0, 1, 2, 3, 4] as const;
export type Level = (typeof LEVELS)[number];
export const LEVEL_LABELS: Record<Level, string> = {
  0: t('N0 — read'), 1: t('N1 — harmless action'), 2: t('N2 — reversible action'), 3: t('N3 — sensitive action'), 4: t('N4 — forbidden to agents'),
};
/** Highest level an AI access may be given. N3 actions are each held until the owner approves them in the panel
 *  (passkey or TOTP, routes/ai-approvals.ts); such an access needs an owner with one of those factors. */
export const MAX_GRANTABLE_LEVEL: Level = 3;

type Rule = [method: string, route: string, level: Level, opts?: { productionLevel?: Level; byAction?: Record<string, Level> }];

const ENV = '/api/environments/:id';
export const RULES: Rule[] = [
  // ---------------------------------------------------------------- N0: reads that reveal no secret and no raw data
  ['GET', '/api/me', 0], ['GET', '/api/features', 0], ['GET', '/api/branding', 0], ['GET', '/api/appearance', 0],
  ['GET', '/api/announcements/active', 0], ['GET', '/api/dashboard', 0], ['GET', '/api/notifications', 0],
  ['GET', '/api/sites', 0], ['GET', '/api/sites/:siteId', 0], ['GET', '/api/sites/:id', 0],
  ['GET', ENV, 0],
  ...(['settings', 'security', 'sensitive-files', 'services', 'revisions', 'restores/open', 'deployments', 'domains', 'journal', 'backups',
    'backup-settings', 'operations', 'web-rules', 'wordpress', 'files', 'cron', 'cloudflare', 'usage', 'uptime', 'logs', 'http-check', 'imports', 'wordpress/live', 'monitoring']
    .map((p) => ['GET', `${ENV}/${p}`, 0] as Rule)),
  ['GET', '/api/deployments/:id', 0], ['GET', '/api/deployments/:id/logs', 0], ['GET', '/api/cron/:id/runs', 0],
  ['GET', '/api/backups/:id/files', 0],
  ['GET', '/api/security', 0], ['GET', '/api/wordpress', 0], ['GET', '/api/usage/top', 0], ['GET', '/api/uptime/down', 0],
  ['GET', '/api/dns', 0], ['GET', '/api/dns/accounts/:id/zones', 0], ['GET', '/api/dns/zones/:id/records', 0], ['GET', '/api/dns/zones/:id/security', 0],
  ['GET', '/api/plans', 0], ['GET', '/api/clients', 0], ['GET', '/api/clients/:id', 0],
  ['GET', '/api/server', 0], ['GET', '/api/server/metrics', 0], ['GET', '/api/servers', 0], ['GET', '/api/servers/:id', 0],
  ['GET', '/api/audit', 0], ['GET', '/api/me/ai-activity', 0], ['GET', '/api/me/ai-context', 0], ['GET', '/api/me/ai-journal', 0],
  ['POST', '/api/mcp', 0], ['GET', '/api/mcp', 0], ['DELETE', '/api/mcp', 0],
  // Autonomous deployment (routes/ai-deploy.ts): analysis, plans and checks have no effect.
  ['POST', '/api/ai/analyze', 0], ['POST', '/api/ai/plans', 0], ['GET', '/api/ai/plans/:id', 0],
  ['GET', '/api/ai/sources', 0], ['GET', '/api/ai/services/:id', 0], ['GET', '/api/git-credentials', 0], ['GET', '/api/registry-credentials', 0],
  ['GET', '/api/forge-connections', 0], ['GET', '/api/forge-connections/:id/repos', 0],
  ['GET', `${ENV}/verify`, 0], ['GET', `${ENV}/diagnose`, 0], ['GET', '/api/secret-requests/:id', 0],

  // ---------------------------------------------------------------- N1: benign actions (a backup, a restart, a run)
  ['POST', `${ENV}/backups`, 1],
  ['POST', `${ENV}/actions/:action`, 1, { byAction: { restart: 1, start: 1, stop: 2 } }],
  ['POST', '/api/cron/:id/run', 1],
  ['POST', `${ENV}/security/scan`, 1],
  ['POST', `${ENV}/deployments`, 1, { productionLevel: 2 }],
  ['POST', '/api/deployments/:id/cancel', 1],
  ['POST', `${ENV}/secret-requests`, 1],                 // only asks: the owner types the values in the panel

  // ---------------------------------------------------------------- N2: reversible, with a safety net already in place
  ['PATCH', `${ENV}/settings`, 2],                      // revisions, restorable
  ['POST', `${ENV}/revisions/:number/restore`, 2],
  ['PUT', `${ENV}/web-rules`, 2],
  ['POST', `${ENV}/wordpress/update`, 2],                // backup first, automatic rollback
  ['POST', `${ENV}/wordpress/maintenance`, 2],
  ['POST', '/api/deployments/:id/rollback', 2],
  ['POST', '/api/ai/plans/:id/apply', 2],                // signed plan shown first; a new site or a redeploy, never a domain change
  ['PUT', `${ENV}/build`, 2],                             // build mode, applies at the next deploy
  ['POST', '/api/backups/:id/restore-path', 2],           // current state saved first, 7 days to go back
  ['POST', '/api/restores/:id/keep', 2], ['POST', '/api/restores/:id/revert', 2],

  // ---------------------------------------------------------------- N3: sensitive, need a human approval (phase 2)
  ['POST', '/api/backups/:id/restore', 3],
  ['POST', `${ENV}/database/import`, 3],
  ['POST', `${ENV}/sync`, 3],
  ['PUT', `${ENV}/domains`, 3],
  ['PATCH', `${ENV}/variables`, 3],
  ['POST', `${ENV}/cron`, 3], ['PUT', '/api/cron/:id', 3], ['DELETE', '/api/cron/:id', 3],
  ['PUT', `${ENV}/files/content`, 3], ['POST', `${ENV}/files/upload`, 3], ['POST', `${ENV}/files/rename`, 3], ['POST', `${ENV}/files/mkdir`, 3],
  ['POST', '/api/dns/zones/:id/records', 3], ['PUT', '/api/dns/zones/:id/records/:rid', 3], ['DELETE', '/api/dns/zones/:id/records/:rid', 3],
  ['POST', '/api/dns/zones/:id/point', 3], ['PUT', '/api/dns/zones/:id/security', 3], ['POST', '/api/dns/zones/:id/purge', 3],
  ['POST', `${ENV}/wordpress/plugins/:slug`, 3], ['PUT', `${ENV}/wordpress/auto-update`, 3], ['PUT', `${ENV}/monitoring`, 3],
  ['PUT', `${ENV}/sleep`, 3], ['PUT', `${ENV}/runtime`, 3], ['PUT', `${ENV}/backup-settings`, 3],
  ['POST', '/api/wordpress/update-all', 3],
  // Everything else is N4: accounts, access, secrets, downloads, deletions, terminal, modules, licences, servers…
];

const index = new Map<string, Rule>();
for (const r of RULES) if (!index.has(`${r[0]} ${r[1]}`)) index.set(`${r[0]} ${r[1]}`, r);

/** Level of a request. `route` is Fastify's pattern, `params` its values; isProduction is asked only when it matters. */
export async function levelOf(method: string, route: string | undefined, params: Record<string, string>, isProduction: () => Promise<boolean>): Promise<Level> {
  const m = method === 'HEAD' ? 'GET' : method;
  const r = route ? index.get(`${m} ${route}`) : undefined;
  if (!r) return 4;
  const [, , base, opts] = r;
  if (opts?.byAction) return opts.byAction[params.action] ?? 4;
  if (opts?.productionLevel !== undefined && await isProduction()) return Math.max(base, opts.productionLevel) as Level;
  return base;
}

/** Static level of a route (for listings and tests), without the per-request adjustments. */
export const staticLevel = (method: string, route: string): Level => index.get(`${method} ${route}`)?.[2] ?? 4;

/** IPv4/IPv6 address or IPv4 CIDR allowed by a list (empty list: all). */
export function ipAllowed(ip: string | null, list: string[]): boolean {
  if (!list.length) return true;
  if (!ip) return false;
  const v4 = (s: string) => { const p = s.split('.').map(Number); return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3] : null; };
  const addr = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  for (const entry of list) {
    if (entry === addr) return true;
    const [net, bits] = entry.split('/');
    const a = v4(addr), n = v4(net), b = Number(bits);
    if (a !== null && n !== null && Number.isInteger(b) && b >= 0 && b <= 32) {
      const mask = b === 0 ? 0 : (~0 << (32 - b)) >>> 0;
      if (((a & mask) >>> 0) === ((n & mask) >>> 0)) return true;
    }
  }
  return false;
}

/** Validates an entry of the allowed addresses list. */
export const validIpEntry = (s: string) => /^(\d{1,3}\.){3}\d{1,3}(\/(\d|[12]\d|3[0-2]))?$/.test(s) && s.split('/')[0].split('.').every((n) => Number(n) <= 255)
  || /^[0-9a-f:]+$/i.test(s) && s.includes(':');
