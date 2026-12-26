/**
 * Web rules of an environment (HTTPS, HSTS, canonical host, redirects, IP allow-list, password protection)
 * and their translation into Traefik middleware labels, applied by the engine at the next deployment.
 * [P-1] Label names follow Traefik v3 (ipAllowList; v2 used ipWhiteList); attaching the middlewares to the
 * routers Coolify generates is done by the orchestrator and must be checked on the target Coolify version.
 */
import { z } from 'zod';
import { t } from './i18n.js';

const cidr = z.string().trim().refine((s) => {
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/);
  if (m) return m.slice(1, 5).every((x) => Number(x) <= 255) && (m[5] === undefined || Number(m[5]) <= 32);
  return /^[0-9a-f:]+(?:\/\d{1,3})?$/i.test(s) && s.includes(':');
}, t('Invalid IP address or CIDR range'));

export const webRulesSchema = z.object({
  force_https: z.boolean().default(true),
  hsts: z.boolean().default(false),
  canonical: z.enum(['none', 'www', 'apex']).default('none'),
  /** Ask search engines not to index (X-Robots-Tag). 'auto': on for every environment except production. */
  noindex: z.enum(['auto', 'on', 'off']).default('auto'),
  /** Application firewall (CrowdSec AppSec: virtual patching of known CVEs + generic attacks). 'auto': on for WordPress. */
  waf: z.enum(['auto', 'on', 'off']).default('auto'),
  redirects: z.array(z.object({
    from: z.string().trim().regex(/^\/[^\s?#]*$/, t('Source path: starts with / , with no space or ?')),
    to: z.string().trim().min(1).max(2000).refine((t) => t.startsWith('/') || /^https?:\/\/[^\s]+$/.test(t), t('Destination: path (/…) or https://… address')),
    code: z.union([z.literal(301), z.literal(302)]).default(301),
  })).max(200).default([]),
  ip_allow: z.array(cidr).max(100).default([]),
  basic_auth: z.object({
    enabled: z.boolean().default(false),
    users: z.array(z.object({ user: z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/), hash: z.string().startsWith('$2') })).max(50).default([]),
  }).default({ enabled: false, users: [] }),
  /** Requests per visitor (proxy rate limit, answered 429 beyond it). 'average': requests per second kept up over
   *  time; 'burst': requests allowed at once (a page and its images, scripts…). Visitor = connecting IP, or the
   *  CF-Connecting-IP header when the site is behind Cloudflare's proxy (else every visitor would share Cloudflare's IPs). */
  rate_limit: z.object({
    enabled: z.boolean().default(false),
    average: z.number().int().min(1).max(10_000).default(20),
    burst: z.number().int().min(1).max(20_000).default(100),
    source: z.enum(['ip', 'cloudflare']).default('ip'),
  }).refine((r) => r.burst >= r.average, { message: t('The burst must be at least the average'), path: ['burst'] })
    .default({ enabled: false, average: 20, burst: 100, source: 'ip' }),
  /** Sensitive files (.env, .git, .htaccess, logs, SQL dumps, backups…): 'inherit' follows the server setting
   *  (blocked unless the administrator turned it off), 'block' always blocks, 'allow' serves them. */
  sensitive_files: z.enum(['inherit', 'block', 'allow']).default('inherit'),
  /** Maintenance mode served by the proxy: visitors get a 503 page with Retry-After, the allowed addresses reach the site.
   *  `until`: leaves maintenance by itself at that time (UTC ISO). Set through its own endpoint, never by the general form. */
  maintenance: z.object({
    enabled: z.boolean().default(false),
    title: z.string().trim().max(120).default(''),
    message: z.string().trim().max(2000).default(''),
    allow_ips: z.array(cidr).max(50).default([]),
    until: z.string().datetime().nullable().default(null),
    since: z.string().nullable().default(null),
  }).default({ enabled: false, title: '', message: '', allow_ips: [], until: null, since: null }),
  /** Who accepted the disclaimer to serve sensitive files, when, and which version of the text. */
  sensitive_waiver: z.object({ by: z.number().int(), email: z.string(), at: z.string(), version: z.string() }).nullable().default(null),
});
export type WebRules = z.infer<typeof webRulesSchema>;
export const defaultWebRules = (): WebRules => webRulesSchema.parse({});

/** Disclaimer the client accepts to serve sensitive files; its version is kept with the acceptance. */
export const SENSITIVE_WAIVER_VERSION = '2026-12-03';
export const SENSITIVE_WAIVER_TEXT =
  t('I ask for the sensitive files of this site (.env, .git, .htaccess, logs, SQL backups, keys…) to be reachable over HTTP.')
  + t('I understand that these files can hold passwords, keys or personal data and that anyone will be able to download them.')
  + t('This choice is mine: it releases the host and the Navirack publisher from any liability for the leaks or damage that would result.');

/** Paths the proxy refuses with 403 when sensitive files are blocked. Same expression as agent/routes.go (sensitivePaths). */
export const SENSITIVE_PATHS = '(?i)('
  + '/\\.(env|git|svn|hg|bzr|htaccess|htpasswd|user\\.ini|ds_store|idea|vscode|npmrc|yarnrc|composer|docker|aws|ssh)([./_-][^/]*)?(/.*)?$'
  + '|\\.(log|sql|bak|old|orig|save|swp|swo|sqlite|sqlite3|db|pem|key|p12|pfx|kdbx)$'
  + '|\\.sql\\.(gz|bz2|xz|zip)$|~$'
  + '|/(error_log|php_errors?\\.log|composer\\.(json|lock)|package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml|docker-compose\\.ya?ml|compose\\.ya?ml|dockerfile(\\.navirack)?|web\\.config|wp-config\\.php\\.[^/]+)$'
  + ')';

/** Whether the proxy blocks the site's sensitive files: the site's choice, else the server's default (blocked). */
export const sensitiveBlocked = (r: WebRules, serverDefault = true) => r.sensitive_files === 'block' || (r.sensitive_files === 'inherit' && serverDefault);

/** Maintenance page handed to the engine (agent/maintenance.go). */
export type MaintenanceSpec = { title: string; message: string; allow: string[]; lang: string };
export type Middlewares = { labels: Record<string, string>; chain: string[]; blockSensitive?: boolean; maintenance?: MaintenanceSpec;
  /** The site moved to another Navirack server: its visitors are handed to it; or came from one, which hands its visitors here (agent/relay.go). */
  relay?: { to: string; certs: string[]; token: string }; relayFrom?: { from: string[]; token: string; allowed: boolean } };

/** Maintenance is on, and its end time (if any) is not past. */
export const maintenanceActive = (r: WebRules, now = new Date()) => r.maintenance.enabled && (!r.maintenance.until || new Date(r.maintenance.until) > now);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Traefik labels for the environment's middlewares, plus the ordered middleware chain to attach to its routers. */
export const noindexActive = (r: WebRules, envName: string) => r.noindex === 'on' || (r.noindex === 'auto' && envName !== 'production');

/** Shared middleware of the application firewall, declared once in the proxy's file configuration by "navirack waf-setup".
 *  A single instance for every site: the CrowdSec plugin requires aligned parameters across middlewares, and one
 *  instance keeps one connection pool (no per-site process). */
export const WAF_MIDDLEWARE = 'navirack-waf@file';
export const wafActive = (r: WebRules, wordpress: boolean) => r.waf === 'on' || (r.waf === 'auto' && wordpress);

export function traefikMiddlewares(slug: string, domains: string[], r: WebRules, envName = 'production', opts: { wordpress?: boolean; wafAvailable?: boolean; sensitiveDefault?: boolean } = {}): Middlewares {
  const labels: Record<string, string> = {};
  const chain: string[] = [];
  const mw = (name: string, kv: Record<string, string>) => {
    const id = `navirack-${slug}-${name}`;
    for (const [k, v] of Object.entries(kv)) labels[`traefik.http.middlewares.${id}.${k}`] = v;
    chain.push(id);
  };
  const real = domains.filter((d) => !d.endsWith('.localhost'));
  // The firewall comes first so that blocked requests cost nothing further down the chain.
  if (opts.wafAvailable && wafActive(r, !!opts.wordpress)) chain.push(WAF_MIDDLEWARE);
  // Then the rate limit: a flood is refused (429) before any redirect, password check or the site itself.
  if (r.rate_limit.enabled) {
    mw('ratelimit', {
      'ratelimit.average': String(r.rate_limit.average), 'ratelimit.burst': String(r.rate_limit.burst), 'ratelimit.period': '1s',
      // Without a criterion Traefik counts per connecting address.
      ...(r.rate_limit.source === 'cloudflare' ? { 'ratelimit.sourcecriterion.requestheadername': 'CF-Connecting-IP' } : {}),
    });
  }
  // HTTPS first: a password must never be asked for (and sent) over plain HTTP.
  if (r.force_https) mw('https', { 'redirectscheme.scheme': 'https', 'redirectscheme.permanent': 'true' });
  if (r.ip_allow.length) mw('ipallow', { 'ipallowlist.sourcerange': r.ip_allow.join(',') });
  if (r.basic_auth.enabled && r.basic_auth.users.length) {
    mw('auth', { 'basicauth.users': r.basic_auth.users.map((u) => `${u.user}:${u.hash}`).join(','), 'basicauth.realm': 'Acces restreint' });
  }
  if (noindexActive(r, envName)) mw('noindex', { 'headers.customresponseheaders.X-Robots-Tag': 'noindex, nofollow' });
  if (r.hsts) mw('hsts', { 'headers.stsseconds': '31536000', 'headers.stsincludesubdomains': 'false' });
  if (r.canonical !== 'none' && real.length) {
    const apex = [...new Set(real.map((d) => d.replace(/^www\./, '')))];
    const alt = apex.map(esc).join('|');
    if (r.canonical === 'apex') mw('canonical', { 'redirectregex.regex': `^https?://www\\.(${alt})(.*)`, 'redirectregex.replacement': 'https://${1}${2}', 'redirectregex.permanent': 'true' });
    else mw('canonical', { 'redirectregex.regex': `^https?://(${alt})(.*)`, 'redirectregex.replacement': 'https://www.${1}${2}', 'redirectregex.permanent': 'true' });
  }
  r.redirects.forEach((x, i) => {
    const target = x.to.startsWith('/') ? `https://\${1}${x.to}` : x.to;
    mw(`r${i + 1}`, { 'redirectregex.regex': `^https?://([^/]+)${esc(x.from)}/?$`, 'redirectregex.replacement': target, 'redirectregex.permanent': String(x.code === 301) });
  });
  const out: Middlewares = { labels, chain, blockSensitive: sensitiveBlocked(r, opts.sensitiveDefault ?? true) };
  if (maintenanceActive(r)) out.maintenance = { title: r.maintenance.title, message: r.maintenance.message, allow: r.maintenance.allow_ips, lang: 'fr' };
  return out;
}
