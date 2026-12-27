import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { latestPanelRun } from './services/panel-runs.js';

const agent = new FakeAgent(), orch = new FakeOrchestrator();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = String(r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.body };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor(), other = actor();
let env: any, site2: any;
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' });
  env = s.body.environment;
  site2 = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Boutique', runtime_pack: 'php', mode: 'files' })).body;
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@atelier.test', client_role: 'collaborator' });
  await owner.call('PUT', `/api/sites/${site2.site.id}/permissions/${col.body.id}`, { permissions: ['view'] });
  await collab.login('yao@atelier.test', col.body.initialPassword);
  const c2 = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@autre.test' } });
  await other.login('kofi@autre.test', c2.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('activity of the top bar', () => {
  it('lists what is under way, then what just finished, to the people who may see the site', async () => {
    const a = (await owner.call('GET', '/api/activity')).body;
    const deploy = a.active.find((i: any) => i.environment_id === env.id && i.kind === 'deploy');
    expect(deploy).toMatchObject({ site_name: 'Blog', environment_name: 'production', type: 'operation' });
    expect(deploy.deployment_id).toBeTypeOf('number');
    expect(a.active.filter((i: any) => i.kind === 'deploy')).toHaveLength(2);
    // A collaborator only sees the site shared with them; another customer sees nothing; the team sees all.
    const c = (await collab.call('GET', '/api/activity')).body;
    expect(c.active.map((i: any) => i.site_name)).toEqual(['Boutique']);
    expect((await other.call('GET', '/api/activity')).body).toEqual({ active: [], recent: [], held: false });
    expect((await admin.call('GET', '/api/activity')).body.active.length).toBe(2);
    // An update of the panel holds the queue: it is told, to the customer too.
    expect(a.held).toBe(false);
    await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('operations-paused','update')`);
    expect((await owner.call('GET', '/api/activity')).body.held).toBe(true);
    await ctx.db.query(`DELETE FROM navirack_meta WHERE key='operations-paused'`);
    await drain();
    const after = (await owner.call('GET', '/api/activity')).body;
    expect(after.active).toHaveLength(0);
    expect(after.recent.filter((i: any) => i.kind === 'deploy' && i.status === 'succeeded')).toHaveLength(2);
    expect((await app.inject({ method: 'GET', url: '/api/activity' })).statusCode).toBe(401);
  });

  it('a deploy that failed or was cancelled is not shown as succeeded', async () => {
    const shown = async (deployment: number) => (await owner.call('GET', '/api/activity')).body.recent.find((i: any) => i.deployment_id === deployment);
    const deploy = async () => (await owner.call('POST', `/api/environments/${env.id}/deployments`, {})).body.id as number;
    orch.failNext = true;
    const failed = await deploy();
    await drain();
    expect(await shown(failed)).toMatchObject({ kind: 'deploy', status: 'failed', error: 'Le moteur a signalé un échec ; la version précédente reste en ligne.' });

    // An internal detail stays in the log, which has a permission of its own.
    const status = orch.status;
    orch.status = async () => { throw new Error('refused by 10.0.0.5'); };
    const broken = await deploy();
    await drain();
    orch.status = status;
    expect(await shown(broken)).toMatchObject({ status: 'failed', error: 'Erreur interne : voir le journal du déploiement' });
    expect((await owner.call('GET', `/api/deployments/${broken}/logs`)).body.map((l: any) => l.line).join()).toContain('refused by 10.0.0.5');

    // Cancelled while it runs, also when the engine reports its failure at the same moment.
    for (const engine of ['running', 'failed'] as const) {
      const cancelled = await deploy();
      const get = orch.getDeployment;
      orch.getDeployment = async (ref: string) => {
        orch.getDeployment = get;
        expect((await owner.call('POST', `/api/deployments/${cancelled}/cancel`, {})).status).toBe(200);
        return { ...(await get.call(orch, ref)), status: engine };
      };
      await drain();
      expect(await shown(cancelled)).toMatchObject({ status: 'cancelled', error: null });
      expect((await owner.call('GET', `/api/deployments/${cancelled}`)).body.status).toBe('cancelled');
    }

    const good = await deploy();
    await drain();
    expect(await shown(good)).toMatchObject({ status: 'succeeded', error: null });
    // The list of what just finished is short: the next tests read it too.
    await ctx.db.query(`DELETE FROM operations WHERE (payload->>'deploymentId')::int >= $1`, [failed]);
  });

  it('hides the sites of a private client from the team', async () => {
    const id = (await owner.call('GET', '/api/me')).body.clientId;
    await ctx.db.query(`UPDATE clients SET private=true WHERE id=$1`, [id]);
    await owner.call('POST', `/api/environments/${env.id}/backups`, {});
    expect((await owner.call('GET', '/api/activity')).body.active.map((i: any) => i.kind)).toContain('backup');
    const seen = (await admin.call('GET', '/api/activity')).body;
    expect([...seen.active, ...seen.recent].filter((i: any) => i.site_name)).toEqual([]);
    await ctx.db.query(`UPDATE clients SET private=false WHERE id=$1`, [id]);
    await drain();
  });

  it('shows the work asked for on a mailbox, to the people who manage the mailboxes only', async () => {
    const me = (await owner.call('GET', '/api/me')).body;
    const d = (await ctx.db.query(`INSERT INTO mail_domains (client_id, domain, dkim_public, dkim_private_enc) VALUES ($1,'atelier.test','x','x') RETURNING id`, [me.clientId])).rows[0].id;
    const m = (await ctx.db.query(`INSERT INTO mailboxes (domain_id, address, password_hash, quota_mb) VALUES ($1,'a@atelier.test','x',100) RETURNING id`, [d])).rows[0].id;
    await ctx.db.query(`INSERT INTO mail_jobs (mailbox_id, client_id, kind, created_by) VALUES ($1,$2,'export',$3)`, [m, me.clientId, me.id]);
    const mine = (await owner.call('GET', '/api/activity')).body.active;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: 'mail', kind: 'export', status: 'queued', subject: 'a@atelier.test', target: String(d) });
    expect((await admin.call('GET', '/api/activity')).body.active).toHaveLength(1);
    expect((await collab.call('GET', '/api/activity')).body.active).toHaveLength(0);
    expect((await other.call('GET', '/api/activity')).body.active).toHaveLength(0);
    await ctx.db.query(`DELETE FROM mail_domains WHERE id=$1`, [d]);
  });

  it('follows the update of the panel, for the team only, and finds it again after the restart', async () => {
    agent.updateStepMs = 700;
    const run = (await admin.call('POST', '/api/server/update', { action: 'update' })).body;
    const [item] = (await admin.call('GET', '/api/activity')).body.active;
    expect(item).toMatchObject({ type: 'panel', kind: 'update', status: 'running', target: run.id, subject: run.to, progress: { done: 0, total: 8, step: 'Récupération des sources', percent: null } });
    expect((await owner.call('GET', '/api/activity')).body.active).toHaveLength(0);
    // The update restarts the panel: a new process knows nothing of the run, and reads it from the host.
    const restarted = { ...ctx };
    expect(await latestPanelRun(restarted)).toMatchObject({ id: run.id, state: 'running' });
    // The agent is being replaced: the last known state stays.
    const real = agent.panelUpdateRun.bind(agent);
    agent.panelUpdateRun = async () => { throw new Error('connect ENOENT /run/navirack/agent.sock'); };
    await new Promise((r) => setTimeout(r, 1100));
    expect((await admin.call('GET', '/api/activity')).body.active[0]).toMatchObject({ target: run.id, status: 'running' });
    agent.panelUpdateRun = real;
    agent.updateStepMs = 1;
    await new Promise((r) => setTimeout(r, 5100));
    const end = (await admin.call('GET', '/api/activity')).body;
    expect(end.active).toHaveLength(0);
    expect(end.recent.find((i: any) => i.type === 'panel')).toMatchObject({ status: 'succeeded', target: run.id });
  }, 15_000);

  it('says which step a restore and an import have reached, with the percentage the server gives', async () => {
    const now = async (kind: string) => (await owner.call('GET', '/api/activity')).body.active.find((i: any) => i.kind === kind && i.environment_id === env.id);
    const seen = async (kind: string, step: string) => {
      for (let i = 0; i < 100; i++) { const x = await now(kind); if (x?.progress?.step === step) return x.progress; await new Promise((r) => setTimeout(r, 100)); }
      throw new Error(`${step} never shown`);
    };
    await owner.call('POST', `/api/environments/${env.id}/backups`, {});
    await drain();
    const b = (await owner.call('GET', `/api/environments/${env.id}/backups`)).body[0];
    // The agent is held in the middle of its call, and tells where it is at.
    let go: () => void = () => undefined;
    const real = agent.restore.bind(agent);
    agent.restore = async (...x: Parameters<typeof real>) => { agent.progress.set(x[0], { phase: 'files', percent: 40 }); await new Promise<void>((r) => { go = r; }); agent.progress.delete(x[0]); return real(...x); };
    expect((await owner.call('POST', `/api/backups/${b.id}/restore`, { confirm: env.name })).status).toBeLessThan(300);
    const work = drain();
    try { expect(await seen('restore', 'Remise en place des fichiers')).toEqual({ step: 'Remise en place des fichiers', percent: 40, done: 2, total: 4 }); }
    finally { agent.restore = real; go(); await work; }
    expect(await now('restore')).toBeUndefined();

    // An agent from before this feature: the step known by the panel is shown, without a percentage.
    const importSite = agent.importSite.bind(agent), siteProgress = agent.siteProgress;
    let asked = 0;
    agent.siteProgress = async () => { asked++; throw new Error('unknown method "siteProgress"'); };
    agent.importSite = async (...x: Parameters<typeof importSite>) => { await new Promise<void>((r) => { go = r; }); return importSite(...x); };
    expect((await owner.call('POST', `/api/environments/${env.id}/import`, { source: '/import/site.zip', confirm: env.name })).status).toBeLessThan(300);
    const second = drain();
    try {
      expect(await seen('import', 'Installation des fichiers')).toEqual({ step: 'Installation des fichiers', percent: null, done: 3, total: 7 });
      await new Promise((r) => setTimeout(r, 4500));
      expect(asked).toBe(1);
    } finally { agent.importSite = importSite; agent.siteProgress = siteProgress; go(); await second; }
  }, 30_000);
});
