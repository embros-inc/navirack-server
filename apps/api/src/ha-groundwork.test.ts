import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { migrate } from './db/index.js';
import { addSecondaryPlacement, primaryServerId, setPrimaryPlacement } from './lib/placement.js';
import { checkDomain } from './routes/domains.js';
import { entryTargets, serverTarget } from './routes/certs.js';
import { declaredStorage, volumePathOf } from './lib/storage.js';
import { loadPacks, validatePack } from './packs.js';
import { runJob } from './services/cron.js';
import { haEnabled } from './services/ha.js';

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

describe('high-availability groundwork, lot 3: contracts that hold on one server', () => {
  const answers = (ips: string[]) => ({ resolve4: async () => ips, resolveCname: async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); } });

  it('a domain check with one address behaves as before, and accepts any address of a list', async () => {
    expect(await checkDomain('a.exemple.ci', '203.0.113.10', answers(['203.0.113.10']))).toEqual({ domain: 'a.exemple.ci', status: 'ok', found: ['203.0.113.10'] });
    expect((await checkDomain('a.exemple.ci', ['203.0.113.10'], answers(['198.51.100.7']))).status).toBe('mismatch');
    // Round-robin over two servers, or pointed at only one of them: both serve the site.
    expect((await checkDomain('a.exemple.ci', ['203.0.113.10', '198.51.100.7'], answers(['198.51.100.7', '203.0.113.10']))).status).toBe('ok');
    expect((await checkDomain('a.exemple.ci', ['203.0.113.10', '198.51.100.7'], answers(['198.51.100.7']))).status).toBe('ok');
    // An address outside the list still counts as pointed, but is reported: part of the visitors land elsewhere.
    expect(await checkDomain('a.exemple.ci', ['203.0.113.10'], answers(['203.0.113.10', '192.0.2.99'])))
      .toEqual({ domain: 'a.exemple.ci', status: 'ok', found: ['203.0.113.10', '192.0.2.99'], stray: ['192.0.2.99'] });
    expect((await checkDomain('a.exemple.ci', [], answers(['203.0.113.10']))).status).toBe('mismatch');
  });

  it('a one-server environment has exactly one entry address, the same as before', async () => {
    const env = (await ctx.db.query(`SELECT id FROM environments ORDER BY id LIMIT 1`)).rows[0];
    const one = await serverTarget(ctx.db, env.id, '203.0.113.10');
    expect(one).toBe('203.0.113.10');
    expect(await entryTargets(ctx.db, env.id, '203.0.113.10')).toEqual([one]);
  });

  it('the high-availability switch is off by default, and only a super-admin turns it on', async () => {
    expect(await haEnabled(ctx.db)).toBe(false);
    expect((await admin.call('GET', '/api/settings/ha')).body).toEqual({ enabled: false });
    expect((await owner.call('GET', '/api/settings/ha')).status).toBe(403);
    expect((await owner.call('PUT', '/api/settings/ha', { enabled: true })).status).toBe(403);
  });

  it('no second placement while the switch is off; replicas then serve traffic, standbys do not', async () => {
    const env = (await ctx.db.query(`SELECT id, server_id FROM environments ORDER BY id LIMIT 1`)).rows[0];
    const replica = (await ctx.db.query(`INSERT INTO servers (name, public_ip) VALUES ('vps-replica', '198.51.100.7') RETURNING id`)).rows[0].id;
    const standby = (await ctx.db.query(`INSERT INTO servers (name, public_ip) VALUES ('vps-standby', '192.0.2.50') RETURNING id`)).rows[0].id;
    await expect(ctx.db.tx((q: any) => addSecondaryPlacement(q, env.id, replica, 'replica', false))).rejects.toThrow();
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM environment_placements WHERE environment_id=$1`, [env.id])).rows[0].n).toBe(1);

    expect((await admin.call('PUT', '/api/settings/ha', { enabled: true })).body).toEqual({ enabled: true });
    const on = await haEnabled(ctx.db);
    await expect(ctx.db.tx((q: any) => addSecondaryPlacement(q, env.id, env.server_id, 'replica', on))).rejects.toThrow();
    await ctx.db.tx((q: any) => addSecondaryPlacement(q, env.id, replica, 'replica', on));
    await ctx.db.tx((q: any) => addSecondaryPlacement(q, env.id, standby, 'standby', on));
    expect(await entryTargets(ctx.db, env.id, '203.0.113.10')).toEqual(['203.0.113.10', '198.51.100.7']);
    expect(await primaryServerId(ctx.db, env.id)).toBe(env.server_id);
    const listed = (await admin.call('GET', `/api/environments/${env.id}/placements`)).body.map((p: any) => p.role);
    expect(listed).toEqual(['primary', 'replica', 'standby']);
    expect((await owner.call('GET', `/api/environments/${env.id}/placements`)).status).toBe(403);

    // Cannot switch off while replicas exist; once they are gone, it can.
    expect((await admin.call('PUT', '/api/settings/ha', { enabled: false })).status).toBe(409);
    await ctx.db.query(`DELETE FROM environment_placements WHERE environment_id=$1 AND role<>'primary'`, [env.id]);
    expect((await admin.call('PUT', '/api/settings/ha', { enabled: false })).body).toEqual({ enabled: false });
  });

  it('a scheduled task runs on the primary server and says so in its history', async () => {
    const env = (await ctx.db.query(`SELECT e.id, e.server_id FROM environments e ORDER BY e.id LIMIT 1`)).rows[0];
    await ctx.db.query(`UPDATE environments SET status='running' WHERE id=$1`, [env.id]);
    const job = (await ctx.db.query(`INSERT INTO cron_jobs (environment_id, name, schedule, command, next_run_at) VALUES ($1,'t','0 3 * * *','true',now()) RETURNING id`, [env.id])).rows[0];
    const run = await runJob(ctx, job.id, 'manual');
    expect(run).toMatchObject({ status: 'succeeded', server_id: env.server_id });
  });

  it('declared storage: the same volume as before for every pack and mode', async () => {
    const packs = loadPacks();
    for (const pack of packs.values()) {
      const files = declaredStorage(pack, { git_repo: null });
      expect(files[0]).toEqual({ path: pack.contract.persistent_paths[0], kind: 'local', volume: true });
      expect(files.filter((f) => f.volume)).toHaveLength(1);
      // Formula used by the deploy before the declaration existed: it must give the same volume.
      const legacyGit = pack.contract.git_persistent_paths?.[0] || pack.contract.persistent_paths[0];
      expect(volumePathOf(pack, { git_repo: 'https://git.example/x.git' })).toBe(legacyGit);
      expect(volumePathOf(pack, { git_repo: 'https://git.example/x.git', build_mode: 'dockerfile' })).toBe('/app/storage');
    }
    const env = (await ctx.db.query(`SELECT id FROM environments ORDER BY id LIMIT 1`)).rows[0];
    const r = await owner.call('GET', `/api/environments/${env.id}/storage`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ storage: [{ path: '/var/www/html', kind: 'local', volume: true }], shared_paths: ['/var/www/html', '/var/www/storage'], sessions: 'local' });
  });

  it('every pack declares how it behaves on several servers, and the contract is checked', async () => {
    for (const pack of loadPacks().values()) {
      expect(pack.contract.ha, pack.id).toBeTruthy();
      expect(validatePack(pack), pack.id).toEqual([]);
    }
    const php = loadPacks().get('php')!;
    const broken = (ha: any, healthcheck = php.contract.healthcheck) => validatePack({ ...php, contract: { ...php.contract, ha, healthcheck } });
    expect(broken({ sessions: 'sticky', shared_paths: [], run_once: [] })).toContain('contract ha: invalid sessions');
    expect(broken({ sessions: 'local', shared_paths: ['/etc'], run_once: [] })).toContain('contract ha: /etc is not a persistent path');
    expect(broken({ sessions: 'local', shared_paths: [], run_once: [''] })).toContain('contract ha: invalid run_once');
    expect(broken(php.contract.ha, { path: 'health', expect: [200] }).join()).toMatch(/health check/);
  });
});
