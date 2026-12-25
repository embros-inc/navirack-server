import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { createDeployment, enqueue, recoverInterrupted, workOnce } from './services/operations.js';

// A panel restart (update, crash) in the middle of an operation must not leave its environment blocked.
let app: any, ctx: any, envId: number, env2: number, admin: string, clientId: number;
const q = async (sql: string, args: unknown[] = []) => (await ctx.db.query(sql, args)).rows;

async function call(method: string, url: string, payload?: unknown, cookie = '') {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  return { body: r.body ? JSON.parse(r.body) : null, cookie: [r.headers['set-cookie']].flat().filter(Boolean).map((c: any) => c.split(';')[0]).join('; ') };
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  admin = (await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' })).cookie;
  const plan = (await call('GET', '/api/plans', undefined, admin)).body.find((p: any) => p.max_sites >= 10);
  const c = await call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } }, admin);
  clientId = c.body.client.id;
  envId = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' }, admin)).body.environment.id;
  env2 = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' }, admin)).body.environment.id;
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('operations cut short by a restart', () => {
  it('are closed as interrupted, with their deployment and backup, and the queues move again', async () => {
    const dep = await createDeployment(ctx, envId, { trigger: 'manual', authorId: null });
    // As if the panel had stopped in the middle of the deployment and of a backup on another site.
    await q(`UPDATE operations SET status='running', started_at=now() WHERE environment_id=$1 AND status='queued'`, [envId]);
    await q(`UPDATE deployments SET status='running' WHERE id=$1`, [dep.id]);
    await q(`UPDATE deployment_steps SET status='running' WHERE position=1 AND deployment_id=$1`, [dep.id]);
    await q(`UPDATE environments SET status='deploying' WHERE id=$1`, [envId]);
    const backup = (await q(`INSERT INTO backups (environment_id, kind, status) VALUES ($1, 'manual', 'running') RETURNING id`, [env2]))[0];
    await enqueue(ctx.db, env2, 'backup', { backupId: backup.id }, null);
    await q(`UPDATE operations SET status='running', started_at=now() WHERE environment_id=$1 AND status='queued'`, [env2]);
    await enqueue(ctx.db, envId, 'restart', {}, null);
    await enqueue(ctx.db, env2, 'restart', {}, null);

    expect(await workOnce(ctx)).toBe(0); // blocked behind the operations left "running"

    expect(await recoverInterrupted(ctx)).toBe(2);
    const ops = await q(`SELECT kind, status, error FROM operations WHERE error IS NOT NULL ORDER BY id`);
    expect(ops.length).toBe(2);
    expect(ops.every((o: any) => o.status === 'failed' && /restart|redémarrage/.test(o.error))).toBe(true);
    expect((await q(`SELECT status FROM deployments WHERE id=$1`, [dep.id]))[0].status).toBe('failed');
    expect((await q(`SELECT count(*)::int AS n FROM deployment_steps WHERE status='running'`))[0].n).toBe(0);
    expect((await q(`SELECT status FROM backups WHERE id=$1`, [backup.id]))[0].status).toBe('failed');
    expect((await q(`SELECT status FROM environments WHERE id=$1`, [envId]))[0].status).toBe('running');
    expect((await q(`SELECT count(*)::int AS n FROM audit_events WHERE action='operation.interrupted'`))[0].n).toBe(2);

    expect(await workOnce(ctx)).toBe(2); // the queued restarts run again
    expect(await recoverInterrupted(ctx)).toBe(0); // nothing left to recover
  });

  it('that were rewriting a site put its safety backup back first, and keep trying until the agent answers', async () => {
    await call('POST', `/api/environments/${envId}/backups`, {}, admin);
    await workOnce(ctx);
    const b = (await q(`SELECT id FROM backups WHERE environment_id=$1 AND kind='manual' AND status='succeeded' ORDER BY id DESC LIMIT 1`, [envId]))[0];
    // The panel stops while the agent puts the files back: the call never comes back.
    const { restore } = ctx.agent;
    ctx.agent.restore = () => new Promise(() => {});
    const op = await enqueue(ctx.db, envId, 'restore', { backupId: b.id }, null);
    void workOnce(ctx);
    let safety = 0;
    for (let i = 0; i < 200 && !safety; i++) {
      await new Promise((r) => setTimeout(r, 10));
      safety = (await q(`SELECT payload FROM operations WHERE id=$1`, [op.id]))[0].payload.safetyBackupId ?? 0;
    }
    expect(safety).toBeGreaterThan(0);
    await enqueue(ctx.db, envId, 'restart', {}, null);

    expect(await recoverInterrupted(ctx)).toBe(1);
    const restored: string[] = [];
    ctx.agent.restore = async () => { throw new Error('agent unreachable'); };
    await workOnce(ctx); // ahead of the restart queued before it
    expect((await q(`SELECT status FROM operations WHERE kind='restart' AND status='queued'`)).length).toBe(1);
    ctx.agent.restore = async (_s: string, ref: string) => { restored.push(ref); };
    expect(await workOnce(ctx)).toBe(0); // the next try waits a little, and so does the rest of the queue
    // A second stop, during the return itself: it is taken up again.
    await q(`UPDATE operations SET not_before=NULL, status='running' WHERE kind='safety-restore' AND status='queued'`);
    expect(await recoverInterrupted(ctx)).toBe(1);
    await workOnce(ctx);
    ctx.agent.restore = restore;
    expect(restored).toEqual([(await q(`SELECT snapshot_ref FROM backups WHERE id=$1`, [safety]))[0].snapshot_ref]);
    expect((await q(`SELECT count(*)::int AS n FROM restores WHERE backup_id=$1`, [b.id]))[0].n).toBe(0);
    await workOnce(ctx);
    expect((await q(`SELECT count(*)::int AS n FROM operations WHERE status IN ('queued','running')`))[0].n).toBe(0);
  });

  it('a restore that fails puts the previous state back', async () => {
    const b = (await q(`SELECT id FROM backups WHERE environment_id=$1 AND kind='manual' AND status='succeeded' ORDER BY id DESC LIMIT 1`, [envId]))[0];
    const { restore } = ctx.agent;
    const refs: string[] = [];
    ctx.agent.restore = async (_s: string, ref: string) => { refs.push(ref); if (refs.length === 1) throw new Error('disk full'); };
    const op = await enqueue(ctx.db, envId, 'restore', { backupId: b.id }, null);
    await workOnce(ctx);
    ctx.agent.restore = restore;
    const pre = (await q(`SELECT snapshot_ref FROM backups WHERE environment_id=$1 AND kind='pre-change' ORDER BY id DESC LIMIT 1`, [envId]))[0];
    expect(refs[1]).toBe(pre.snapshot_ref);
    const done = (await q(`SELECT status, error, payload FROM operations WHERE id=$1`, [op.id]))[0];
    expect(done).toMatchObject({ status: 'failed', payload: { backupId: b.id } });
    expect(done.error).toMatch(/disk full/);
    expect(done.payload.safetyBackupId).toBeUndefined();
  });

  it('nothing starts while an update holds the queue', async () => {
    await enqueue(ctx.db, envId, 'restart', {}, null);
    await q(`INSERT INTO navirack_meta (key, value) VALUES ('operations-paused','update')`);
    expect(await workOnce(ctx)).toBe(0);
    await q(`UPDATE navirack_meta SET updated_at = now() - interval '61 minutes' WHERE key='operations-paused'`); // an update that stopped halfway
    expect(await workOnce(ctx)).toBe(1);
    await q(`DELETE FROM navirack_meta WHERE key='operations-paused'`);
  });
});

