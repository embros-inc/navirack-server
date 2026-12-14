import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { schedulerTick } from './services/automation.js';

const agent = new FakeAgent();
agent.updateStepMs = 40;
agent.updateChannel = 'branch'; agent.updateVersion = 'src-5799361';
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('panel updates from the interface', () => {
  it('shows the version, the followed branch and what an update brings; staff only', async () => {
    const r = await admin.call('GET', '/api/server/update');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 'src-5799361', mode: 'source', source: { branch: 'dev-env' }, running: null, check: null });
    expect(r.body.panel.version).toBeTruthy();
    const c = await admin.call('POST', '/api/server/update/check');
    expect(c.body).toMatchObject({ branch: 'dev-env', behind: 3 });
    expect(c.body.commits[0].subject).toMatch(/update it from the interface/);
    expect((await admin.call('GET', '/api/server/update')).body.check.behind).toBe(3);
    expect((await owner.call('GET', '/api/server/update')).status).toBe(403);
    expect((await owner.call('POST', '/api/server/update', { action: 'update' })).status).toBe(403);
  });

  it('runs an update step by step, one at a time, then allows a rollback', async () => {
    expect((await admin.call('POST', '/api/server/update', { action: 'rollback' })).status).toBe(409);
    const s = await admin.call('POST', '/api/server/update', { action: 'update' });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ action: 'update', by: 'admin@navirack.test', from: 'src-5799361', to: 'src-a1b2c3d', state: 'running' });
    expect(s.body.steps.map((x: any) => x.key)).toEqual(['fetch', 'build', 'wait', 'backup', 'install', 'restart', 'verify', 'agent']);
    const again = await admin.call('POST', '/api/server/update', { action: 'update' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('Une mise à jour est déjà en cours.');
    // Live: the log grows from the offset already read.
    const first = (await admin.call('GET', `/api/server/update/runs/${s.body.id}?offset=0`)).body;
    expect(first.log).toContain('[1] Récupération des sources');
    await sleep(400);
    const end = (await admin.call('GET', `/api/server/update/runs/${s.body.id}?offset=${first.offset}`)).body;
    expect(end.run.state).toBe('succeeded');
    expect(end.run.steps.every((x: any) => x.state === 'done')).toBe(true);
    expect(end.log).not.toContain('[1] Récupération');
    expect(end.log).toContain('Mise à jour terminée');
    const info = (await admin.call('GET', '/api/server/update')).body;
    expect(info).toMatchObject({ version: 'src-a1b2c3d', previousVersion: 'src-5799361', rollbackAvailable: true, running: null });
    expect(info.runs[0].id).toBe(s.body.id);
    const audit = (await ctx.db.query(`SELECT action, details FROM audit_events WHERE action LIKE 'panel.%'`)).rows;
    expect(audit).toEqual([expect.objectContaining({ action: 'panel.update_started' })]);
    const rb = await admin.call('POST', '/api/server/update', { action: 'rollback' });
    expect(rb.body).toMatchObject({ action: 'rollback', to: 'src-5799361' });
    expect(rb.body.steps.map((x: any) => x.key)).toContain('revert');
  });

  it('reports a failed step', async () => {
    await sleep(400);
    agent.updateFailAt = 'build';
    agent.updateBehind = [{ commit: 'bad0000', subject: 'Broken', author: 'Dev', date: new Date().toISOString() }];
    const s = await admin.call('POST', '/api/server/update', { action: 'update' });
    await sleep(300);
    const d = (await admin.call('GET', `/api/server/update/runs/${s.body.id}`)).body;
    expect(d.run.state).toBe('failed');
    expect(d.run.steps.find((x: any) => x.key === 'build').state).toBe('failed');
    expect(d.run.steps.find((x: any) => x.key === 'restart').state).toBe('skipped');
    expect(d.run.message).toMatch(/reste en place/);
    agent.updateFailAt = null;
  });

  it('refuses bad input and checks periodically', async () => {
    expect((await admin.call('GET', '/api/server/update/runs/..%2F..%2Fetc')).status).toBe(400);
    expect((await admin.call('POST', '/api/server/update', { action: 'rm' })).status).toBe(400);
    expect(await schedulerTick(ctx, new Date(Date.now() + 7 * 3600_000))).toContain('panel-update-check');
  });

  it('production follows the release tags: newer versions listed, update to the newest', async () => {
    await sleep(400);
    Object.assign(agent, { updateChannel: 'tags', updateVersion: '1.0.0', updateCommit: '5799361', updatePrevious: '',
      updateBehind: [{ commit: 'a1b2c3d', subject: 'Fix', author: 'Dev', date: new Date().toISOString() }],
      updateReleases: [{ tag: 'v1.1.0', version: '1.1.0', date: new Date().toISOString(), subject: 'New' }, { tag: 'v1.0.1', version: '1.0.1', date: new Date().toISOString(), subject: 'Fix' }] });
    const info = (await admin.call('GET', '/api/server/update')).body;
    expect(info.source).toMatchObject({ channel: 'tags', tag: 'v1.0.0', branch: '' });
    const c = (await admin.call('POST', '/api/server/update/check')).body;
    expect(c).toMatchObject({ channel: 'tags', latest: '1.1.0' });
    expect(c.releases.map((r: any) => r.version)).toEqual(['1.1.0', '1.0.1']);
    const s = await admin.call('POST', '/api/server/update', { action: 'update' });
    expect(s.body).toMatchObject({ from: '1.0.0', to: '1.1.0' });
    await sleep(500);
    const after = (await admin.call('GET', '/api/server/update')).body;
    expect(after).toMatchObject({ version: '1.1.0', check: null });
  });
});
