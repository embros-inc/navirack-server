import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { ipAllowed, levelOf, staticLevel } from './lib/ai-policy.js';

let app: any, ctx: any;
let envProd = 0, envStaging = 0, siteA = 0, siteB = 0, envB = 0, clientId = 0, otherClientId = 0, otherEnv = 0;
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
const bearer = async (token: string, method: string, url: string, payload?: unknown, ip?: string) => {
  const r = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}`, ...(ip ? { 'x-forwarded-for': ip } : {}) }, ...(ip ? { remoteAddress: ip } : {}) });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const rpc = async (token: string, method: string, params?: unknown) => {
  const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method, params }, headers: { authorization: `Bearer ${token}` } });
  return r.body ? JSON.parse(r.body) : null;
};
const create = (s: ReturnType<typeof session>, body: Record<string, unknown>) => s.call('POST', '/api/me/ai-access', { name: `Agent ${Math.random().toString(36).slice(2, 7)}`, ...body });

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  clientId = c.body.client.id;
  const o = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: plan.id, owner: { name: 'Zié', email: 'zie@autre.ci' } });
  otherClientId = o.body.client.id;
  otherEnv = (await admin.call('POST', '/api/sites', { client_id: otherClientId, name: 'Ailleurs', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  await owner.login('awa@kone.ci', c.body.initialPassword);
  const a = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body;
  siteA = a.site.id; envProd = a.environment.id;
  envStaging = (await owner.call('POST', `/api/sites/${siteA}/environments`, { name: 'staging' })).body.id
    ?? (await ctx.db.query(`SELECT id FROM environments WHERE site_id=$1 AND name<>'production'`, [siteA])).rows[0]?.id;
  const b = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body;
  siteB = b.site.id; envB = b.environment.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('accès IA (phase 1)', () => {
  it('option du forfait, désactivée par défaut ; un jeton personnel ne passe pas pour un accès IA', async () => {
    expect((await create(owner, { site_ids: [siteA] })).status).toBe(403);
    const plan = (await admin.call('GET', '/api/plans')).body[0];
    expect(plan.disabled_features).toContain('ai_agents');
    const r = await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), disabled_features: plan.disabled_features.filter((f: string) => f !== 'ai_agents') });
    expect(r.status).toBe(200);
    const ok = await create(owner, { site_ids: [siteA] });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toMatch(/^nvk_ai_/);
    expect(ok.body).toMatchObject({ max_level: 0, permissions: ['view', 'logs'], client_ids: [clientId], site_ids: [siteA] });
    // The prefix must match the kind: an AI token renamed gsm_… is unknown.
    expect((await bearer(ok.body.token.replace('nvk_ai_', 'gsm_'), 'GET', '/api/sites')).status).toBe(401);
    // Personal tokens and AI accesses are listed apart; tokens cannot manage AI accesses.
    expect((await owner.call('GET', '/api/me/tokens')).body.find((t: any) => t.id === ok.body.id)).toBeUndefined();
    expect((await bearer(ok.body.token, 'POST', '/api/me/ai-access', { name: 'Moi-même', site_ids: [siteA], max_level: 2 })).status).toBe(403);
  });

  it('validation : sites du client, niveau N3 non accordable, durée, adresses', async () => {
    expect((await create(owner, { site_ids: [] })).status).toBe(422);
    expect((await create(owner, { site_ids: [siteA], max_level: 3 })).status).toBe(422);
    const outside = (await ctx.db.query(`SELECT site_id FROM environments WHERE id=$1`, [otherEnv])).rows[0].site_id;
    expect((await create(owner, { site_ids: [outside] })).status).toBe(422);
    expect((await create(owner, { site_ids: [siteA], permissions: ['ssh'] })).status).toBe(422);
    expect((await create(owner, { site_ids: [siteA], expires_days: 365 })).status).toBe(422);
    expect((await create(owner, { site_ids: [siteA], allowed_ips: ['pas-une-ip'] })).status).toBe(422);
  });

  it('niveaux : lecture seule, refus au-dessus du niveau, N3 et N4 refusés, refus journalisés', async () => {
    const ro = (await create(owner, { site_ids: [siteA] })).body.token;
    expect((await bearer(ro, 'GET', `/api/environments/${envProd}`)).status).toBe(200);
    expect((await bearer(ro, 'POST', `/api/environments/${envProd}/backups`, {})).status).toBe(403);
    const n2 = (await create(owner, { site_ids: [siteA], max_level: 2, permissions: ['view', 'control', 'deploy', 'backups.read', 'backups.restore', 'settings', 'files'] })).body.token;
    expect((await bearer(n2, 'POST', `/api/environments/${envProd}/backups`, {})).status).toBe(200);
    // N3: sensitive (approval in phase 2) — refused with a clear message.
    const n3 = await bearer(n2, 'PUT', `/api/environments/${envProd}/files/content`, { path: '/a.php', content: 'x' });
    expect(n3.status).toBe(403);
    expect(n3.body.error).toContain('N3');
    // N4: never, even with every permission — deletion, secrets, accounts, access.
    for (const [m, u] of [['DELETE', `/api/sites/${siteA}`], ['GET', `/api/environments/${envProd}/variables`], ['GET', `/api/environments/${envProd}/files/content?path=/wp-config.php`],
      ['POST', `/api/environments/${envProd}/access`], ['GET', `/api/environments/${envProd}/database/export`], ['POST', '/api/clients']] as const) {
      const r = await bearer(n2, m, u, m === 'GET' ? undefined : {});
      expect(r.status, `${m} ${u}`).toBe(403);
      expect(r.body.error).toContain('N4');
    }
    const n1 = (await create(owner, { site_ids: [siteA], max_level: 1, permissions: ['view', 'control', 'deploy'] })).body.token;
    expect((await bearer(n1, 'POST', `/api/environments/${envProd}/actions/restart`)).status).not.toBe(403);
    // stop is N2; a deployment in production is N2, elsewhere N1.
    const stop = await bearer(n1, 'POST', `/api/environments/${envProd}/actions/stop`);
    expect(stop.status).toBe(403);
    expect(stop.body.error).toContain('N1');
    expect((await bearer(n1, 'POST', `/api/environments/${envProd}/deployments`, {})).body.error).toContain('niveau N2');
    const refused = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='ai.refused'`)).rows.map((r: any) => r.details.reason);
    expect(refused).toEqual(expect.arrayContaining(['level', 'approval', 'forbidden']));
    expect((await ctx.db.query(`SELECT count(*)::int n FROM audit_events WHERE action='ai.action'`)).rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it('portée : sites, permissions, hors production, autres clients', async () => {
    const t = (await create(owner, { site_ids: [siteA], max_level: 1, permissions: ['view', 'control'], non_production: true })).body.token;
    expect((await bearer(t, 'GET', `/api/environments/${envB}`)).status).toBe(404);         // site not named
    expect((await bearer(t, 'GET', `/api/environments/${otherEnv}`)).status).toBe(404);     // another client
    expect((await bearer(t, 'POST', `/api/environments/${envProd}/actions/restart`)).status).toBe(403); // production excluded
    const perm = await bearer(t, 'POST', `/api/environments/${envProd}/backups`, {});
    expect(perm.status).toBe(403);                                                           // no backups permission
    expect((await bearer(t, 'GET', `/api/environments/${envProd}/logs`)).body.error).toContain('logs');
  });

  it('équipe : liste de clients obligatoire pour agir, 30 jours au plus, portée appliquée', async () => {
    expect((await create(admin, { max_level: 1, permissions: ['view', 'control'] })).status).toBe(422);
    expect((await create(admin, { client_ids: [clientId], expires_days: 90 })).status).toBe(422);
    const read = await create(admin, {});
    expect(read.status).toBe(200);
    expect((await ctx.db.query(`SELECT details FROM audit_events WHERE action='ai.access_created' ORDER BY id DESC LIMIT 1`)).rows[0].details.platform_read).toBe(true);
    const t = (await create(admin, { client_ids: [clientId], max_level: 1, permissions: ['view', 'control', 'backups.read'] })).body.token;
    expect((await bearer(t, 'POST', `/api/environments/${envProd}/actions/restart`)).status).not.toBe(403);
    expect((await bearer(t, 'POST', `/api/environments/${otherEnv}/actions/restart`)).status).toBe(404);
  });

  it('adresses IP autorisées, alerte sur nouvelle adresse, budget quotidien', async () => {
    const t = (await create(owner, { site_ids: [siteA], allowed_ips: ['203.0.113.0/24'] })).body.token;
    expect((await bearer(t, 'GET', '/api/sites', undefined, '198.51.100.7')).status).toBe(403);
    expect((await bearer(t, 'GET', '/api/sites', undefined, '203.0.113.9')).status).toBe(200);
    expect((await bearer(t, 'GET', '/api/sites', undefined, '203.0.113.10')).status).toBe(200);
    expect((await ctx.db.query(`SELECT count(*)::int n FROM mail_outbox WHERE template='security.ai_new_ip'`)).rows[0].n).toBe(1);
    const b = (await create(owner, { site_ids: [siteA], max_level: 1, permissions: ['view', 'backups.read'], daily_budget: 2 })).body.token;
    expect((await bearer(b, 'POST', `/api/environments/${envProd}/backups`, {})).status).toBe(200);
    expect((await bearer(b, 'POST', `/api/environments/${envProd}/backups`, {})).status).toBe(200);
    const over = await bearer(b, 'POST', `/api/environments/${envProd}/backups`, {});
    expect(over.status).toBe(429);
    expect(over.body.error).toContain('Budget quotidien');
  });

  it('MCP : outils filtrés par niveau, refus N4 lisible, activité IA', async () => {
    const t = (await create(owner, { site_ids: [siteA], max_level: 1, permissions: ['view', 'control', 'logs', 'backups.read'] })).body.token;
    const tools = (await rpc(t, 'tools/list')).result.tools.map((x: any) => x.name);
    expect(tools).toEqual(expect.arrayContaining(['list_sites', 'list_cron', 'http_check', 'ai_activity', 'restart']));
    const r = (await rpc(t, 'tools/call', { name: 'restart', arguments: { environment_id: envProd, action: 'stop' } })).result;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('N2');
    const act = (await rpc(t, 'tools/call', { name: 'ai_activity', arguments: {} })).result;
    expect(act.isError).toBe(false);
    expect(act.content[0].text).toContain('donnees_non_fiables');
    expect((await owner.call('GET', '/api/me/ai-activity')).body.length).toBeGreaterThan(3);
    // Revocation is immediate.
    const id = (await owner.call('GET', '/api/me/ai-access')).body.accesses[0].id;
    expect((await owner.call('DELETE', `/api/me/ai-access/${id}`)).status).toBe(200);
  });

  it('refus par défaut : chaque route est classée, une route inconnue est N4', async () => {
    const routes: string[] = [];
    // printRoutes is the only public listing of a built app: rebuild the method + full path of each route.
    const tree = app.printRoutes({ commonPrefix: false }) as string;
    const stack: string[] = [];
    for (const line of tree.split('\n')) {
      const m = /^((?:│ {3}| {4})*)(?:├── |└── )(\S+)(?: \(([^)]*)\))?/.exec(line);
      if (!m) continue;
      const depth = m[1].length / 4;
      stack.length = depth; stack.push(m[2]);
      if (m[3]) for (const meth of m[3].split(', ')) if (meth !== 'HEAD' && meth !== 'OPTIONS') routes.push(`${meth} ${stack.join('')}`);
    }
    expect(routes.length).toBeGreaterThan(200);
    const byLevel = [0, 1, 2, 3, 4].map((l) => routes.filter((r) => { const [m, u] = r.split(' '); return staticLevel(m, u) === l; }).length);
    expect(byLevel[4]).toBeGreaterThan(byLevel[0]);                      // most of the API stays closed to agents
    for (const r of ['DELETE /api/sites/:id', 'POST /api/me/tokens', 'POST /api/environments/:id/terminal', 'POST /api/modules', 'GET /api/environments/:id/variables'])
      expect(staticLevel(r.split(' ')[0], r.split(' ')[1]), r).toBe(4);
    expect(await levelOf('GET', undefined, {}, async () => false)).toBe(4);
    expect(await levelOf('POST', '/api/environments/:id/actions/:action', { action: 'explode' }, async () => false)).toBe(4);
  });

  it('adresses : IPv4, plages, IPv6 exacte', () => {
    expect(ipAllowed('10.0.0.5', [])).toBe(true);
    expect(ipAllowed('10.0.0.5', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('::ffff:10.0.0.5', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('11.0.0.5', ['10.0.0.0/8'])).toBe(false);
    expect(ipAllowed('2001:db8::1', ['2001:db8::1'])).toBe(true);
    expect(ipAllowed(null, ['10.0.0.0/8'])).toBe(false);
  });
});
