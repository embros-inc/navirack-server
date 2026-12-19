import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditChanges, auditListChanges, isSecretField, MASK } from './lib/audit-diff.js';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

describe('audit differences (unit)', () => {
  it('keeps only what changed, with paths sorted', () => {
    const r = auditChanges({ a: 1, b: { c: 'x', d: [1, 2] }, e: true }, { a: 1, b: { c: 'y', d: [1, 2, 3] }, e: true });
    expect(r.changes).toEqual([{ path: 'b.c', before: 'x', after: 'y' }, { path: 'b.d', before: [1, 2], after: [1, 2, 3] }]);
  });
  it('never writes a secret: both sides masked, an unset side stays empty', () => {
    const r = auditChanges({ password: 'old', basic_auth: { users: [{ user: 'a', hash: '$2a$x' }] } },
      { password: 'new', basic_auth: { users: [{ user: 'a', hash: '$2a$y' }, { user: 'b', hash: '$2a$z' }] } });
    expect(JSON.stringify(r)).not.toMatch(/old|new|\$2a/);
    expect(r.changes).toContainEqual({ path: 'password', before: MASK, after: MASK });
    expect(r.changes).toContainEqual({ path: 'basic_auth.users[1]', before: null, after: { hash: MASK, user: 'b' } });
  });
  it('tells secrets from look-alikes', () => {
    for (const n of ['password', 'repo_password_enc', 'apiKey', 'webhook_secret', 'token_enc', 'private_key', 'key', 'totp_secret']) expect(isSecretField(n)).toBe(true);
    for (const n of ['public_key', 'access_key', 'key_id', 'git_credential_id', 'footprint', 'hotplug', 'monkey', 'keep_last', 'private']) expect(isSecretField(n)).toBe(false);
  });
  it('limits the request to the fields it could change; cuts long texts and long lists', () => {
    expect(auditChanges({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 }, ['a', 'b']).changes).toEqual([{ path: 'b', before: 2, after: 3 }]);
    const long = auditChanges({ t: '' }, { t: 'x'.repeat(1000) });
    expect(String(long.changes[0].after).length).toBeLessThan(330);
    const many = auditChanges(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 0])), Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 1])));
    expect(many.changes.length).toBe(60);
    expect(many.truncated).toBe(true);
  });
  it('lists: added, removed, changed; values masked on request', () => {
    const r = auditListChanges([{ k: 'A', v: '1' }, { k: 'B', v: '2' }], [{ k: 'B', v: '3' }, { k: 'C', v: '4' }], (x) => x.k, { valueOf: (x) => x.v, maskValues: true });
    expect(r.changes).toEqual([{ path: 'A', before: MASK, after: null }, { path: 'B', before: MASK, after: MASK }, { path: 'C', before: null, after: MASK }]);
  });
  it('dates read as ISO text and equal values are not changes', () => {
    const d = new Date('2026-12-19T10:00:00Z');
    expect(auditChanges({ at: d }, { at: '2026-12-19T10:00:00.000Z' }).changes).toEqual([]);
  });
});

const agent = new FakeAgent();
let app: any, ctx: any, envId = 0;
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
const admin = actor(), owner = actor(), other = actor();
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
const lastEvent = async (action: string) => (await ctx.db.query(`SELECT details FROM audit_events WHERE action=$1 ORDER BY id DESC LIMIT 1`, [action])).rows[0]?.details;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  for (const [n, e, who] of [['Kouadio', 'awa@kouadio.ci', owner], ['Bamba', 'moussa@bamba.ci', other]] as const) {
    const c = await admin.call('POST', '/api/clients', { name: n, plan_id: plan.id, owner: { name: n, email: e } });
    await who.login(e, c.body.initialPassword);
    if (n === 'Kouadio') envId = (await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  }
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('audit journal with differences (API)', () => {
  it('web rules: before → after, basic-auth hashes never written', async () => {
    const r = await owner.call('PUT', `/api/environments/${envId}/web-rules`, { rules: { hsts: true, canonical: 'www', basic_auth: { enabled: true } }, users: [{ user: 'awa', password: 'tres-secret-1' }], redeploy: false });
    expect(r.status).toBe(200);
    const d = await lastEvent('environment.web_rules');
    expect(d.changes).toContainEqual({ path: 'hsts', before: false, after: true });
    expect(d.changes).toContainEqual({ path: 'canonical', before: 'none', after: 'www' });
    expect(JSON.stringify(d)).not.toMatch(/\$2[aby]\$|tres-secret/);
  });
  it('variables: names and "changed", never the values', async () => {
    await owner.call('PATCH', `/api/environments/${envId}/variables`, { set: { API_URL: 'https://a.example', SECRET_X: 'v1' } });
    await owner.call('PATCH', `/api/environments/${envId}/variables`, { set: { SECRET_X: 'v2' }, remove: ['API_URL'] });
    const d = await lastEvent('environment.variables');
    expect(d.changes).toEqual([{ path: 'API_URL', before: MASK, after: null }, { path: 'SECRET_X', before: MASK, after: MASK }]);
    expect(JSON.stringify(d)).not.toMatch(/v1|v2|a\.example/);
  });
  it('backup schedule and plan: each changed field with its old value', async () => {
    await owner.call('PUT', `/api/environments/${envId}/backup-settings`, { hours: [3], keep_last: 5 });
    const d = await lastEvent('backup.schedule_updated');
    expect(d.changes.map((c: any) => c.path)).toEqual(expect.arrayContaining(['hours', 'keep_last']));
    expect(d.changes.find((c: any) => c.path === 'keep_last')).toMatchObject({ before: null, after: 5 });
    const plan = (await admin.call('GET', '/api/plans')).body[0];
    const u = await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), name: `${plan.name} bis` });
    expect(u.status).toBe(200);
    expect((await lastEvent('plan.updated')).changes).toEqual([{ path: 'name', before: plan.name, after: `${plan.name} bis` }]);
  });
  it('the site journal shows the changes to its client, not to another client', async () => {
    const j = await owner.call('GET', `/api/environments/${envId}/journal`);
    expect(j.body.find((e: any) => e.action === 'environment.web_rules').details.changes.length).toBeGreaterThan(0);
    expect((await other.call('GET', `/api/environments/${envId}/journal`)).status).toBe(404);
  });
});
