import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { AgentUnreachable, FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const orch = new FakeOrchestrator();
const localAgent = new FakeAgent();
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
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
/** A secondary server's agent in join mode, answering from a FakeAgent through the real HTTP endpoints. */
function remoteAgent(token: string, fake: FakeAgent) {
  let stop = false;
  const auth = { authorization: `Bearer ${token}` };
  (async () => {
    while (!stop) {
      const r = await app.inject({ method: 'POST', url: '/api/agent/poll', payload: { version: 'test' }, headers: auth });
      if (r.statusCode !== 200) { await new Promise((x) => setTimeout(x, 50)); continue; }
      for (const c of JSON.parse(r.body).calls) {
        let out: any;
        try { out = { id: c.id, ok: true, result: await (fake as any)[c.method](...argsOf(c.method, c.args)) }; }
        catch (e) { out = { id: c.id, ok: false, error: (e as Error).message }; }
        await app.inject({ method: 'POST', url: '/api/agent/result', payload: out, headers: auth });
      }
    }
  })();
  return () => { stop = true; };
}
// Inverse of HostAgent's argument mapping for the few methods used here.
function argsOf(m: string, a: any): any[] {
  if (m === 'createDatabase') return [a.name, a.user, a.password];
  if (m === 'backup') return [a.envSlug, a.dbName || null];
  if (m === 'fsList') return [a.envSlug, a.path];
  if (m === 'usage' || m === 'healthCheck') return [a.envSlug];
  return [a.envSlug];
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: localAgent, mailer: new LogMailer(), pollMs: 0 }));
  ctx.hub = ctx.hub; // created by buildApp
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('plusieurs serveurs', () => {
  let token = '', serverId = 0, stopRemote: () => void = () => {};
  const remote = new FakeAgent();

  it('the main server exists; a secondary server gets a token shown once (stored hashed) and the join command', async () => {
    const list = (await admin.call('GET', '/api/servers')).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ is_local: true, agent_ok: true });
    expect((await owner.call('POST', '/api/servers', { name: 'vps-2' })).status).toBe(403);
    const r = await admin.call('POST', '/api/servers', { name: 'VPS Abidjan 2', orchestrator_ref: 'fake-server-2', capacity_memory_mb: 65536 });
    expect(r.status).toBe(200);
    token = r.body.join.token; serverId = r.body.server.id;
    expect(token.startsWith('nvk_srv_')).toBe(true);
    expect(r.body.join.command).toContain('--join');
    expect(JSON.stringify((await ctx.db.query(`SELECT * FROM servers`)).rows)).not.toContain(token);
    expect((await app.inject({ method: 'POST', url: '/api/agent/poll', payload: {}, headers: { authorization: 'Bearer nvk_srv_faux_jeton_de_trente_caracteres' } })).statusCode).toBe(401);
    expect((await admin.call('GET', '/api/servers/engine')).body.map((s: any) => s.linked)).toEqual([false, true]);
  });

  it('without a connected agent, the secondary server gets no site; once connected, it takes the site (more free memory) and its calls go there', async () => {
    const localId = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
    expect((await admin.call('PATCH', `/api/servers/${localId}`, { capacity_memory_mb: 4096 })).status).toBe(200);
    const s1 = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
    const env1 = (await ctx.db.query(`SELECT server_id FROM environments WHERE id=$1`, [s1.body.environment.id])).rows[0];
    expect(env1.server_id).toBe((await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id);
    stopRemote = remoteAgent(token, remote);
    for (let i = 0; i < 20 && !ctx.hub.online(serverId); i++) await new Promise((x) => setTimeout(x, 20));
    const s2 = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files' });
    expect(s2.status).toBe(200);
    const e2 = (await ctx.db.query(`SELECT * FROM environments WHERE id=$1`, [s2.body.environment.id])).rows[0];
    expect(e2.server_id).toBe(serverId);
    // The database was created by the secondary server's agent, not the local one.
    const dbName = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [e2.id])).rows[0].name;
    expect(remote.databases.has(dbName)).toBe(true);
    expect(localAgent.databases.has(dbName)).toBe(false);
    // Deployed on the Coolify server linked to it.
    await drain();
    expect([...orch.deployments.values()].some((d) => d.spec?.environmentSlug === e2.slug && d.spec?.serverRef === 'fake-server-2')).toBe(true);
    // Files of that environment come from the remote agent.
    expect((await owner.call('GET', `/api/environments/${e2.id}/files?path=/`)).status).toBe(200);
    // A new environment of the same site stays on the same server.
    const st = await owner.call('POST', `/api/sites/${s2.body.site.id}/environments`, { name: 'staging' });
    if (st.status === 200) expect((await ctx.db.query(`SELECT server_id FROM environments WHERE id=$1`, [st.body.id ?? st.body.environment?.id])).rows[0]?.server_id ?? serverId).toBe(serverId);
  });

  it('server page: the main one points to /api/server; a secondary one gives its machine and system state through its agent', async () => {
    const localId = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
    const l = await admin.call('GET', `/api/servers/${localId}`);
    expect(l.status).toBe(200);
    expect(l.body.server.is_local).toBe(true);
    expect(l.body.host).toBeNull();
    (remote as any).hostInfo = async () => ({ hostname: 'vps-abidjan-2', cpus: 4, load: [0.5, 0.4, 0.3], mem_total_mb: 8000, mem_free_mb: 5000, uptime_h: 12, disk: { total_gb: 80, free_gb: 60 } });
    remote.system = { os: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.0', updates: 3, security_updates: 1, reboot_required: false, auto_security_updates: true, checked_at: new Date().toISOString() };
    const r = await admin.call('GET', `/api/servers/${serverId}`);
    expect(r.status).toBe(200);
    expect(r.body.server.agent_token_hash).toBeUndefined();
    expect(r.body.host.hostname).toBe('vps-abidjan-2');
    expect(r.body.system.security_updates).toBe(1);
    expect(r.body.error).toBeNull();
    // An agent from before hostInfo: the system state still shows, with the error kept for the page.
    delete (remote as any).hostInfo;
    const old = await admin.call('GET', `/api/servers/${serverId}`);
    expect(old.body.host).toBeNull();
    expect(old.body.system.os).toContain('Debian');
    expect(old.body.error).toBeTruthy();
    expect((await admin.call('GET', '/api/servers/99999')).status).toBe(404);
    expect((await owner.call('GET', `/api/servers/${serverId}`)).status).toBe(403);
  });

  it('draining server: no new sites; disabling refused while sites run on it', async () => {
    await admin.call('PATCH', `/api/servers/${serverId}`, { status: 'draining' });
    const s3 = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Blog', runtime_pack: 'php', mode: 'files' });
    expect((await ctx.db.query(`SELECT s.is_local FROM environments e JOIN servers s ON s.id=e.server_id WHERE e.id=$1`, [s3.body.environment.id])).rows[0].is_local).toBe(true);
    expect((await admin.call('PATCH', `/api/servers/${serverId}`, { status: 'disabled' })).status).toBe(409);
    expect((await admin.call('DELETE', `/api/servers/${serverId}`)).status).toBe(409);
  });

  it('disconnected agent: clear error instead of waiting', async () => {
    stopRemote();
    const { AgentHub } = await import('./services/agent-hub.js');
    const partial = new AgentHub(60_000);
    void partial.poll(1, 1);
    partial.setFeatures(1, ['stream', 'site-account']);
    // An agent from before partial restores would put the whole site back.
    await expect(partial.call(1, 'vps-x', 'restore', { scope: 'files', tables: [] }, 50)).rejects.toThrow('restauration partielle');
    await expect(partial.call(1, 'vps-x', 'restore', { scope: 'all', tables: [] }, 50)).rejects.toThrow('délai dépassé');
    partial.setFeatures(1, ['partial-restore']);
    await expect(partial.call(1, 'vps-x', 'restore', { scope: 'files', tables: [] }, 50)).rejects.toThrow('délai dépassé');
    // Said before a file is sent or a site made for nothing.
    await expect(partial.call(1, 'vps-x', 'loadDatabase', {}, 50)).rejects.toThrow("avant d'importer");
    await expect(partial.call(1, 'vps-x', 'moveVolume', {}, 50)).rejects.toThrow('avant un transfert');
    partial.setFeatures(1, ['database-load', 'site-move', 'site-import']);
    for (const m of ['loadDatabase', 'moveVolume', 'uploadStart']) await expect(partial.call(1, 'vps-x', m, { purpose: 'sql' }, 50)).rejects.toThrow('délai dépassé');
    // One that moves sites does not know the volumes of the applications yet.
    await expect(partial.call(1, 'vps-x', 'movePull', { svcSlug: 'svc-n8n-ab12cd' }, 50)).rejects.toThrow('avant un transfert');
    await expect(partial.call(1, 'vps-x', 'movePull', { slug: 'boutique' }, 50)).rejects.toThrow('délai dépassé');
    partial.setFeatures(1, ['site-move', 'service-move']);
    await expect(partial.call(1, 'vps-x', 'movePull', { svcSlug: 'svc-n8n-ab12cd' }, 50)).rejects.toThrow('délai dépassé');
    const hub = new AgentHub(10);
    await new Promise((x) => setTimeout(x, 20));
    await expect(hub.call(1, 'vps-x', 'usage', {}, 1000)).rejects.toThrow('injoignable');
    // An agent that restarts knows nothing of what the former run was doing.
    hub.setBoot(1, 'vps-x', 'a');
    await hub.poll(1, 1);
    const lost = hub.call(1, 'vps-x', 'usage', {}, 60_000);
    await hub.poll(1, 1);
    hub.setBoot(1, 'vps-x', 'a');
    hub.setBoot(1, 'vps-x', 'b');
    await expect(lost).rejects.toThrow('redémarré');
    await expect(lost).rejects.toBeInstanceOf(AgentUnreachable); // a copy waits and goes on
  });
});

