import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

const orch = new FakeOrchestrator();
let app: any, ctx: any;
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
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });


describe('fonctionnalités par forfait', () => {
  it('une fonctionnalité retirée du forfait est refusée au client, cachée dans /api/me, jamais à l\'équipe', async () => {
    const plan = (await admin.call('GET', '/api/plans')).body[0];
    const site = await owner.call('POST', '/api/sites', { client_id: (await owner.call('GET', '/api/me')).body.clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
    const envId = site.body.environment.id;
    expect((await owner.call('GET', `/api/environments/${envId}/cron`)).status).toBe(200);
    expect((await owner.call('GET', '/api/me')).body.features).toContain('cron');

    const { id, created_at, ...rest } = plan; void id; void created_at;
    const body = Object.fromEntries(Object.entries(rest).filter(([k]) => ['name', 'max_sites', 'cpu_limit', 'memory_mb', 'disk_mb', 'php_memory_max', 'backup_retention_days', 'allow_sleep', 'mail_per_hour', 'mail_per_day', 'mailboxes_max', 'mailbox_quota_mb'].includes(k)));
    const u = await admin.call('PUT', `/api/plans/${plan.id}`, { ...body, cpu_limit: Number(body.cpu_limit), disabled_features: ['cron', 'git', 'api_tokens', 'ssh'] });
    expect(u.status).toBe(200);

    const r = await owner.call('GET', `/api/environments/${envId}/cron`);
    expect(r.status).toBe(403);
    expect(r.body.error).toContain('Tâches planifiées');
    expect((await owner.call('GET', '/api/me')).body.features).not.toContain('cron');
    expect((await owner.call('POST', '/api/me/tokens', { name: 'Script' })).status).toBe(403);
    expect((await owner.call('POST', '/api/sites', { client_id: site.body.site.client_id, name: 'Depot', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/x/y.git' })).status).toBe(403);
    expect((await owner.call('POST', `/api/environments/${envId}/access`, { kind: 'ssh', label: 'Moi', auth: 'password' })).status).toBe(403);
    expect((await admin.call('GET', `/api/environments/${envId}/cron`)).status).toBe(200);
    expect((await admin.call('PUT', `/api/plans/${plan.id}`, { ...body, cpu_limit: Number(body.cpu_limit), disabled_features: ['inconnue'] })).status).toBe(422);
  });
});
