import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { defaultWebRules, SENSITIVE_PATHS, traefikMiddlewares, webRulesSchema } from './lib/webrules.js';
import { sensitiveDenyLabels } from './orchestrator.js';
import { readFileSync } from 'node:fs';

const orch = new FakeOrchestrator();
let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
let env: any;
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  const c = await call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  env = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body.environment;
  await drain();
  await call('PUT', `/api/environments/${env.id}/domains`, { domains: ['atelier.ci', 'www.atelier.ci'], redeploy: false });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('web rules → Traefik middlewares', () => {
  it('default: forced HTTPS, nothing else', () => {
    expect(traefikMiddlewares('blog', ['atelier.ci'], defaultWebRules()).chain).toEqual(['navirack-blog-https']);
  });
  it('canonical domain, redirects, allowed IPs, password', () => {
    const r = webRulesSchema.parse({ hsts: true, canonical: 'apex', ip_allow: ['203.0.113.0/24'], redirects: [{ from: '/ancienne-page', to: '/nouvelle', code: 301 }, { from: '/promo', to: 'https://boutique.ci/soldes', code: 302 }],
      basic_auth: { enabled: true, users: [{ user: 'client', hash: '$2b$10$abcdefghijklmnopqrstuv' }] } });
    const { labels, chain } = traefikMiddlewares('blog', ['atelier.ci', 'www.atelier.ci', 'blog.preview.localhost'], r);
    expect(chain).toEqual(['navirack-blog-https', 'navirack-blog-ipallow', 'navirack-blog-auth', 'navirack-blog-hsts', 'navirack-blog-canonical', 'navirack-blog-r1', 'navirack-blog-r2']);
    expect(labels['traefik.http.middlewares.navirack-blog-canonical.redirectregex.regex']).toBe('^https?://www\\.(atelier\\.ci)(.*)');
    expect(labels['traefik.http.middlewares.navirack-blog-r1.redirectregex.regex']).toBe('^https?://([^/]+)/ancienne-page/?$');
    expect(labels['traefik.http.middlewares.navirack-blog-r1.redirectregex.replacement']).toBe('https://${1}/nouvelle');
    expect(labels['traefik.http.middlewares.navirack-blog-r2.redirectregex.permanent']).toBe('false');
    expect(labels['traefik.http.middlewares.navirack-blog-ipallow.ipallowlist.sourcerange']).toBe('203.0.113.0/24');
  });
  it('rate limit per visitor: first in the chain after the firewall, per connecting IP or per Cloudflare visitor', () => {
    const r = webRulesSchema.parse({ rate_limit: { enabled: true, average: 10, burst: 50 } });
    const { labels, chain } = traefikMiddlewares('blog', ['atelier.ci'], r, 'production', { wafAvailable: true, wordpress: true });
    expect(chain).toEqual(['navirack-waf@file', 'navirack-blog-ratelimit', 'navirack-blog-https']);
    expect(labels['traefik.http.middlewares.navirack-blog-ratelimit.ratelimit.average']).toBe('10');
    expect(labels['traefik.http.middlewares.navirack-blog-ratelimit.ratelimit.burst']).toBe('50');
    expect(labels['traefik.http.middlewares.navirack-blog-ratelimit.ratelimit.period']).toBe('1s');
    expect(Object.keys(labels).some((k) => k.includes('sourcecriterion'))).toBe(false);
    const cf = traefikMiddlewares('blog', ['atelier.ci'], webRulesSchema.parse({ rate_limit: { enabled: true, source: 'cloudflare' } })).labels;
    expect(cf['traefik.http.middlewares.navirack-blog-ratelimit.ratelimit.sourcecriterion.requestheadername']).toBe('CF-Connecting-IP');
    expect(traefikMiddlewares('blog', ['atelier.ci'], defaultWebRules()).chain).not.toContain('navirack-blog-ratelimit');
    expect(webRulesSchema.safeParse({ rate_limit: { enabled: true, average: 100, burst: 10 } }).success).toBe(false);
    expect(webRulesSchema.safeParse({ rate_limit: { enabled: true, average: 0 } }).success).toBe(false);
  });
  it('rejects invalid input', () => {
    expect(webRulesSchema.safeParse({ ip_allow: ['999.1.1.1'] }).success).toBe(false);
    expect(webRulesSchema.safeParse({ redirects: [{ from: 'sans-slash', to: '/x' }] }).success).toBe(false);
    expect(webRulesSchema.safeParse({ redirects: [{ from: '/a', to: 'javascript:alert(1)' }] }).success).toBe(false);
  });
});

