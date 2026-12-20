import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { magicVariables, setPreviewDomainResolver, withMagic } from './services/deploy-extras.js';

// Deploy commands (schema 50), magic variables and the provisional address of new environments.
describe('magic variables', () => {
  it('describe the deployment, never over a value the user set', () => {
    const m = magicVariables({ slug: 'lagune-boutique-production', name: 'production', site_slug: 'boutique', domains: ['boutique.ci', 'www.boutique.ci'] }, 'abc123');
    expect(m).toEqual({ NAVIRACK_ENVIRONMENT: 'production', NAVIRACK_DOMAIN: 'boutique.ci', NAVIRACK_URL: 'https://boutique.ci', NAVIRACK_SITE: 'boutique', NAVIRACK_COMMIT: 'abc123' });
    expect(withMagic({ NAVIRACK_URL: 'https://shop.example' }, m).NAVIRACK_URL).toBe('https://shop.example');
  });
});

let app: any, ctx: any, orch: FakeOrchestrator, clientId = 0;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
const specOf = (slug: string) => [...orch.deployments.values()].map((d) => d.spec).filter((s) => s?.environmentSlug === slug).at(-1);

beforeAll(async () => {
  orch = new FakeOrchestrator();
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  clientId = (await call('POST', '/api/clients', { name: 'Lagune', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@lagune.ci' } })).body.client.id;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('deploy extras', () => {
  it('new environments get <slug>.preview.localhost until a preview domain is set, then <slug>.<domain>', async () => {
    const before = await call('POST', '/api/sites', { client_id: clientId, name: 'Avant', runtime_pack: 'static', mode: 'files' });
    expect(before.body.environment.domains[0]).toMatch(/\.preview\.localhost$/);
    expect((await call('PUT', '/api/settings/preview-domain', { domain: 'apps.navirack.test/x' })).status).toBe(422);
    expect((await call('PUT', '/api/settings/preview-domain', { domain: 'Apps.Navirack.test' })).body).toEqual({ domain: 'apps.navirack.test' });
    const after = await call('POST', '/api/sites', { client_id: clientId, name: 'Apres', runtime_pack: 'static', mode: 'files' });
    expect(after.body.environment.domains[0]).toBe(`${after.body.environment.slug}.apps.navirack.test`);
    expect((await call('PUT', '/api/settings/preview-domain', { domain: null })).body).toEqual({ domain: null });
  });

  it('deploy commands and magic variables reach the deployment', async () => {
    const r = await call('POST', '/api/sites', { client_id: clientId, name: 'Api', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/lagune/api.git', domain: 'api.lagune.ci',
      release_command: '  npm run migrate  ', post_deploy_command: 'node scripts/warm.js' });
    expect(r.status).toBe(200);
    await drain();
    const spec = specOf(r.body.environment.slug);
    expect(spec).toMatchObject({ releaseCommand: 'npm run migrate', postDeployCommand: 'node scripts/warm.js' });
    expect(spec?.env).toMatchObject({ NAVIRACK_URL: 'https://api.lagune.ci', NAVIRACK_DOMAIN: 'api.lagune.ci', NAVIRACK_ENVIRONMENT: 'production', NAVIRACK_SITE: 'api' });
    const env = r.body.environment;
    await call('GET', `/api/environments/${env.id}/webhook`);
    expect((await call('GET', `/api/environments/${env.id}`)).body.webhook_secret).toBeUndefined();
    expect((await call('PATCH', `/api/environments/${env.id}`, { release_command: 'echo a\r\nrm x' })).status).toBe(422);
    expect((await call('PATCH', `/api/environments/${env.id}`, { release_command: '   ' })).status).toBe(200);
    expect((await ctx.db.query(`SELECT release_command FROM environments WHERE id=$1`, [env.id])).rows[0].release_command).toBeNull();
    const copy = await call('POST', `/api/sites/${r.body.site.id}/environments`, { name: 'staging', clone_from: env.id });
    expect(copy.status).toBe(200);
    expect((await ctx.db.query(`SELECT post_deploy_command FROM environments WHERE id=$1`, [copy.body.id ?? copy.body.environment?.id])).rows[0].post_deploy_command).toBe('node scripts/warm.js');
  });

  it('a module can give a customer its reseller\'s own preview domain; an invalid one falls back to the platform\'s', async () => {
    await call('PUT', '/api/settings/preview-domain', { domain: 'apps.navirack.test' });
    await ctx.db.query(`UPDATE plans SET max_sites=50`);
    try {
      setPreviewDomainResolver(async (_q, cid) => (cid === clientId ? 'apercu.agence.ci' : null));
      const a = await call('POST', '/api/sites', { client_id: clientId, name: 'Revendu', runtime_pack: 'php', mode: 'files' });
      expect(a.body.environment.domains[0]).toMatch(/\.apercu\.agence\.ci$/);
      setPreviewDomainResolver(async () => 'pas un domaine/../x');
      const b = await call('POST', '/api/sites', { client_id: clientId, name: 'Revendu deux', runtime_pack: 'php', mode: 'files' });
      expect(b.body.environment.domains[0]).toMatch(/\.apps\.navirack\.test$/);
    } finally {
      setPreviewDomainResolver(null);
      await call('PUT', '/api/settings/preview-domain', { domain: null });
    }
  });
});
