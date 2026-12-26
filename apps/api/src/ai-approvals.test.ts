import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { currentStep, totp } from './services/automation.js';
import { requestFingerprint } from './routes/ai-approvals.js';
import { staticLevel } from './lib/ai-policy.js';

let app: any, ctx: any;
let siteId = 0, envId = 0, secret = '', n3 = '', n2 = '';
function session() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = session(), owner = session();
const bearer = async (tok: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${tok}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const tool = async (tok: string, name: string, args: Record<string, unknown>) => {
  const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers: { authorization: `Bearer ${tok}` } });
  return JSON.parse(r.body).result as { content: { text: string }[]; isError: boolean };
};
/** A fresh TOTP code: a step is used once, so the test forgets the last one used (as if 30 seconds had passed). */
const code = async () => { await ctx.db.query(`UPDATE users SET totp_last_step=NULL WHERE email='awa@kone.ci'`); return totp(secret, currentStep()); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), disabled_features: plan.disabled_features.filter((f: string) => f !== 'ai_agents') });
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  await owner.login('awa@kone.ci', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
  siteId = s.body.site.id; envId = s.body.environment.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('approval of sensitive AI actions', () => {
  it('level N3 needs an owner with a passkey or a TOTP code', async () => {
    const body = { name: 'Claude N3', max_level: 3, permissions: ['view', 'logs', 'control', 'deploy', 'settings'], site_ids: [siteId], daily_budget: 200 };
    expect((await owner.call('POST', '/api/me/ai-access', body)).status).toBe(422);
    const setup = await owner.call('POST', '/api/me/2fa/setup');
    secret = setup.body.secret;
    expect((await owner.call('POST', '/api/me/2fa/enable', { code: totp(secret, currentStep()) })).status).toBe(200);
    n3 = (await owner.call('POST', '/api/me/ai-access', body)).body.token;
    n2 = (await owner.call('POST', '/api/me/ai-access', { ...body, name: 'Claude N2', max_level: 2 })).body.token;
    expect(n3).toMatch(/^nvk_ai_/);
    expect(staticLevel('PUT', '/api/environments/:id/domains')).toBe(3);
  });

  it('holds an N3 request, approves it with TOTP, lets the exact request through once', async () => {
    const url = `/api/environments/${envId}/domains`;
    const want = { domains: ['vitrine.kone.ci'], redeploy: false };
    const held = await bearer(n3, 'PUT', url, want);
    expect(held.status).toBe(428);
    expect(held.body.details.approval_url).toMatch(/\/ai-approvals\/\d+$/);
    const approvalId = held.body.details.approval_id;
    // Same request again: the same approval, no flood.
    expect((await bearer(n3, 'PUT', url, want)).body.details.approval_id).toBe(approvalId);
    // Not reachable with a token, not even the owner's AI access.
    expect((await bearer(n3, 'GET', `/api/ai-approvals/${approvalId}`)).status).toBe(403);
    expect((await bearer(n3, 'POST', `/api/ai-approvals/${approvalId}/approve`, { code: await code() })).status).toBe(403);

    const shown = await owner.call('GET', `/api/ai-approvals/${approvalId}`);
    expect(shown.body).toMatchObject({ status: 'pending', method: 'PUT', route: '/api/environments/:id/domains', access: 'Claude N3' });
    expect(shown.body.summary.body).toEqual(want);
    expect((await owner.call('POST', `/api/ai-approvals/${approvalId}/approve`, {})).status).toBe(422);
    expect((await owner.call('POST', `/api/ai-approvals/${approvalId}/approve`, { code: '000000' })).status).toBe(422);
    const ok = await owner.call('POST', `/api/ai-approvals/${approvalId}/approve`, { code: await code() });
    expect(ok.status).toBe(200);

    // Another request (other body) is not covered.
    const other = await bearer(n3, 'PUT', url, { domains: ['evil.example.com'], redeploy: false });
    expect(other.status).toBe(428);
    expect(other.body.details.approval_id).not.toBe(approvalId);
    const passed = await bearer(n3, 'PUT', url, want);
    expect(passed.status).toBe(200);
    expect(passed.body.domains).toEqual(['vitrine.kone.ci']);
    // Single use.
    expect((await bearer(n3, 'PUT', url, want)).status).toBe(428);
    const journal = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'ai.approval_%' ORDER BY id`)).rows.map((r: any) => r.action);
    expect(journal).toEqual(['ai.approval_requested', 'ai.approval_granted', 'ai.approval_requested', 'ai.approval_requested']);
  });

  it('a denied or expired request is never let through', async () => {
    const url = `/api/environments/${envId}/variables`;
    const body = { set: { FEATURE: 'on' } };
    const held = await bearer(n3, 'PATCH', url, body);
    expect(held.status).toBe(428);
    expect((await owner.call('POST', `/api/ai-approvals/${held.body.details.approval_id}/deny`)).status).toBe(200);
    const again = await bearer(n3, 'PATCH', url, body);
    expect(again.status).toBe(428);
    expect(again.body.details.approval_id).not.toBe(held.body.details.approval_id);
    await ctx.db.query(`UPDATE ai_approvals SET expires_at = now() - interval '1 minute' WHERE id=$1`, [again.body.details.approval_id]);
    expect((await owner.call('POST', `/api/ai-approvals/${again.body.details.approval_id}/approve`, { code: await code() })).status).toBe(409);
    // Approved but stale (more than 10 minutes): not used.
    const third = await bearer(n3, 'PATCH', url, body);
    await owner.call('POST', `/api/ai-approvals/${third.body.details.approval_id}/approve`, { code: await code() });
    await ctx.db.query(`UPDATE ai_approvals SET expires_at = now() - interval '1 second' WHERE id=$1`, [third.body.details.approval_id]);
    expect((await bearer(n3, 'PATCH', url, body)).status).toBe(428);
    expect(requestFingerprint('patch', url, { b: 1, a: 2 })).toBe(requestFingerprint('PATCH', url, { a: 2, b: 1 }));
  });

  it('after reading third-party text, production changes need an approval', async () => {
    expect((await bearer(n2, 'POST', `/api/environments/${envId}/deployments`, {})).status).toBe(200);
    const logs = await tool(n2, 'get_logs', { environment_id: envId });
    expect(logs.isError).toBe(false);
    const refused = await bearer(n2, 'POST', `/api/environments/${envId}/deployments`, {});
    expect(refused.status).toBe(403);
    expect(refused.body.details.reason).toBe('tainted');
    await tool(n3, 'get_logs', { environment_id: envId });
    const held = await bearer(n3, 'POST', `/api/environments/${envId}/deployments`, {});
    expect(held.status).toBe(428);
    const shown = await owner.call('GET', `/api/ai-approvals/${held.body.details.approval_id}`);
    expect(shown.body.summary.reason).toBe('tainted');
    // Reads stay open.
    expect((await bearer(n2, 'GET', `/api/environments/${envId}`)).status).toBe(200);
  });
});

describe('secrets typed by the owner', () => {
  it('the agent asks, the owner types, the agent only sees names', async () => {
    const r = await tool(n2, 'request_secrets', { environment_id: envId, names: ['STRIPE_KEY', 'MAIL_API_KEY'], note: 'Paiement' });
    expect(r.isError).toBe(false);
    const req = JSON.parse(r.content[0].text);
    expect(req.url).toContain(`/environments/${envId}/variables?request=${req.request_id}`);
    const before = await bearer(n2, 'GET', `/api/secret-requests/${req.request_id}`);
    expect(before.body).toMatchObject({ filled: [], missing: ['STRIPE_KEY', 'MAIL_API_KEY'] });
    expect((await owner.call('PATCH', `/api/environments/${envId}/variables`, { set: { STRIPE_KEY: 'sk_live_abcdefghijklmnop' } })).status).toBe(200);
    const after = await tool(n2, 'secret_request_status', { request_id: req.request_id });
    expect(JSON.parse(after.content[0].text)).toMatchObject({ filled: ['STRIPE_KEY'], missing: ['MAIL_API_KEY'] });
    expect(after.content[0].text).not.toContain('sk_live');
    expect((await bearer(n2, 'POST', `/api/environments/${envId}/secret-requests`, { names: ['bad name'] })).status).toBe(422);
  });

  it('the emergency stop revokes every AI access at once, and an agent cannot press it', async () => {
    expect((await bearer(n2, 'POST', '/api/me/ai-access/stop-all')).status).toBe(403);
    const before = (await owner.call('GET', '/api/me/ai-access')).body.accesses.length;
    expect(before).toBeGreaterThan(0);
    const r = await owner.call('POST', '/api/me/ai-access/stop-all');
    expect(r).toMatchObject({ status: 200, body: { revoked: before } });
    expect((await owner.call('GET', '/api/me/ai-access')).body.accesses).toEqual([]);
    expect((await bearer(n2, 'GET', '/api/me/ai-context')).status).toBe(401);
    const journal = (await owner.call('GET', '/api/me/ai-journal')).body;
    expect(journal.entries[0]).toMatchObject({ action: 'ai.stopped', details: { revoked: before } });
    expect(journal.integrity.ok).toBe(true);
  });
});
