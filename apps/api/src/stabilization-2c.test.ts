/**
 * Stabilisation campaign of the 2.0 (December 2026): intrusion probes on what lanes 2C and AI added and that the
 * isolation matrix does not walk on its own. A read-only support session against every write route of the API,
 * the Ctrl+K search across customers and for a collaborator, the licence rules of the applications catalogue and the
 * paths of the application sheets' screenshots.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: any, ctx: any, routes: { method: string; url: string }[] = [];
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: (() => { try { return JSON.parse(r.body); } catch { return r.body; } })() };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), alpha = actor(), beta = actor(), collab = actor();
const ids = { alpha: 0, beta: 0, alphaOwner: 0, siteA1: 0, siteA2: 0, siteB: 0 };

async function newSite(who: ReturnType<typeof actor>, clientId: number, name: string) {
  const r = (await who.call('POST', '/api/sites', { client_id: clientId, name, runtime_pack: 'php', mode: 'files' })).body;
  return r.site?.id ?? r.id;
}

beforeAll(async () => {
  process.env.MAIL_HOSTNAME = 'mail.navirack.test';
  ({ app, ctx, routes } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false, publicUrl: 'https://panel.navirack.test' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  await ctx.db.query(`UPDATE plans SET disabled_features = array_remove(disabled_features, 'services') WHERE id=$1`, [plan.id]);
  const a = (await admin.call('POST', '/api/clients', { name: 'Alpha', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@alpha.test' } })).body;
  ids.alpha = a.client.id; ids.alphaOwner = a.owner.id;
  await alpha.login('ama@alpha.test', a.initialPassword);
  const b = (await admin.call('POST', '/api/clients', { name: 'Beta', plan_id: plan.id, owner: { name: 'Ben', email: 'ben@beta.test' } })).body;
  ids.beta = b.client.id;
  await beta.login('ben@beta.test', b.initialPassword);
  ids.siteA1 = await newSite(alpha, ids.alpha, 'Zephyr shop');
  ids.siteA2 = await newSite(alpha, ids.alpha, 'Zephyr intranet');
  ids.siteB = await newSite(beta, ids.beta, 'Kilimanjaro blog');
  const c = (await alpha.call('POST', `/api/clients/${ids.alpha}/users`, { name: 'Cleo', email: 'cleo@alpha.test', client_role: 'collaborator',
    access: { preset: 'read', all_sites: false, site_ids: [ids.siteA1] } })).body;
  await collab.login('cleo@alpha.test', c.initialPassword);
});
afterAll(async () => { delete process.env.MAIL_HOSTNAME; await app?.close(); await ctx?.db.close(); });

describe('read-only support session', () => {
  it('every write route of the API refuses it, except leaving the session and signing out', async () => {
    const support = actor();
    await support.login('admin@navirack.test', 'admin-password-123');
    expect((await support.call('POST', `/api/auth/impersonate/${ids.alphaOwner}`, { reason: 'Stabilisation probe', read_only: true })).status).toBe(200);
    // Routes that do not use the panel session at all (each checks its own secret) are left out.
    const own = /^\/api\/(agent\/|mail\/auth|ai-deploy\/|setup$|auth\/(stop-impersonation|logout)$)/;
    const writes = routes.filter((r) => r.method !== 'GET' && r.url.startsWith('/api/') && !own.test(r.url));
    expect(writes.length).toBeGreaterThan(150);
    const accepted: string[] = [];
    for (const r of writes) {
      const url = r.url.replace(/:([A-Za-z_]+)/g, (_m, n: string) => (/id$/i.test(n) ? String(ids.siteA1) : 'x'));
      const res = await support.call(r.method, url, {});
      if (res.status !== 403) accepted.push(`${r.method} ${r.url} → ${res.status}`);
    }
    expect(accepted).toEqual([]);
    // Nothing changed for the customer, and the session still reads.
    expect((await support.call('GET', '/api/sites')).status).toBe(200);
    expect((await support.call('POST', '/api/auth/stop-impersonation')).status).toBe(200);
  }, 120_000);

  it('a support session cannot switch spaces nor open another one', async () => {
    const support = actor();
    await support.login('admin@navirack.test', 'admin-password-123');
    await support.call('POST', `/api/auth/impersonate/${ids.alphaOwner}`, { reason: 'Stabilisation probe 2' });
    expect((await support.call('PUT', '/api/me/space', { space: 'staff' })).status).toBe(403);
    expect((await support.call('POST', `/api/auth/impersonate/${ids.alphaOwner}`, { reason: 'Nested session' })).status).toBe(403);
    await support.call('POST', '/api/auth/stop-impersonation');
  });
});

describe('Ctrl+K search', () => {
  const labels = (r: any) => (r.body.results ?? []).map((h: any) => `${h.kind}:${h.label}`);

  it('a customer never finds another customer\'s sites, domains, services or people', async () => {
    const r = await beta.call('GET', '/api/search?q=Zephyr');
    expect(r.status).toBe(200);
    expect(labels(r)).toEqual([]);
    expect(labels(await alpha.call('GET', '/api/search?q=Kilimanjaro'))).toEqual([]);
    // People and customers are a team-only kind.
    expect(labels(await beta.call('GET', '/api/search?q=alpha'))).toEqual([]);
  });

  it('LIKE wildcards are taken literally', async () => {
    expect(labels(await beta.call('GET', '/api/search?q=%25%25'))).toEqual([]);
    expect(labels(await beta.call('GET', '/api/search?q=__'))).toEqual([]);
  });

  it('a collaborator finds only the sites given to them, and no mail or DNS without that access', async () => {
    const found = labels(await collab.call('GET', '/api/search?q=Zephyr'));
    expect(found).toContain('site:Zephyr shop');
    expect(found).not.toContain('site:Zephyr intranet');
    expect(found.filter((l: string) => /^(mail|mailbox|dns|client|user|server):/.test(l))).toEqual([]);
  });

  it('the team finds both customers, and nobody unsigned searches', async () => {
    const found = labels(await admin.call('GET', '/api/search?q=Zephyr'));
    expect(found).toEqual(expect.arrayContaining(['site:Zephyr shop', 'site:Zephyr intranet']));
    expect((await actor().call('GET', '/api/search?q=Zephyr')).status).toBe(401);
  });
});

describe('applications catalogue', () => {
  it('a customer cannot install an application whose licence forbids resale, nor read or change the policy', async () => {
    const r = await alpha.call('POST', '/api/services', { catalog_id: 'n8n', client_id: ids.alpha });
    expect(r.status).toBe(403);
    expect((await alpha.call('GET', '/api/settings/catalog-policy')).status).toBe(403);
    expect((await alpha.call('PUT', '/api/settings/catalog-policy', { hidden: [], offered: ['n8n'] })).status).toBe(403);
    const list = (await alpha.call('GET', '/api/service-catalog')).body;
    const n8n = (list.services ?? []).find((s: any) => s.id === 'n8n');
    if (n8n) { expect(n8n.installable).toBe(false); expect(n8n).not.toHaveProperty('offered'); }
  });

  it('a hidden application is gone for customers, installable for the team', async () => {
    expect((await admin.call('PUT', '/api/settings/catalog-policy', { hidden: ['uptime-kuma'], offered: [] })).status).toBe(200);
    expect((await alpha.call('POST', '/api/services', { catalog_id: 'uptime-kuma', client_id: ids.alpha })).status).toBe(404);
    const list = (await alpha.call('GET', '/api/service-catalog')).body;
    expect((list.services ?? []).map((s: any) => s.id)).not.toContain('uptime-kuma');
    await admin.call('PUT', '/api/settings/catalog-policy', { hidden: [], offered: [] });
  });

  it('screenshots are served from the catalogue folder only', async () => {
    for (const u of ['/api/service-catalog/n8n/screenshots/..%2Fservice.yaml', '/api/service-catalog/..%2F..%2Fetc/screenshots/1.png',
      '/api/service-catalog/n8n/screenshots/1.png%00.yaml', '/api/service-catalog/n8n/screenshots/5.png']) {
      const r = await alpha.call('GET', u);
      expect([400, 404, 422], u).toContain(r.status);
    }
  });
});

describe('domain claims on the shared proxy', () => {
  let envA = 0;
  beforeAll(async () => {
    envA = (await alpha.call('GET', `/api/sites/${ids.siteA1}`)).body.environments[0].id;
    expect((await alpha.call('PUT', `/api/environments/${envA}/domains`, { domains: ['shop.alpha-client.com'], redeploy: false })).status).toBe(200);
  });

  it('nobody puts the panel\'s or the mail server\'s address on a site, whatever the case or the other domains with it', async () => {
    const long = `${'a'.repeat(60)}.alpha-client.com`;
    for (const domains of [['panel.navirack.test'], ['PANEL.navirack.test.', long], ['webmail.mail.navirack.test'], ['mail.navirack.test']]) {
      const r = await beta.call('PUT', `/api/environments/${(await beta.call('GET', `/api/sites/${ids.siteB}`)).body.environments[0].id}/domains`, { domains, redeploy: false });
      expect(r.status, domains.join(',')).toBe(422);
    }
    const created = await beta.call('POST', '/api/sites', { client_id: ids.beta, name: 'Phish', runtime_pack: 'php', mode: 'files', domain: 'Panel.Navirack.test' });
    expect(created.status).toBe(422);
  });

  it('a new site cannot take a domain another customer\'s site already serves, in any case', async () => {
    for (const domain of ['shop.alpha-client.com', 'SHOP.Alpha-Client.com']) {
      const r = await beta.call('POST', '/api/sites', { client_id: ids.beta, name: `Copy ${domain.length}${domain[0]}`, runtime_pack: 'php', mode: 'files', domain });
      expect(r.status, domain).toBe(409);
    }
  });

  it('a site and a service never share a domain, in either order', async () => {
    const svc = await alpha.call('POST', '/api/services', { catalog_id: 'uptime-kuma', client_id: ids.alpha, domain: 'status.alpha-client.com' });
    expect(svc.status).toBe(200);
    const envB = (await beta.call('GET', `/api/sites/${ids.siteB}`)).body.environments[0].id;
    expect((await beta.call('PUT', `/api/environments/${envB}/domains`, { domains: ['status.alpha-client.com'], redeploy: false })).status).toBe(409);
    expect((await beta.call('POST', '/api/sites', { client_id: ids.beta, name: 'Status copy', runtime_pack: 'php', mode: 'files', domain: 'status.alpha-client.com' })).status).toBe(409);
    expect((await beta.call('POST', '/api/services', { catalog_id: 'uptime-kuma', client_id: ids.beta, domain: 'shop.alpha-client.com' })).status).toBe(409);
    expect((await beta.call('POST', '/api/services', { catalog_id: 'uptime-kuma', client_id: ids.beta, domain: 'panel.navirack.test' })).status).toBe(422);
  });
});

describe('domains recorded before the checks', () => {
  it('the security advisor names a platform host or a domain served twice', async () => {
    const ok = (await admin.call('GET', '/api/security/advisor')).body.checks.find((c: any) => c.id === 'domain-claims');
    expect(ok.status).toBe('ok');
    const envB = (await beta.call('GET', `/api/sites/${ids.siteB}`)).body.environments[0].id;
    // As an older panel could have stored them.
    await ctx.db.query(`UPDATE environments SET domains='["panel.navirack.test","shop.alpha-client.com"]'::jsonb WHERE id=$1`, [envB]);
    const bad = (await admin.call('GET', '/api/security/advisor')).body.checks.find((c: any) => c.id === 'domain-claims');
    expect(bad.status).toBe('fail');
    expect(bad.detail).toContain('panel.navirack.test');
    expect(bad.detail).toContain('shop.alpha-client.com');
    const { domainConflicts } = await import('./lib/domain-claims.js');
    expect((await domainConflicts(ctx.db, 'https://panel.navirack.test')).map((c) => `${c.domain}:${c.reason}`)).toEqual(['panel.navirack.test:reserved', 'shop.alpha-client.com:shared']);
    await ctx.db.query(`UPDATE environments SET domains='["blog.beta-client.com"]'::jsonb WHERE id=$1`, [envB]);
  });
});

describe('rights set site by site', () => {
  it('any right brings the right to see the site; no right takes the site out of the list', async () => {
    const cleo = (await alpha.call('GET', `/api/clients/${ids.alpha}`)).body.users.find((u: any) => u.email === 'cleo@alpha.test');
    expect((await alpha.call('PUT', `/api/sites/${ids.siteA2}/permissions/${cleo.id}`, { permissions: ['files'] })).status).toBe(200);
    const row = (await ctx.db.query(`SELECT permissions FROM site_permissions WHERE user_id=$1 AND site_id=$2`, [cleo.id, ids.siteA2])).rows[0];
    expect(row.permissions).toEqual(['view', 'files']);
    expect((await collab.call('GET', `/api/sites/${ids.siteA2}`)).status).toBe(200);
    expect((await alpha.call('PUT', `/api/sites/${ids.siteA2}/permissions/${cleo.id}`, { permissions: [] })).status).toBe(200);
    expect((await collab.call('GET', '/api/sites')).body.map((s: any) => s.id)).not.toContain(ids.siteA2);
  });
});
