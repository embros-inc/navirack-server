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
  environmentSlug: 'boutique-prod', projectRef: 'gsm-kone', resourceRef: null, dockerfile: 'FROM php:8.3-apache\n', imageTag: 'gsm/php:8.3.12-apache',
  env: { DB_PASSWORD: 'secret-value', PORT: '8080' }, files: [{ path: '/usr/local/etc/php/conf.d/99-gsm.ini', content: 'memory_limit=256M\n' }],
  domains: ['boutique.ci'], git: null, limits: { cpu: 1, memoryMb: 512 }, sleepAfterMin: null,
  middlewares: { labels: { 'traefik.http.middlewares.gsm-boutique-prod-https.redirectscheme.scheme': 'https' }, chain: ['gsm-boutique-prod-https'] },
  volumePath: '/var/www/html', ...over,
});

async function untilDone(o: NativeOrchestrator, ref: string) {
  for (let i = 0; i < 20; i++) { const d = await o.getDeployment(ref); if (d.status !== 'running' && d.status !== 'queued') return d; }
  throw new Error('not finished');
}

describe('moteur natif (unitaire, agent simulé)', () => {
  it('déploie via l\'agent : spécification complète, références natives, image du moteur enregistrée', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    const h = await o.deploy(spec({ git: { repo: 'https://github.com/kone/boutique.git', ref: 'main' } }));
    expect(h.resourceRef).toBe('gsm-boutique-prod');
    expect(h.deploymentRef).toMatch(/^boutique-prod@j\d{10}-[0-9a-f]{6}$/);
    expect(h.imageTag).toMatch(/^gsm-site\/boutique-prod:j/);
    const [slug, sent] = agent.last('engineDeploy') as [string, EngineSpec];
    expect(slug).toBe('boutique-prod');
    expect(sent).toMatchObject({ port: 8080, cpu: 1, memoryMb: 512, volumePath: '/var/www/html', healthPath: '/', runtimeTag: 'gsm/php:8.3.12-apache',
      domains: ['boutique.ci'], git: { repo: 'https://github.com/kone/boutique.git', ref: 'main' }, sleepAfterMin: 0 });
    expect(sent.middlewares.chain).toEqual(['gsm-boutique-prod-https']);
    expect(sent.env.DB_PASSWORD).toBe('secret-value'); // goes to the agent's 0600 env file, never a command line
    const d = await untilDone(o, h.deploymentRef);
    expect(d.status).toBe('succeeded');
    expect(d.commitSha).toBe('a1b2c3d4e5f6');
    expect(d.logs.at(-1)).toMatch(/Bascule du trafic/);
    expect(await o.status(h.resourceRef)).toBe('running');
  });

  it('port : contrat du pack, sinon contrôle de santé, sinon PORT, sinon 8080', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    await o.deploy(spec({ port: 3000 }));
    expect((agent.last('engineDeploy') as any)[1].port).toBe(3000);
    await o.deploy(spec({ port: undefined, healthcheck: { path: '/sante', port: 8000 } }));
    expect((agent.last('engineDeploy') as any)[1]).toMatchObject({ port: 8000, healthPath: '/sante' });
    await o.deploy(spec({ port: undefined, env: {} }));
    expect((agent.last('engineDeploy') as any)[1].port).toBe(8080);
  });

  it('marche, arrêt, redémarrage, retour arrière vers une image gardée, suppression', async () => {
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
    await expect(o.rollback(h.resourceRef, 'gsm/php:8.3.12-apache')).rejects.toThrow('native engine');
    await o.remove(h.resourceRef);
    expect(await o.status(h.resourceRef)).toBe('unknown');
  });

  it('échec et annulation remontés tels quels', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    agent.failNextEngineDeploy = true;
    const h = await o.deploy(spec());
    expect((await untilDone(o, h.deploymentRef)).status).toBe('failed');
    const h2 = await o.deploy(spec());
    await o.cancelDeployment(h2.deploymentRef);
    expect((await o.getDeployment(h2.deploymentRef)).status).toBe('cancelled');
  });

  it('bases en un clic : sur l\'environnement, référence = nom d\'hôte sur son réseau privé', async () => {
    const agent = new RecordingAgent();
    const o = new NativeOrchestrator(() => agent);
    await expect(o.createDatabase({ kind: 'redis', name: 'x', password: 'p', memoryMb: 128 })).rejects.toThrow('environnement');
    const db = await o.createDatabase({ kind: 'redis', name: 'gsm-boutique-prod-redis', password: 'AbcdefGhijklmnop1234', memoryMb: 128, environmentSlug: 'boutique-prod' });
    expect(db).toEqual({ ref: 'gsmdb-redis-boutique-prod', host: 'gsmdb-redis-boutique-prod' });
    await o.removeDatabase(db.ref);
    expect(agent.last('engineDbRemove')).toEqual(['boutique-prod', 'redis']);
    await expect(o.removeDatabase('coolify-uuid-1234')).rejects.toThrow('invalide');
  });

  it('références d\'un autre moteur refusées ; état du moteur', async () => {
    const o = new NativeOrchestrator(() => new FakeAgent());
    await expect(o.stop('a1b2c3-coolify-uuid')).rejects.toThrow('invalide');
    await expect(o.getDeployment('deployment-uuid')).rejects.toThrow('invalide');
    expect(await o.ensureProject('kone', null)).toBe('gsm-kone');
    const p = await o.ping();
    expect(p.ok).toBe(true);
    expect(p.detail).toMatch(/simulation.*gsm-proxy/);
  });
});

