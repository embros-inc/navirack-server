import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: any, ctx: any, envId = 0, rw = '', ro = '';
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const rpc = async (token: string, method: string, params?: unknown, id: number | undefined = 1) => {
  const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id, method, params }, headers: { authorization: `Bearer ${token}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  const c = await call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  cookie = '';
  await call('POST', '/api/auth/login', { email: 'awa@kouadio.ci', password: c.body.initialPassword });
  envId = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  rw = (await call('POST', '/api/me/tokens', { name: 'Agent IA', read_only: false })).body.token;
  ro = (await call('POST', '/api/me/tokens', { name: 'Lecture', read_only: true })).body.token;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('serveur MCP', () => {
  it('jeton obligatoire ; initialisation ; outils d\'action absents pour un jeton en lecture seule', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } })).statusCode).toBe(401);
    const i = await rpc(rw, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(i.body.result.serverInfo.name).toBe('gsm');
    expect((await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { authorization: `Bearer ${rw}` } })).statusCode).toBe(202);
    const all = (await rpc(rw, 'tools/list')).body.result.tools.map((t: any) => t.name);
    expect(all).toContain('deploy');
    const readOnly = (await rpc(ro, 'tools/list')).body.result.tools.map((t: any) => t.name);
    expect(readOnly).toContain('list_sites');
    expect(readOnly).not.toContain('deploy');
  });
  it('les outils passent par l\'API avec les droits du jeton, et sont journalisés', async () => {
    const sites = await rpc(ro, 'tools/call', { name: 'list_sites', arguments: {} });
    expect(sites.body.result.isError).toBe(false);
    expect(sites.body.result.content[0].text).toContain('Vitrine');
    const refused = await rpc(ro, 'tools/call', { name: 'deploy', arguments: { environment_id: envId } });
    expect(refused.body.result.isError).toBe(true);
    expect(refused.body.result.content[0].text).toContain('lecture seule');
    const dep = await rpc(rw, 'tools/call', { name: 'deploy', arguments: { environment_id: envId } });
    expect(dep.body.result.isError).toBe(false);
    expect((await rpc(rw, 'tools/call', { name: 'get_environment', arguments: { environment_id: 999999 } })).body.result.isError).toBe(true);
    expect((await rpc(rw, 'tools/call', { name: 'deploy', arguments: {} })).body.error.code).toBe(-32602);
    expect((await rpc(rw, 'nope')).body.error.code).toBe(-32601);
    const n = (await ctx.db.query(`SELECT count(*)::int n FROM audit_events WHERE action='mcp.tool_called'`)).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(3);
  });
});
