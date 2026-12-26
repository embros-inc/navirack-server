import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAgent, type EngineSpec } from './agent.js';
import { NativeOrchestrator } from './orchestrator-native.js';
import { guardOrchestrator } from './orchestrator-guard.js';
import type { DeploySpec } from './orchestrator.js';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

/** Fake agent that records the engine calls it receives. */
class RecordingAgent extends FakeAgent {
  calls: { method: string; args: unknown[] }[] = [];
  constructor() {
    super();
    for (const m of ['engineDeploy', 'engineRollback', 'engineJob', 'engineCancel', 'engineAction', 'engineStatus', 'engineDbCreate', 'engineDbRemove', 'engineInfo'] as const) {
      const orig = (this as any)[m].bind(this);
      (this as any)[m] = async (...args: unknown[]) => { this.calls.push({ method: m, args }); return orig(...args); };
    }
  }
  last(method: string) { return [...this.calls].reverse().find((c) => c.method === method)?.args; }
}

const spec = (over: Partial<DeploySpec> = {}): DeploySpec => ({
  environmentSlug: 'boutique-prod', projectRef: 'navirack-kone', resourceRef: null, dockerfile: 'FROM php:8.3-apache\n', imageTag: 'navirack/php:8.3.12-apache',
  env: { DB_PASSWORD: 'secret-value', PORT: '8080' }, files: [{ path: '/usr/local/etc/php/conf.d/99-navirack.ini', content: 'memory_limit=256M\n' }],
  domains: ['boutique.ci'], git: null, limits: { cpu: 1, memoryMb: 512 }, sleepAfterMin: null,
  middlewares: { labels: { 'traefik.http.middlewares.navirack-boutique-prod-https.redirectscheme.scheme': 'https' }, chain: ['navirack-boutique-prod-https'] },
  volumePath: '/var/www/html', ...over,
});

async function untilDone(o: NativeOrchestrator, ref: string) {
  for (let i = 0; i < 20; i++) { const d = await o.getDeployment(ref); if (d.status !== 'running' && d.status !== 'queued') return d; }
  throw new Error('not finished');
}

