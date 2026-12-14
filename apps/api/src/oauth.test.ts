import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { acceptableRedirect } from './routes/oauth.js';
import { verifyAiJournal } from './lib/ai-journal.js';

const PUBLIC = 'https://cloud.navirack.test';
const REDIRECT = 'https://assistant.example/callback';
let app: any, ctx: any, clientId = 0, siteId = 0, envId = 0, ownerId = 0;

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
const form = async (url: string, fields: Record<string, string>, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: 'POST', url, payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
};
const rpc = async (token: string, method: string, params?: unknown) => {
  const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method, params }, headers: { authorization: `Bearer ${token}` } });
  return { status: r.statusCode, headers: r.headers, body: r.body ? JSON.parse(r.body) : null };
};
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const register = async (body: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [REDIRECT], ...body } }).then((r: any) => ({ status: r.statusCode, body: JSON.parse(r.body) }));

/** Runs the consent and returns the code the assistant receives. */
async function authorize(client: string, challenge: string, consent: Record<string, unknown> = { level: 2 }) {
  const request = { response_type: 'code', client_id: client, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${PUBLIC}/api/mcp` };
  const info = await owner.call('GET', `/api/oauth/request?${new URLSearchParams(request)}`);
  expect(info.status).toBe(200);
  const r = await owner.call('POST', '/api/oauth/approve', { request, consent });
  expect(r.status).toBe(200);
  const back = new URL(r.body.redirect);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  expect(back.searchParams.get('state')).toBe('xyz');
  expect(back.searchParams.get('iss')).toBe(PUBLIC);
  return back.searchParams.get('code')!;
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: PUBLIC, aiOAuth: true }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  await ctx.db.query(`UPDATE plans SET disabled_features='{}' WHERE id=$1`, [plan.id]);
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kone.ci', c.body.initialPassword);
  ownerId = (await owner.call('GET', '/api/me')).body.id;
  const s = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body;
  siteId = s.site.id; envId = s.environment.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('OAuth for AI assistants', () => {
  it('publishes its metadata and points a 401 of the MCP server to it', async () => {
    const pr = JSON.parse((await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/api/mcp' })).body);
    expect(pr).toMatchObject({ resource: `${PUBLIC}/api/mcp`, authorization_servers: [PUBLIC] });
    const as = JSON.parse((await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).body);
    expect(as).toMatchObject({ issuer: PUBLIC, token_endpoint: `${PUBLIC}/oauth/token`, registration_endpoint: `${PUBLIC}/oauth/register`, code_challenge_methods_supported: ['S256'] });
    const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    expect(r.statusCode).toBe(401);
    expect(r.headers['www-authenticate']).toBe(`Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(r.headers['access-control-allow-origin']).toBe('*');
    const pre = await app.inject({ method: 'OPTIONS', url: '/oauth/token' });
    expect(pre.statusCode).toBe(204);
  });

  it('registers clients, refusing dangerous redirect addresses', async () => {
    expect((await register({ redirect_uris: ['http://evil.example/cb'] })).status).toBe(400);
    expect((await register({ redirect_uris: ['javascript:alert(1)'] })).status).toBe(400);
    expect((await register({ grant_types: ['client_credentials'] })).status).toBe(400);
    const ok = await register();
    expect(ok.status).toBe(201);
    expect(ok.body.client_id).toMatch(/^nvk_client_/);
    expect(ok.body.client_secret).toBeUndefined();
    expect(acceptableRedirect('http://127.0.0.1:6274/oauth/callback')).toBe(true);
    expect(acceptableRedirect('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
    expect(acceptableRedirect('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(acceptableRedirect('data:text/html,x')).toBe(false);
  });

  it('runs the whole flow: consent, code with PKCE, MCP calls, refresh rotation, revocation', async () => {
    const client = (await register()).body.client_id;
    // A return address that was not registered is refused on the page, never redirected to.
    const bad = { response_type: 'code', client_id: client, redirect_uri: 'https://attacker.example/cb', code_challenge: pkce().challenge, code_challenge_method: 'S256' };
    expect((await owner.call('GET', `/api/oauth/request?${new URLSearchParams(bad)}`)).status).toBe(400);
    // PKCE is required.
    expect((await owner.call('GET', `/api/oauth/request?${new URLSearchParams({ ...bad, redirect_uri: REDIRECT, code_challenge_method: 'plain' })}`)).status).toBe(400);

    // A wrong verifier burns the code.
    let p = pkce();
    let code = await authorize(client, p.challenge);
    expect((await form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: pkce().verifier, client_id: client, redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');
    expect((await form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: p.verifier, client_id: client, redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');

    p = pkce();
    code = await authorize(client, p.challenge);
    const tok = await form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: p.verifier, client_id: client, redirect_uri: REDIRECT, resource: `${PUBLIC}/api/mcp` });
    expect(tok.status).toBe(200);
    expect(tok.headers['cache-control']).toBe('no-store');
    expect(tok.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    expect(tok.body.access_token).toMatch(/^nvk_ai_/);
    expect(tok.body.refresh_token).toMatch(/^nvk_rt_/);
    // The code works once.
    expect((await form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: p.verifier, client_id: client, redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');

    // The assistant drives the panel within the consent: all the owner's sites, level N2.
    const tools = (await rpc(tok.body.access_token, 'tools/list')).body.result.tools.map((x: any) => x.name);
    expect(tools).toEqual(expect.arrayContaining(['whoami', 'list_sites', 'deploy']));
    const who = (await rpc(tok.body.access_token, 'tools/call', { name: 'whoami', arguments: {} })).body.result;
    expect(who.isError).toBe(false);
    expect(who.content[0].text).toContain('"max_level":2');
    expect(who.content[0].text).toContain('"sites":"all"');
    const dep = (await rpc(tok.body.access_token, 'tools/call', { name: 'deploy', arguments: { environment_id: envId } })).body.result;
    expect(dep.isError).toBe(false);
    // Tokens never reach the consent endpoints.
    const viaToken = await app.inject({ method: 'POST', url: '/api/oauth/approve', payload: {}, headers: { authorization: `Bearer ${tok.body.access_token}` } });
    expect(viaToken.statusCode).toBe(403);

    // Refresh rotates both tokens; the old ones stop working.
    const ref = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.body.refresh_token, client_id: client });
    expect(ref.status).toBe(200);
    expect(ref.body.refresh_token).not.toBe(tok.body.refresh_token);
    expect((await rpc(tok.body.access_token, 'tools/list')).status).toBe(401);
    expect((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.body.refresh_token, client_id: client })).body.error).toBe('invalid_grant');
    // Another client cannot use this refresh token.
    const other = (await register({ client_name: 'Autre' })).body.client_id;
    expect((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: ref.body.refresh_token, client_id: other })).body.error).toBe('invalid_grant');

    // An access token lives one hour.
    await ctx.db.query(`UPDATE api_tokens SET access_expires_at = now() - interval '1 second' WHERE oauth_client_id=$1`, [client]);
    const expired = await rpc(ref.body.access_token, 'tools/list');
    expect(expired.status).toBe(401);
    expect(expired.headers['www-authenticate']).toContain('resource_metadata');

    // The profile lists the connected assistant; revocation by the assistant ends the grant.
    const listed = (await owner.call('GET', '/api/me/ai-access')).body.accesses;
    expect(listed.find((x: any) => x.oauth_client === 'Claude')).toBeTruthy();
    expect((await form('/oauth/revoke', { token: ref.body.refresh_token, client_id: client })).status).toBe(200);
    expect((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: ref.body.refresh_token, client_id: client })).body.error).toBe('invalid_grant');
  });

  it('a confidential client must present its secret; a refusal goes back to the assistant', async () => {
    const reg = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    expect(reg.body.client_secret).toMatch(/^nvk_cs_/);
    const p = pkce();
    const code = await authorize(reg.body.client_id, p.challenge, { level: 0, site_ids: [siteId] });
    const fields = { grant_type: 'authorization_code', code, code_verifier: p.verifier, redirect_uri: REDIRECT };
    expect((await form('/oauth/token', { ...fields, client_id: reg.body.client_id })).status).toBe(401);
    const basic = 'Basic ' + Buffer.from(`${reg.body.client_id}:${reg.body.client_secret}`).toString('base64');
    expect((await form('/oauth/token', fields, { authorization: basic })).status).toBe(200);

    const request = { response_type: 'code', client_id: reg.body.client_id, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256', state: 's1' };
    const denied = await owner.call('POST', '/api/oauth/deny', { request });
    expect(new URL(denied.body.redirect).searchParams.get('error')).toBe('access_denied');
  });

  it('keeps a chained AI journal that shows tampering', async () => {
    const j = (await owner.call('GET', '/api/me/ai-journal')).body;
    expect(j.entries.length).toBeGreaterThan(5);
    expect(j.integrity).toMatchObject({ ok: true, brokenAt: null });
    expect(j.entries.map((e: any) => e.action)).toEqual(expect.arrayContaining(['ai.oauth_connected', 'mcp.tool_called', 'ai.action']));
    const victim = j.entries.at(-3);
    await ctx.db.query(`UPDATE ai_journal SET details = jsonb_set(details, '{tool}', '"forged"') WHERE id=$1`, [victim.id]);
    expect(await verifyAiJournal(ctx.db, ownerId)).toMatchObject({ ok: false, brokenAt: Number(victim.id) });
  });

  it('is closed when OAuth is off', async () => {
    ctx.cfg.aiOAuth = false;
    try {
      expect((await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).statusCode).toBe(404);
      expect((await register()).status).toBe(404);
    } finally { ctx.cfg.aiOAuth = true; }
  });
});
