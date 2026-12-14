import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { createDeployment, enqueue, recoverInterrupted, workOnce } from './services/operations.js';

// A panel restart (update, crash) in the middle of an operation must not leave its environment blocked.
let app: any, ctx: any, envId: number, env2: number;
const q = async (sql: string, args: unknown[] = []) => (await ctx.db.query(sql, args)).rows;

async function call(method: string, url: string, payload?: unknown, cookie = '') {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  return { body: r.body ? JSON.parse(r.body) : null, cookie: [r.headers['set-cookie']].flat().filter(Boolean).map((c: any) => c.split(';')[0]).join('; ') };
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const admin = (await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' })).cookie;
  const plan = (await call('GET', '/api/plans', undefined, admin)).body[0];
  const c = await call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } }, admin);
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
});