describe('native engine (unit, simulated agent)', () => {
  it('deploys through the agent: full spec, native references, engine image recorded', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    const h = await o.deploy(spec({ git: { repo: 'https://github.com/kone/boutique.git', ref: 'main' } }));
    expect(h.resourceRef).toBe('navirack-boutique-prod');
    expect(h.deploymentRef).toMatch(/^boutique-prod@j\d{10}-[0-9a-f]{6}$/);
    expect(h.imageTag).toMatch(/^navirack-site\/boutique-prod:j/);
    const [slug, sent] = agent.last('engineDeploy') as [string, EngineSpec];
    expect(slug).toBe('boutique-prod');
    expect(sent).toMatchObject({ port: 8080, cpu: 1, memoryMb: 512, volumePath: '/var/www/html', healthPath: '/', runtimeTag: 'navirack/php:8.3.12-apache',
      domains: ['boutique.ci'], git: { repo: 'https://github.com/kone/boutique.git', ref: 'main' }, sleepAfterMin: 0 });
    expect(sent.middlewares.chain).toEqual(['navirack-boutique-prod-https']);
    expect(sent.env.DB_PASSWORD).toBe('secret-value'); // goes to the agent's 0600 env file, never a command line
    const d = await untilDone(o, h.deploymentRef);
    expect(d.status).toBe('succeeded');
    expect(d.commitSha).toBe('a1b2c3d4e5f6');
    expect(d.logs.at(-1)).toMatch(/Bascule du trafic/);
    expect(await o.status(h.resourceRef)).toBe('running');
  });

  it('port: pack contract, else health check, else PORT, else 8080', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    await o.deploy(spec({ port: 3000 }));
    expect((agent.last('engineDeploy') as any)[1].port).toBe(3000);
    await o.deploy(spec({ port: undefined, healthcheck: { path: '/sante', port: 8000 } }));
    expect((agent.last('engineDeploy') as any)[1]).toMatchObject({ port: 8000, healthPath: '/sante' });
    await o.deploy(spec({ port: undefined, env: {} }));
    expect((agent.last('engineDeploy') as any)[1].port).toBe(8080);
  });

  it('start, stop, restart, rollback to a kept image, deletion', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    const h = await o.deploy(spec());
    await untilDone(o, h.deploymentRef);
    await o.stop(h.resourceRef);
    expect(await o.status(h.resourceRef)).toBe('stopped');
    expect(agent.last('engineAction')).toEqual(['boutique-prod', 'stop']);
    await o.start(h.resourceRef);
    await o.restart(h.resourceRef);
    expect(await o.status(h.resourceRef)).toBe('running');
    const rb = await o.rollback(h.resourceRef, h.imageTag!);
    expect(agent.last('engineRollback')).toEqual(['boutique-prod', h.imageTag]);
    expect(rb.imageTag).toBe(h.imageTag);
    expect((await untilDone(o, rb.deploymentRef)).status).toBe('succeeded');
    await expect(o.rollback(h.resourceRef, 'navirack/php:8.3.12-apache')).rejects.toThrow('native engine');
    await o.remove(h.resourceRef);
    expect(await o.status(h.resourceRef)).toBe('unknown');
  });

  it('failure and cancellation passed through as is', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    agent.failNextEngineDeploy = true;
    const h = await o.deploy(spec());
    expect((await untilDone(o, h.deploymentRef)).status).toBe('failed');
    const h2 = await o.deploy(spec());
    await o.cancelDeployment(h2.deploymentRef);
    expect((await o.getDeployment(h2.deploymentRef)).status).toBe('cancelled');
  });

  it('one-click databases: on the environment, reference = host name on its private network', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    await expect(o.createDatabase({ kind: 'redis', name: 'x', password: 'p', memoryMb: 128 })).rejects.toThrow('environnement');
    const db = await o.createDatabase({ kind: 'redis', name: 'navirack-boutique-prod-redis', password: 'AbcdefGhijklmnop1234', memoryMb: 128, environmentSlug: 'boutique-prod' });
    expect(db).toEqual({ ref: 'navirackdb-redis-boutique-prod', host: 'navirackdb-redis-boutique-prod' });
    await o.removeDatabase(db.ref);
    expect(agent.last('engineDbRemove')).toEqual(['boutique-prod', 'redis']);
    await expect(o.removeDatabase('coolify-uuid-1234')).rejects.toThrow('invalide');
  });

  it('references of another engine rejected; engine state', async () => {
    const o = new NativeOrchestrator(() => new FakeAgent());
    await expect(o.stop('a1b2c3-coolify-uuid')).rejects.toThrow('invalide');
    await expect(o.getDeployment('deployment-uuid')).rejects.toThrow('invalide');
    expect(await o.ensureProject('kone', null)).toBe('navirack-kone');
    const p = await o.ping();
    expect(p.ok).toBe(true);
    expect(p.detail).toMatch(/simulation.*navirack-proxy/);
  });
});

