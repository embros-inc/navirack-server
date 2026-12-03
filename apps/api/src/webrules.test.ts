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
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  const c = await call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  env = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body.environment;
  await drain();
  await call('PUT', `/api/environments/${env.id}/domains`, { domains: ['atelier.ci', 'www.atelier.ci'], redeploy: false });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('règles web → middlewares Traefik', () => {
  it('par défaut : HTTPS forcé, rien d\'autre', () => {
    expect(traefikMiddlewares('blog', ['atelier.ci'], defaultWebRules()).chain).toEqual(['gsm-blog-https']);
  });
  it('domaine canonique, redirections, IP autorisées, mot de passe', () => {
    const r = webRulesSchema.parse({ hsts: true, canonical: 'apex', ip_allow: ['203.0.113.0/24'], redirects: [{ from: '/ancienne-page', to: '/nouvelle', code: 301 }, { from: '/promo', to: 'https://boutique.ci/soldes', code: 302 }],
      basic_auth: { enabled: true, users: [{ user: 'client', hash: '$2b$10$abcdefghijklmnopqrstuv' }] } });
    const { labels, chain } = traefikMiddlewares('blog', ['atelier.ci', 'www.atelier.ci', 'blog.preview.localhost'], r);
    expect(chain).toEqual(['gsm-blog-https', 'gsm-blog-ipallow', 'gsm-blog-auth', 'gsm-blog-hsts', 'gsm-blog-canonical', 'gsm-blog-r1', 'gsm-blog-r2']);
    expect(labels['traefik.http.middlewares.gsm-blog-canonical.redirectregex.regex']).toBe('^https?://www\\.(atelier\\.ci)(.*)');
    expect(labels['traefik.http.middlewares.gsm-blog-r1.redirectregex.regex']).toBe('^https?://([^/]+)/ancienne-page/?$');
    expect(labels['traefik.http.middlewares.gsm-blog-r1.redirectregex.replacement']).toBe('https://${1}/nouvelle');
    expect(labels['traefik.http.middlewares.gsm-blog-r2.redirectregex.permanent']).toBe('false');
    expect(labels['traefik.http.middlewares.gsm-blog-ipallow.ipallowlist.sourcerange']).toBe('203.0.113.0/24');
  });
  it('refuse les entrées invalides', () => {
    expect(webRulesSchema.safeParse({ ip_allow: ['999.1.1.1'] }).success).toBe(false);
    expect(webRulesSchema.safeParse({ redirects: [{ from: 'sans-slash', to: '/x' }] }).success).toBe(false);
    expect(webRulesSchema.safeParse({ redirects: [{ from: '/a', to: 'javascript:alert(1)' }] }).success).toBe(false);
  });
});

describe('API des règles web', () => {
  it('enregistre, hache les mots de passe (jamais renvoyés) et redéploie avec les middlewares', async () => {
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
    expect(spec.middlewares!.chain).toEqual(['gsm-' + env.slug + '-https', 'gsm-' + env.slug + '-auth', 'gsm-' + env.slug + '-canonical', 'gsm-' + env.slug + '-r1']);
  });
  it('garde le mot de passe existant si non redonné ; exige un mot de passe pour un nouvel utilisateur', async () => {
    const before = (await ctx.db.query(`SELECT web_rules FROM environments WHERE id=$1`, [env.id])).rows[0].web_rules.basic_auth.users[0].hash;
    await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { basic_auth: { enabled: true } }, users: [{ user: 'recette' }], redeploy: false });
    expect((await ctx.db.query(`SELECT web_rules FROM environments WHERE id=$1`, [env.id])).rows[0].web_rules.basic_auth.users[0].hash).toBe(before);
    expect((await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { basic_auth: { enabled: true } }, users: [{ user: 'nouveau' }] })).status).toBe(422);
    expect((await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { basic_auth: { enabled: true } }, users: [] })).status).toBe(422);
    expect((await call('PUT', `/api/environments/${env.id}/web-rules`, { rules: { ip_allow: ['10.0.0.300'] } })).status).toBe(422);
  });
});

describe('protection des environnements hors production', () => {
  it('noindex automatique hors production, forçable dans les deux sens', () => {
    const label = 'traefik.http.middlewares.gsm-s-noindex.headers.customresponseheaders.X-Robots-Tag';
    expect(traefikMiddlewares('s', [], defaultWebRules(), 'staging').labels[label]).toBe('noindex, nofollow');
    expect(traefikMiddlewares('s', [], defaultWebRules(), 'production').labels[label]).toBeUndefined();
    expect(traefikMiddlewares('s', [], webRulesSchema.parse({ noindex: 'on' }), 'production').labels[label]).toBe('noindex, nofollow');
    expect(traefikMiddlewares('s', [], webRulesSchema.parse({ noindex: 'off' }), 'staging').chain).not.toContain('gsm-s-noindex');
  });
});

describe('pare-feu applicatif (WAF)', () => {
  it('auto : actif pour WordPress seulement, en tête de chaîne, une seule instance partagée ; rien tant que le proxy ne l\'a pas', async () => {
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
  it('bloqués par défaut, sauf choix du site ou réglage du serveur', () => {
    const r = webRulesSchema.parse({});
    expect(traefikMiddlewares('s', ['a.ci'], r).blockSensitive).toBe(true);
    expect(traefikMiddlewares('s', ['a.ci'], r, 'production', { sensitiveDefault: false }).blockSensitive).toBe(false);
    expect(traefikMiddlewares('s', ['a.ci'], webRulesSchema.parse({ sensitive_files: 'allow' })).blockSensitive).toBe(false);
    expect(traefikMiddlewares('s', ['a.ci'], webRulesSchema.parse({ sensitive_files: 'block' }), 'production', { sensitiveDefault: false }).blockSensitive).toBe(true);
  });
  it('même expression que l\'agent (agent/routes.go)', () => {
    const go = readFileSync(new URL('../../../agent/routes.go', import.meta.url), 'utf8');
    const m = go.match(/const sensitivePaths = ([\s\S]*?)\n\n/);
    const goExpr = [...m![1].matchAll(/`([^`]*)`/g)].map((x) => x[1]).join('');
    expect(goExpr).toBe(SENSITIVE_PATHS);
  });
  it('Coolify : routeurs de refus prioritaires', () => {
    const l = sensitiveDenyLabels('boutique', ['boutique.ci', 'www.boutique.ci']);
    expect(l['traefik.http.routers.gsm-boutique-sensitive-deny-https.rule']).toContain('Host(`boutique.ci`) || Host(`www.boutique.ci`)');
    expect(l['traefik.http.routers.gsm-boutique-sensitive-deny-https.priority']).toBe('100000');
    expect(l['traefik.http.middlewares.gsm-boutique-sensitive-deny.ipallowlist.sourcerange']).toBe('255.255.255.255/32');
  });
});
