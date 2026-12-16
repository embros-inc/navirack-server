import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = String(r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.body };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor(), other = actor();
let env: any, site2: any;
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' });
  env = s.body.environment;
  site2 = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Boutique', runtime_pack: 'php', mode: 'files' })).body;
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@atelier.test', client_role: 'collaborator' });
  await owner.call('PUT', `/api/sites/${site2.site.id}/permissions/${col.body.id}`, { permissions: ['view'] });
  await collab.login('yao@atelier.test', col.body.initialPassword);
  const c2 = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@autre.test' } });
  await other.login('kofi@autre.test', c2.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('activity of the top bar', () => {
  it('lists what is under way, then what just finished, to the people who may see the site', async () => {
    const a = (await owner.call('GET', '/api/activity')).body;
    const deploy = a.active.find((i: any) => i.environment_id === env.id && i.kind === 'deploy');
    expect(deploy).toMatchObject({ site_name: 'Blog', environment_name: 'production', type: 'operation' });
    expect(deploy.deployment_id).toBeTypeOf('number');
    expect(a.active.filter((i: any) => i.kind === 'deploy')).toHaveLength(2);
    // A collaborator only sees the site shared with them; another customer sees nothing; the team sees all.
    const c = (await collab.call('GET', '/api/activity')).body;
    expect(c.active.map((i: any) => i.site_name)).toEqual(['Boutique']);
    expect((await other.call('GET', '/api/activity')).body).toEqual({ active: [], recent: [] });
    expect((await admin.call('GET', '/api/activity')).body.active.length).toBe(2);
    await drain();
    const after = (await owner.call('GET', '/api/activity')).body;
    expect(after.active).toHaveLength(0);
    expect(after.recent.filter((i: any) => i.kind === 'deploy' && i.status === 'succeeded')).toHaveLength(2);
    expect((await app.inject({ method: 'GET', url: '/api/activity' })).statusCode).toBe(401);
  });
});
