import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { migrate } from './db/index.js';
import { primaryServerId, setPrimaryPlacement } from './lib/placement.js';

// High-availability groundwork (schema 43): placements and server locations exist, and a one-server site behaves
// exactly as before. These tests guard that promise.
let app: any, ctx: any, clientId = 0;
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
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('high-availability groundwork', () => {
  it('a new environment gets exactly one primary placement, equal to its server', async () => {
    const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
    expect(s.status).toBe(200);
    const env = (await ctx.db.query(`SELECT id, server_id FROM environments WHERE site_id=$1`, [s.body.site.id])).rows[0];
    const placements = (await ctx.db.query(`SELECT server_id, role FROM environment_placements WHERE environment_id=$1`, [env.id])).rows;
    expect(placements).toEqual([{ server_id: env.server_id, role: 'primary' }]);
    expect(await primaryServerId(ctx.db, env.id)).toBe(env.server_id);
  });

  it('an environment written without a placement (older version) gets one at the next start, and is still routed meanwhile', async () => {
    const env = (await ctx.db.query(`SELECT id, server_id FROM environments ORDER BY id LIMIT 1`)).rows[0];
    await ctx.db.query(`DELETE FROM environment_placements WHERE environment_id=$1`, [env.id]);
    expect(await primaryServerId(ctx.db, env.id)).toBe(env.server_id); // falls back on the legacy column
    await migrate(ctx.db);
    expect((await ctx.db.query(`SELECT server_id, role FROM environment_placements WHERE environment_id=$1`, [env.id])).rows)
      .toEqual([{ server_id: env.server_id, role: 'primary' }]);
  });

  it('moving the primary keeps one primary and the legacy column in step', async () => {
    const env = (await ctx.db.query(`SELECT id, server_id FROM environments ORDER BY id LIMIT 1`)).rows[0];
    const other = (await ctx.db.query(`INSERT INTO servers (name) VALUES ('vps-test-move') RETURNING id`)).rows[0].id;
    await ctx.db.tx((q: any) => setPrimaryPlacement(q, env.id, other));
    expect((await ctx.db.query(`SELECT server_id FROM environment_placements WHERE environment_id=$1 AND role='primary'`, [env.id])).rows).toEqual([{ server_id: other }]);
    expect((await ctx.db.query(`SELECT server_id FROM environments WHERE id=$1`, [env.id])).rows[0].server_id).toBe(other);
    await ctx.db.tx((q: any) => setPrimaryPlacement(q, env.id, env.server_id));
    expect(await primaryServerId(ctx.db, env.id)).toBe(env.server_id);
  });

  it('a direct write of the legacy column (older version after a rollback) moves the primary placement too', async () => {
    const env = (await ctx.db.query(`SELECT id, server_id FROM environments ORDER BY id LIMIT 1`)).rows[0];
    const other = (await ctx.db.query(`SELECT id FROM servers WHERE name='vps-test-move'`)).rows[0].id;
    await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [env.id, other]);
    expect((await ctx.db.query(`SELECT server_id, role FROM environment_placements WHERE environment_id=$1`, [env.id])).rows).toEqual([{ server_id: other, role: 'primary' }]);
    await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [env.id, env.server_id]);
    expect(await primaryServerId(ctx.db, env.id)).toBe(env.server_id);
  });

  it('a server can say where it is: region, zone, provider and labels, all optional', async () => {
    const created = await admin.call('POST', '/api/servers', { name: 'VPS Francfort', region: 'eu-central', zone: 'fsn1-dc14', provider: 'hetzner', labels: { tier: 'standard', 'navirack.io/role': 'web' } });
    expect(created.status).toBe(200);
    expect(created.body.server).toMatchObject({ region: 'eu-central', zone: 'fsn1-dc14', provider: 'hetzner', labels: { tier: 'standard', 'navirack.io/role': 'web' } });
    const sid = created.body.server.id;
    const patched = await admin.call('PATCH', `/api/servers/${sid}`, { region: 'af-west', labels: { tier: 'premium' } });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ region: 'af-west', zone: 'fsn1-dc14', labels: { tier: 'premium' } });
    const plain = await admin.call('POST', '/api/servers', { name: 'VPS sans lieu' });
    expect(plain.body.server).toMatchObject({ region: null, zone: null, provider: null, labels: {} });
  });

  it('refuses malformed locations and labels, and customers cannot set them', async () => {
    const sid = (await ctx.db.query(`SELECT id FROM servers WHERE name='VPS Francfort'`)).rows[0].id;
    for (const bad of [{ region: '<script>' }, { zone: ' ' }, { labels: { 'Bad Key': 'x' } }, { labels: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v'])) }]) {
      expect((await admin.call('PATCH', `/api/servers/${sid}`, bad)).status).toBe(422);
    }
    expect((await owner.call('PATCH', `/api/servers/${sid}`, { region: 'eu-west' })).status).toBe(403);
  });
});