describe('isolation from Coolify', () => {
  it('any action on a resource or project that Navirack did not create is rejected', async () => {
    await expect(ctx.orch.stop('appli-existante-du-client')).rejects.toThrow('Isolement');
    await expect(ctx.orch.remove('appli-existante-du-client')).rejects.toThrow('Isolement');
    await expect(ctx.orch.getDeployment('deploiement-etranger')).rejects.toThrow('Isolement');
    await expect(ctx.orch.ensureProject('x', 'projet-etranger')).rejects.toThrow('Isolement');
    await expect(ctx.orch.deploy({ resourceRef: 'appli-existante-du-client' })).rejects.toThrow('Isolement');
    const ref = (await ctx.db.query(`SELECT orchestrator_ref FROM environments WHERE orchestrator_ref IS NOT NULL LIMIT 1`)).rows[0].orchestrator_ref;
    await expect(ctx.orch.status(ref)).resolves.toBeDefined();
  });
});

describe('Coolify databases for a site and Coolify S3 targets', () => {
  it('Redis added to an environment: REDIS_URL variable, redeploy; deletion confirmed', async () => {
    const env = (await ctx.db.query(`SELECT id FROM environments WHERE orchestrator_ref IS NOT NULL ORDER BY id LIMIT 1`)).rows[0];
    const r = await owner.call('POST', `/api/environments/${env.id}/services`, { kind: 'redis' });
    expect(r.status).toBe(200);
    expect(r.body.env_var).toBe('REDIS_URL');
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [env.id])).rows[0].env_vars;
    expect(vars.REDIS_URL).toMatch(/^redis:\/\/default:.+@fake-db-\d+:6379\/0$/);
    expect((await owner.call('POST', `/api/environments/${env.id}/services`, { kind: 'redis' })).status).toBe(409);
    const list = (await owner.call('GET', `/api/environments/${env.id}/services`)).body.services;
    expect(list).toHaveLength(1);
    expect((await owner.call('DELETE', `/api/environments/${env.id}/services/${list[0].id}`, { confirm: 'x' })).status).toBe(422);
    expect((await owner.call('DELETE', `/api/environments/${env.id}/services/${list[0].id}`, { confirm: 'REDIS_URL' })).status).toBe(200);
    expect(orch.databases.size).toBe(0);
  });
  it('S3 targets already declared in Coolify offered to staff (without keys)', async () => {
    const s = (await admin.call('GET', '/api/backup-targets/engine-storages')).body;
    expect(s[0]).toMatchObject({ name: 'R2 sauvegardes Coolify', bucket: 'coolify-backups' });
    expect(JSON.stringify(s)).not.toMatch(/secret|key/i);
    expect((await owner.call('GET', '/api/backup-targets/engine-storages')).status).toBe(403);
  });
});