describe('moteur natif dans le panneau (isolement, parcours, plusieurs serveurs)', () => {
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
    await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
    await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
    const plan = (await call('GET', '/api/plans')).body[0];
    const c = await call('POST', '/api/clients', { name: 'Imprimerie Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
    const s = await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Catalogue', runtime_pack: 'php', mode: 'files' });
    envId = s.body.environment.id;
    envSlug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
  });
  afterAll(async () => { await app.close(); await ctx.db.close(); });

  it('le panneau choisit le moteur natif : déploiement, référence gsm-<slug>, image du moteur sur le déploiement', async () => {
    expect(ctx.orch.name).toBe('native');
    expect((await call('GET', '/healthz')).body.orchestrator).toBe('native');
    await drain();
    const env = (await ctx.db.query(`SELECT orchestrator_ref, status FROM environments WHERE id=$1`, [envId])).rows[0];
    expect(env).toEqual({ orchestrator_ref: `gsm-${envSlug}`, status: 'running' });
    const dep = (await ctx.db.query(`SELECT status, image_tag, orchestrator_ref FROM deployments WHERE environment_id=$1 ORDER BY id DESC LIMIT 1`, [envId])).rows[0];
    expect(dep.status).toBe('succeeded');
    expect(dep.image_tag).toMatch(new RegExp(`^gsm-site/${envSlug}:j`));
    expect(dep.orchestrator_ref).toMatch(new RegExp(`^${envSlug}@j`));
    const sent = (agent.last('engineDeploy') as [string, EngineSpec])[1];
    expect(sent).toMatchObject({ port: 8080, volumePath: '/var/www/html' });
  });

  it('arrêt et démarrage depuis le panneau ; retour arrière vers l\'image gardée', async () => {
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
  });

  it('Redis en un clic : conteneur sur le réseau privé de l\'environnement, REDIS_URL pointe dessus', async () => {
    const r = await call('POST', `/api/environments/${envId}/services`, { kind: 'redis' });
    expect(r.status).toBe(200);
    expect(agent.engineDbs.has(`gsmdb-redis-${envSlug}`)).toBe(true);
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    expect(vars.REDIS_URL).toMatch(new RegExp(`@gsmdb-redis-${envSlug}:6379/0$`));
  });

  it('domaines et règles web à chaud : le proxy les reçoit, ni redémarrage ni reconstruction', async () => {
    await drain();
    const deploys = agent.calls.filter((c) => c.method === 'engineDeploy').length;
    const actions = agent.calls.filter((c) => c.method === 'engineAction').length;
    const r = await call('PUT', `/api/environments/${envId}/domains`, { domains: ['catalogue.ci', 'client1.catalogue.ci'] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ live: true, deploymentId: null });
    expect(agent.routeChanges.at(-1)).toMatchObject({ envSlug, domains: ['catalogue.ci', 'client1.catalogue.ci'] });
    const w = await call('PUT', `/api/environments/${envId}/web-rules`, { rules: { force_https: true, hsts: true } });
    expect(w.body).toMatchObject({ live: true, deploymentId: null });
    expect(agent.routeChanges.at(-1)?.middlewares.chain).toEqual(expect.arrayContaining([`gsm-${envSlug}-https`, `gsm-${envSlug}-hsts`]));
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
    await expect(ctx.orch.updateRoutes('gsm-site-inconnu', 'site-inconnu', ['x.ci'], { labels: {}, chain: [] })).rejects.toThrow('Isolement');
  });

  it('fichiers sensibles : bloqués par défaut ; le site peut les servir avec une décharge ; réglage du serveur', async () => {
    const last = () => agent.routeChanges.at(-1)!.middlewares;
    const st = await call('GET', `/api/environments/${envId}/sensitive-files`);
    expect(st.body).toMatchObject({ mode: 'inherit', blocked: true, server_default: true, waiver: null });
    expect(st.body.waiver_text).toMatch(/dégage l'hébergeur/);
    // Without the disclaimer: refused.
    expect((await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'allow' })).status).toBe(422);
    const ok = await call('PUT', `/api/environments/${envId}/sensitive-files`, { mode: 'allow', accept_waiver: true });
    expect(ok.body).toMatchObject({ mode: 'allow', blocked: false, live: true, deploymentId: null, waiver: { email: 'admin@gsm.test' } });
    expect(last().blockSensitive).toBe(false);
    const log = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='environment.sensitive_files_allowed' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(log.details.waiver_text).toMatch(/dégage/);
    // The general web-rules form cannot change it (nor the stored disclaimer).
    await call('PUT', `/api/environments/${envId}/web-rules`, { rules: { force_https: true, sensitive_files: 'block' } });
    expect((await call('GET', `/api/environments/${envId}/sensitive-files`)).body).toMatchObject({ mode: 'allow', waiver: { email: 'admin@gsm.test' } });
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

  it('isolement : seules les ressources natives que GSM a enregistrées sont touchées', async () => {
    await expect(ctx.orch.stop('coolify-proxy')).rejects.toThrow('Isolement');
    await expect(ctx.orch.stop('gsm-site-inconnu')).rejects.toThrow('Isolement');
    await expect(ctx.orch.remove('gsmdb-redis-autre')).rejects.toThrow('Isolement');
    await expect(ctx.orch.removeDatabase('gsm-' + envSlug)).rejects.toThrow('Isolement');
    await expect(ctx.orch.getDeployment(`${envSlug}@j1764400000-abcdef`)).rejects.toThrow('Isolement');
    await expect(ctx.orch.deploy({ ...spec(), environmentSlug: 'pas-dans-gsm' })).rejects.toThrow('Isolement');
    await expect(ctx.orch.createDatabase({ kind: 'redis', name: 'x', password: 'AbcdefGhijklmnop1234', memoryMb: 64, environmentSlug: 'pas-dans-gsm' })).rejects.toThrow('Isolement');
    await expect(ctx.orch.status(`gsm-${envSlug}`)).resolves.toBe('running');
    const guarded = guardOrchestrator(new NativeOrchestrator(() => agent), () => ctx.db);
    await expect(guarded.start('traefik')).rejects.toThrow('moteur natif');
  });

  it('plusieurs serveurs : les appels du moteur vont à l\'agent du serveur de l\'environnement', async () => {
    const srv = (await ctx.db.query(`INSERT INTO servers (name) VALUES ('vps-2') RETURNING id`)).rows[0];
    ctx.hub.onServersChanged();
    await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [envId, srv.id]);
    const seen: { server: number; method: string; args: any }[] = [];
    ctx.hub.call = async (server: number, _name: string, method: string, args: any) => { seen.push({ server, method, args }); return method === 'engineStatus' ? 'running' : null; };
    const before = agent.calls.length;
    expect(await ctx.orch.status(`gsm-${envSlug}`)).toBe('running');
    await ctx.orch.stop(`gsm-${envSlug}`);
    expect(seen.map((s) => [s.server, s.method])).toEqual([[srv.id, 'engineStatus'], [srv.id, 'engineAction']]);
    expect(seen[1].args).toEqual({ envSlug, action: 'stop' });
    expect(agent.calls.slice(before).filter((c) => c.method !== 'engineInfo')).toEqual([]);
  });
});