describe('a deployment the panel loses sight of', () => {
  it('goes on after a moment without an answer from the agent', async () => {
    const { getDeployment } = ctx.orch;
    ctx.pollMs = 5;
    let lost = 0;
    ctx.orch.getDeployment = async (ref: string) => { if (lost++ < 3) throw new Error('agent unreachable'); return getDeployment.call(ctx.orch, ref); };
    const dep = await createDeployment(ctx, envId, { trigger: 'manual', authorId: null });
    await workOnce(ctx);
    expect((await q(`SELECT status FROM deployments WHERE id=$1`, [dep.id]))[0].status).toBe('succeeded');
    // Gone for good: the deployment fails, and the engine is told to stop so that it changes nothing later.
    const cancelled: string[] = [];
    const { cancelDeployment } = ctx.orch;
    ctx.orch.getDeployment = async () => { throw new Error('agent unreachable'); };
    ctx.orch.cancelDeployment = async (ref: string) => { cancelled.push(ref); };
    const dep2 = await createDeployment(ctx, envId, { trigger: 'manual', authorId: null });
    await workOnce(ctx);
    Object.assign(ctx.orch, { getDeployment, cancelDeployment }); ctx.pollMs = 0;
    const row = (await q(`SELECT status, orchestrator_ref FROM deployments WHERE id=$1`, [dep2.id]))[0];
    expect(row.status).toBe('failed');
    expect(cancelled).toEqual([row.orchestrator_ref]);
  });
});

describe('creating and deleting a site that never went online', () => {
  it('a refused domain leaves the name free', async () => {
    const site = { client_id: clientId, runtime_pack: 'static', mode: 'files' };
    expect((await call('POST', '/api/sites', { ...site, name: 'Un', domain: 'pris.example.ci' }, admin)).body.site).toBeTruthy();
    expect((await call('POST', '/api/sites', { ...site, name: 'Deux', domain: 'pris.example.ci' }, admin)).body.error).toBeTruthy();
    expect((await call('POST', '/api/sites', { ...site, name: 'Deux', domain: 'libre.example.ci' }, admin)).body.site).toBeTruthy();
  });

  it('can be deleted after a failed first deployment, and its queued operations never run', async () => {
    const { backup } = ctx.agent;
    const site = (await q(`SELECT s.id, s.name, e.id AS env FROM sites s JOIN environments e ON e.site_id=s.id WHERE s.name='Deux'`))[0];
    ctx.agent.backup = async () => {
      expect(await workOnce(ctx)).toBe(1); // only the other site's: this one is held by its deletion
      throw new Error('volume of kone-deux-production not found: no such volume');
    };
    const r = await call('DELETE', `/api/sites/${site.id}`, { confirm: 'Deux' }, admin);
    expect(r.body).toMatchObject({ ok: true, finalSnapshots: [] });
    expect(await q(`SELECT 1 FROM environments WHERE id=$1`, [site.env])).toEqual([]);
    // A site that has been online is never deleted without its final backup, and stays usable.
    const online = (await q(`SELECT s.id, s.name FROM sites s JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [envId]))[0];
    ctx.agent.backup = async () => { throw new Error('volume of kone-vitrine-production not found: no such volume'); };
    expect((await call('DELETE', `/api/sites/${online.id}`, { confirm: online.name }, admin)).body.error).toBeTruthy();
    ctx.agent.backup = backup;
    await enqueue(ctx.db, envId, 'restart', {}, null);
    expect(await workOnce(ctx)).toBe(1);
  });
});