describe('web rules API', () => {
  it('rate limit: saved, its burst checked, the change in the audit journal', async () => {
    const bad = await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { rate_limit: { enabled: true, average: 50, burst: 5 } }, redeploy: false });
    expect(bad.status).toBe(422);
    const ok = await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { rate_limit: { enabled: true, average: 5, burst: 30, source: 'cloudflare' } }, redeploy: false });
    expect(ok.status).toBe(200);
    expect(ok.body.rules.rate_limit).toEqual({ enabled: true, average: 5, burst: 30, source: 'cloudflare' });
    const ev = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='environment.web_rules' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(ev.details.changes.map((c: any) => c.path)).toContain('rate_limit.enabled');
    await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: {}, redeploy: false });
  });

  it('saves, hashes passwords (never returned) and redeploys with the middlewares', async () => {
    const r = await call('PUT', `/api/environments/${env.id}/web-rules`, {
      rules: { force_https: true, canonical: 'www', redirects: [{ from: '/contact.html', to: '/contact', code: 301 }], basic_auth: { enabled: true } },
      users: [{ user: 'recette', password: 'mot-de-passe-recette' }],
    });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('$2');
    expect(r.body.rules.basic_auth.users).toEqual([{ user: 'recette' }]);
    const stored = (await ctx.db.query(`SELECT web_rules FROM environments WHERE id=$1`, [env.id])).rows[0].web_rules;
    expect(await bcrypt.compare('mot-de-passe-recette', stored.basic_auth.users[0].hash)).toBe(true);
    await drain();
    const spec = [...orch.deployments.values()].at(-1)!.spec!;
    expect(spec.middlewares!.chain).toEqual(['navirack-' + env.slug + '-https', 'navirack-' + env.slug + '-auth', 'navirack-' + env.slug + '-canonical', 'navirack-' + env.slug + '-r1']);
  });
  it('keeps the existing password if not given again; requires a password for a new user', async () => {
    const before = (await ctx.db.query(`SELECT web_rules FROM environments WHERE id=$1`, [env.id])).rows[0].web_rules.basic_auth.users[0].hash;
    await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { basic_auth: { enabled: true } }, users: [{ user: 'recette' }], redeploy: false });
    expect((await ctx.db.query(`SELECT web_rules FROM environments WHERE id=$1`, [env.id])).rows[0].web_rules.basic_auth.users[0].hash).toBe(before);
    expect((await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { basic_auth: { enabled: true } }, users: [{ user: 'nouveau' }] })).status).toBe(422);
    expect((await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { basic_auth: { enabled: true } }, users: [] })).status).toBe(422);
    expect((await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { ip_allow: ['10.0.0.300'] } })).status).toBe(422);
  });
});

describe('protection of non-production environments', () => {
  it('automatic noindex outside production, can be forced either way', () => {
    const label = 'traefik.http.middlewares.navirack-s-noindex.headers.customresponseheaders.X-Robots-Tag';
    expect(traefikMiddlewares('s', [], defaultWebRules(), 'staging').labels[label]).toBe('noindex, nofollow');
    expect(traefikMiddlewares('s', [], defaultWebRules(), 'production').labels[label]).toBeUndefined();
    expect(traefikMiddlewares('s', [], webRulesSchema.parse({ noindex: 'on' }), 'production').labels[label]).toBe('noindex, nofollow');
    expect(traefikMiddlewares('s', [], webRulesSchema.parse({ noindex: 'off' }), 'staging').chain).not.toContain('navirack-s-noindex');
  });
});

describe('pare-feu applicatif (WAF)', () => {
  it('auto: on for WordPress only, first in the chain, one shared instance; nothing until the proxy has it', async () => {
    const { traefikMiddlewares, defaultWebRules, webRulesSchema, WAF_MIDDLEWARE } = await import('./lib/webrules.js');
    expect(traefikMiddlewares('s', ['a.ci'], defaultWebRules(), 'production', { wordpress: true, wafAvailable: true }).chain[0]).toBe(WAF_MIDDLEWARE);
    expect(traefikMiddlewares('s', ['a.ci'], defaultWebRules(), 'production', { wordpress: false, wafAvailable: true }).chain).not.toContain(WAF_MIDDLEWARE);
    expect(traefikMiddlewares('s', ['a.ci'], webRulesSchema.parse({ waf: 'on' }), 'production', { wordpress: false, wafAvailable: true }).chain).toContain(WAF_MIDDLEWARE);
    expect(traefikMiddlewares('s', ['a.ci'], webRulesSchema.parse({ waf: 'off' }), 'production', { wordpress: true, wafAvailable: true }).chain).not.toContain(WAF_MIDDLEWARE);
    expect(traefikMiddlewares('s', ['a.ci'], defaultWebRules(), 'production', { wordpress: true, wafAvailable: false }).chain).not.toContain(WAF_MIDDLEWARE);
    // Shared: no per-site plugin labels.
    expect(Object.keys(traefikMiddlewares('s', ['a.ci'], defaultWebRules(), 'production', { wordpress: true, wafAvailable: true }).labels).some((k) => k.includes('plugin'))).toBe(false);
  });
});

describe('fichiers sensibles', () => {
  it('blocked by default, unless the site chooses otherwise or the server setting says so', () => {
    const r = webRulesSchema.parse({});
    expect(traefikMiddlewares('s', ['a.ci'], r).blockSensitive).toBe(true);
    expect(traefikMiddlewares('s', ['a.ci'], r, 'production', { sensitiveDefault: false }).blockSensitive).toBe(false);
    expect(traefikMiddlewares('s', ['a.ci'], webRulesSchema.parse({ sensitive_files: 'allow' })).blockSensitive).toBe(false);
    expect(traefikMiddlewares('s', ['a.ci'], webRulesSchema.parse({ sensitive_files: 'block' }), 'production', { sensitiveDefault: false }).blockSensitive).toBe(true);
  });
  it('same expression as the agent (agent/routes.go)', () => {
    const go = readFileSync(new URL('../../../agent/routes.go', import.meta.url), 'utf8');
    const m = go.match(/const sensitivePaths = ([\s\S]*?)\n\n/);
    const goExpr = [...m![1].matchAll(/`([^`]*)`/g)].map((x) => x[1]).join('');
    expect(goExpr).toBe(SENSITIVE_PATHS);
  });
  it('Coolify : routeurs de refus prioritaires', () => {
    const l = sensitiveDenyLabels('boutique', ['boutique.ci', 'www.boutique.ci']);
    expect(l['traefik.http.routers.navirack-boutique-sensitive-deny-https.rule']).toContain('Host(`boutique.ci`) || Host(`www.boutique.ci`)');
    expect(l['traefik.http.routers.navirack-boutique-sensitive-deny-https.priority']).toBe('100000');
    expect(l['traefik.http.middlewares.navirack-boutique-sensitive-deny.ipallowlist.sourcerange']).toBe('255.255.255.255/32');
  });
});