describe('native engine in the panel (isolation, flow, several servers)', () => {
  const agent = new RecordingAgent();
  let app: any, ctx: any, envId = 0, envSlug = '';
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); };

  beforeAll(async () => {
    ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', orchestrator: 'native' }, agent, mailer: new LogMailer(), pollMs: 0 }));
    await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
    await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
    const plan = (await call('GET', '/api/plans')).body[0];
    const c = await call('POST', '/api/clients', { name: 'Imprimerie Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
    const s = await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Catalogue', runtime_pack: 'php', mode: 'files' });
    envId = s.body.environment.id;
    envSlug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
  });
  afterAll(async () => { await app.close(); await ctx.db.close(); });

  it('the panel picks the native engine: deployment, navirack-<slug> reference, engine image on the deployment', async () => {
    expect(ctx.orch.name).toBe('native');
    expect((await call('GET', '/healthz')).body.orchestrator).toBe('native');
    await drain();
    const env = (await ctx.db.query(`SELECT orchestrator_ref, status FROM environments WHERE id=$1`, [envId])).rows[0];
    expect(env).toEqual({ orchestrator_ref: `navirack-${envSlug}`, status: 'running' });
    const dep = (await ctx.db.query(`SELECT status, image_tag, orchestrator_ref FROM deployments WHERE environment_id=$1 ORDER BY id DESC LIMIT 1`, [envId])).rows[0];
    expect(dep.status).toBe('succeeded');
    expect(dep.image_tag).toMatch(new RegExp(`^navirack-site/${envSlug}:j`));
    expect(dep.orchestrator_ref).toMatch(new RegExp(`^${envSlug}@j`));
    const sent = (agent.last('engineDeploy') as [string, EngineSpec])[1];
    expect(sent).toMatchObject({ port: 8080, volumePath: '/var/www/html' });
  });

  it('stop and start from the panel; rollback to the kept image', async () => {
    expect((await call('POST', `/api/environments/${envId}/actions/stop`)).status).toBeLessThan(300);
    await drain();
    expect(agent.engine.get(envSlug)?.state).toBe('stopped');
    expect((await call('POST', `/api/environments/${envId}/actions/start`)).status).toBeLessThan(300);
    await drain();
    expect(agent.engine.get(envSlug)?.state).toBe('running');
    const first = (await ctx.db.query(`SELECT id, image_tag FROM deployments WHERE environment_id=$1 AND status='succeeded' ORDER BY id LIMIT 1`, [envId])).rows[0];
    await call('POST', `/api/environments/${envId}/deployments`, {});
    await drain();
    const rb = await call('POST', `/api/deployments/${first.id}/rollback`);
    expect(rb.status).toBe(200);
    await drain();
    expect((await call('GET', `/api/deployments/${rb.body.id}`)).body.status).toBe('succeeded');
    expect(agent.last('engineRollback')).toEqual([envSlug, first.image_tag]);
    // Once three newer versions are online, the engine no longer holds that image: it is not offered any more.
    for (let i = 0; i < 3; i++) { await call('POST', `/api/environments/${envId}/deployments`, {}); await drain(); }
    const list = (await call('GET', `/api/environments/${envId}/deployments`)).body as { id: number; can_rollback: boolean }[];
    expect(list.filter((d) => d.can_rollback)).toHaveLength(3);
    expect(list.find((d) => d.id === first.id)!.can_rollback).toBe(false);
    expect((await call('POST', `/api/deployments/${first.id}/rollback`)).status).toBe(409);
  });

  it('a site never deployed still leaves the server when it is deleted: its volume and its services are there', async () => {
    const site = (await call('POST', '/api/sites', { client_id: (await ctx.db.query(`SELECT id FROM clients LIMIT 1`)).rows[0].id, name: 'À moitié copié', runtime_pack: 'php', mode: 'files' })).body;
    await ctx.db.query(`UPDATE operations SET status='cancelled' WHERE environment_id=$1`, [site.environment.id]);
    const calls: string[] = [], act = agent.engineAction;
    agent.engineAction = async function (slug: string, what: any) { calls.push(`${slug} ${what}`); return act.call(agent, slug, what); };
    try { expect((await call('DELETE', `/api/sites/${site.site.id}`, { confirm: 'À moitié copié' })).status).toBe(200); } finally { agent.engineAction = act; }
    expect(calls).toEqual([`${site.environment.slug} remove`]);
  });

  it('one-click Redis: container on the environment\'s private network, REDIS_URL points at it', async () => {
    const r = await call('POST', `/api/environments/${envId}/services`, { kind: 'redis' });
    expect(r.status).toBe(200);
    expect(agent.engineDbs.has(`navirackdb-redis-${envSlug}`)).toBe(true);
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    expect(vars.REDIS_URL).toMatch(new RegExp(`@navirackdb-redis-${envSlug}:6379/0$`));
  });

  it('hot domains and web rules: the proxy receives them, with no restart or rebuild', async () => {
    await drain();
    const deploys = agent.calls.filter((c) => c.method === 'engineDeploy').length;
    const actions = agent.calls.filter((c) => c.method === 'engineAction').length;
    const r = await call('PUT', `/api/environments/${envId}/domains`, { domains: ['catalogue.ci', 'client1.catalogue.ci'] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ live: true, deploymentId: null });
    expect(agent.routeChanges.at(-1)).toMatchObject({ envSlug, domains: ['catalogue.ci', 'client1.catalogue.ci'] });
    const w = await call('PUT', `/api/environments/${envId}/web-rules`, { rules: { force_https: true, hsts: true } });
    expect(w.body).toMatchObject({ live: true, deploymentId: null });
    expect(agent.routeChanges.at(-1)?.middlewares.chain).toEqual(expect.arrayContaining([`navirack-${envSlug}-https`, `navirack-${envSlug}-hsts`]));
    await drain();
    expect(agent.calls.filter((c) => c.method === 'engineDeploy').length).toBe(deploys);
    expect(agent.calls.filter((c) => c.method === 'engineAction').length).toBe(actions);
    // The engine cannot apply them live (container from before live routes): the redeployment does.
    const orig = agent.engineRoutes.bind(agent);
    agent.engineRoutes = async () => ({ applied: false, reason: 'legacy' });
    const legacy = await call('PUT', `/api/environments/${envId}/domains`, { domains: ['catalogue.ci'] });
    agent.engineRoutes = orig;
    expect(legacy.body.live).toBe(false);
    expect(legacy.body.deploymentId).toBeTruthy();
    await drain();
    expect((agent.last('engineDeploy') as [string, EngineSpec])[1].domains).toEqual(['catalogue.ci']);
    await expect(ctx.orch.updateRoutes('navirack-site-inconnu', 'site-inconnu', ['x.ci'], { labels: {}, chain: [] })).rejects.toThrow('Isolement');
  });

  it('sensitive files: blocked by default; the site can serve them with a waiver; server setting', async () => {
    const last = () => agent.routeChanges.at(-1)!.middlewares;
    const st = await call('GET', `/api/environments/${envId}/sensitive-files`);
    expect(st.body).toMatchObject({ mode: 'inherit', blocked: true, server_default: true, waiver: null });
    expect(st.body.waiver_text).toMatch(/dégage l'hébergeur/);
    // Without the disclaimer: refused.
    expect((await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'allow' })).status).toBe(422);
    const ok = await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'allow', accept_waiver: true });
    expect(ok.body).toMatchObject({ mode: 'allow', blocked: false, live: true, deploymentId: null, waiver: { email: 'admin@navirack.test' } });
    expect(last().blockSensitive).toBe(false);
    const log = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='environment.sensitive_files_allowed' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(log.details.waiver_text).toMatch(/dégage/);
    // The general web-rules form cannot change it (nor the stored disclaimer).
    await call('PUT', `/api/environments/${envId}/web-rules`, { rules: { force_https: true, sensitive_files: 'block' } });
    expect((await call('GET', `/api/environments/${envId}/sensitive-files`)).body).toMatchObject({ mode: 'allow', waiver: { email: 'admin@navirack.test' } });
    // Back to the server setting; the server setting off: not blocked, re-applied live on every site.
    await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'inherit' });
    expect(last().blockSensitive).toBe(true);
    const off = await call('PUT', '/api/settings/sensitive-files', { block: false });
    expect(off.body).toMatchObject({ block: false });
    expect(off.body.live).toBeGreaterThan(0);
    expect(last().blockSensitive).toBe(false);
    // A site may still block on its own.
    await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'block' });
    expect(last().blockSensitive).toBe(true);
    await call('PUT', '/api/settings/sensitive-files', { block: true });
    await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'inherit' });
    expect((await call('GET', '/api/settings/sensitive-files')).body).toEqual({ block: true, sites_allowing: 0 });
  });

  it('isolation: only native resources recorded by Navirack are touched', async () => {
    await expect(ctx.orch.stop('coolify-proxy')).rejects.toThrow('Isolement');
    await expect(ctx.orch.stop('navirack-site-inconnu')).rejects.toThrow('Isolement');
    await expect(ctx.orch.remove('navirackdb-redis-autre')).rejects.toThrow('Isolement');
    await expect(ctx.orch.removeDatabase('navirack-' + envSlug)).rejects.toThrow('Isolement');
    await expect(ctx.orch.getDeployment(`${envSlug}@j1764400000-abcdef`)).rejects.toThrow('Isolement');
    await expect(ctx.orch.deploy({ ...spec(), environmentSlug: 'pas-dans-navirack' })).rejects.toThrow('Isolement');
    await expect(ctx.orch.createDatabase({ kind: 'redis', name: 'x', password: 'AbcdefGhijklmnop1234', memoryMb: 64, environmentSlug: 'pas-dans-navirack' })).rejects.toThrow('Isolement');
    await expect(ctx.orch.status(`navirack-${envSlug}`)).resolves.toBe('running');
    const guarded = guardOrchestrator(new NativeOrchestrator(() => agent), () => ctx.db);
    await expect(guarded.start('traefik')).rejects.toThrow('moteur natif');
  });

  it('several servers: engine calls go to the agent of the environment\'s server', async () => {
    const srv = (await ctx.db.query(`INSERT INTO servers (name) VALUES ('vps-2') RETURNING id`)).rows[0];
    ctx.hub.onServersChanged();
    await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [envId, srv.id]);
    const seen: { server: number; method: string; args: any }[] = [];
    ctx.hub.call = async (server: number, _name: string, method: string, args: any) => { seen.push({ server, method, args }); return method === 'engineStatus' ? 'running' : null; };
    const before = agent.calls.length;
    expect(await ctx.orch.status(`navirack-${envSlug}`)).toBe('running');
    await ctx.orch.stop(`navirack-${envSlug}`);
    expect(seen.map((s) => [s.server, s.method])).toEqual([[srv.id, 'engineStatus'], [srv.id, 'engineAction']]);
    expect(seen[1].args).toEqual({ envSlug, action: 'stop' });
    expect(agent.calls.slice(before).filter((c) => c.method !== 'engineInfo')).toEqual([]);
  });
});
