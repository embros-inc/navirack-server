import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const agent = new FakeAgent();
let app: any, ctx: any, envId = 0, clientId = 0;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boulangerie', runtime_pack: 'php', mode: 'files' });
  envId = s.body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('import de site (cPanel, WordPress, archive)', () => {
  it('rejects non-archives, missing confirmation, paths outside the site or credentials in the link', async () => {
    const post = (body: any) => owner.call('POST', `/api/environments/${envId}/import`, body);
    expect((await post({ source: '/import/site.exe', confirm: 'production' })).status).toBe(422);
    expect((await post({ source: '/import/site.zip', confirm: 'prod' })).body.error).toContain('Tapez le nom');
    expect((await post({ source: '/../../etc/x.tar.gz', confirm: 'production' })).status).toBe(422);
    expect((await post({ source: 'https://user:pw@exemple.ci/b.tar.gz', confirm: 'production' })).body.error).toContain('identifiants');
    expect((await post({ source: 'ftp://exemple.ci/b.tar.gz', confirm: 'production' })).status).toBe(422);
    // SSRF: a link pointing at the server's own machine or private network is refused (no download attempted).
    expect((await post({ source: 'https://127.0.0.1/b.tar.gz', confirm: 'production' })).status).toBe(422);
    expect((await post({ source: 'https://169.254.169.254/latest/meta-data.tar.gz', confirm: 'production' })).status).toBe(422);
  });

  it('full cPanel backup: safety backup, import, WordPress inventory, report; the signed link is never stored', async () => {
    // A public (literal IP) presigned link: hermetic, no DNS lookup needed for the SSRF guard.
    const link = 'https://203.0.113.10/dl/cpmove-kouadio.tar.gz?X-Amz-Signature=tres-secret';
    const r = await owner.call('POST', `/api/environments/${envId}/import`, { source: link, confirm: 'production' });
    expect(r.status).toBe(200);
    expect(r.body.import.source).toBe('https://203.0.113.10/dl/cpmove-kouadio.tar.gz?…');
    expect((await owner.call('POST', `/api/environments/${envId}/import`, { source: link, confirm: 'production' })).status).toBe(409);
    await drain();
    const list = (await owner.call('GET', `/api/environments/${envId}/imports`)).body;
    expect(list[0].report.files).toBe(3);
    expect(list[0]).toMatchObject({ status: 'succeeded', report: { kind: 'cpanel', tablePrefix: 'bk_', oldUrl: 'http://ancien-site.ci', replacements: 42 } });
    expect(list[0].safety_backup_id).toBeTruthy();
    expect(agent.imports.at(-1)!.spec.source).toBe(link);
    expect(agent.imports.at(-1)!.spec.db?.host).toBe('navirack-mariadb');
    expect(agent.imports.at(-1)!.spec.url).toMatch(/^https:\/\//);
    const stored = JSON.stringify([(await ctx.db.query(`SELECT * FROM site_imports`)).rows, (await ctx.db.query(`SELECT payload FROM operations`)).rows, (await ctx.db.query(`SELECT details FROM audit_events`)).rows]);
    expect(stored).not.toContain('tres-secret');
    const inv = (await ctx.db.query(`SELECT slug FROM wp_components WHERE environment_id=$1`, [envId])).rows.map((x: any) => x.slug);
    expect(inv).toContain('woocommerce');
  });

  it('a failed import restores the environment to its previous state', async () => {
    // File missing from the site: the agent fails after the safety backup.
    await owner.call('POST', `/api/environments/${envId}/import`, { source: '/import/absent.tar.gz', confirm: 'production' });
    const before = agent.restoredRefs.length;
    await drain();
    const last = (await owner.call('GET', `/api/environments/${envId}/imports`)).body[0];
    expect(last.status).toBe('failed');
    expect(last.error).toContain('état précédent restauré');
    expect(agent.restoredRefs.length).toBe(before + 1);
  });

  it('a collaborator without database rights cannot import; nor can a Node site', async () => {
    const u = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@kouadio.ci', client_role: 'collaborator' });
    const collab = actor(); await collab.login('yao@kouadio.ci', u.body.initialPassword);
    const site = (await ctx.db.query(`SELECT site_id FROM environments WHERE id=$1`, [envId])).rows[0].site_id;
    await owner.call('PUT', `/api/sites/${site}/permissions/${u.body.id}`, { permissions: ['files'] });
    expect((await collab.call('POST', `/api/environments/${envId}/import`, { source: '/a.zip', confirm: 'production' })).status).toBe(403);
    const n = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'API', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/x/y.git' });
    expect((await owner.call('POST', `/api/environments/${n.body.environment.id}/import`, { source: '/a.zip', confirm: 'production' })).body.error).toContain('PHP');
  });
});
