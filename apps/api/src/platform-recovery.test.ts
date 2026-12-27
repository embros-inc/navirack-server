import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { encryptSecret } from './lib/core.js';
import { LogMailer } from './services/mail.js';
import { recoverInterrupted, workOnce } from './services/operations.js';
import { applyRetention, finalizePlatformBackups, reportStaleBackups } from './services/backups.js';
import { purgePanelBackups, schedulePanelBackup } from './services/panel-backup.js';
import { restorePlatformSites } from './cli.js';

// What customer data relies on: the panel saved by itself, the last good backup of a site never lost, a lost server
// rebuilt from the newest backups, and somebody told when backups stop.
const agent = new FakeAgent(), orch = new FakeOrchestrator();
let app: any, ctx: any, clientId = 0;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 80 && (await workOnce(ctx)) > 0; i++); };
const q = async (sql: string, args: unknown[] = []) => (await ctx.db.query(sql, args)).rows as any[];
const at = (day: number, h: number) => new Date(Date.UTC(2031, 0, day, h, 5));

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  await q(`UPDATE plans SET max_sites=50 WHERE id=$1`, [plan.id]);
  clientId = (await call('POST', '/api/clients', { name: 'Lagune', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@lagune.ci' } })).body.client.id;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

async function newSite(name: string) {
  const r = await call('POST', '/api/sites', { client_id: clientId, name, runtime_pack: 'php', mode: 'files' });
  expect(r.status).toBe(200);
  await drain();
  return (await q(`SELECT * FROM environments WHERE id=$1`, [r.body.environment.id]))[0];
}
const s3Target = async () => (await q(
  `INSERT INTO backup_targets (name, provider, endpoint, bucket, region, access_key, secret_enc, repo_password_enc) VALUES ('Hors site','r2','https://r2.example','sauvegardes','auto','AK',$1,$2) RETURNING id`,
  [encryptSecret(ctx.cfg.appKey, 'secret'), encryptSecret(ctx.cfg.appKey, 'repo-password')]))[0].id as number;
const backup = async (env: number, over: Record<string, unknown> = {}) => {
  const b: any = { kind: 'scheduled', status: 'succeeded', snapshot_ref: `ref-${Math.random().toString(36).slice(2)}`, retain_until: '2030-01-01', finished_at: new Date().toISOString(), ...over };
  const k = Object.keys(b);
  return (await q(`INSERT INTO backups (environment_id, ${k.join(', ')}) VALUES ($1, ${k.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [env, ...k.map((x) => b[x])]))[0].id as number;
};
const status = async (id: number) => (await q(`SELECT status FROM backups WHERE id=$1`, [id]))[0].status;

describe('panel backup', () => {
  it('runs by itself at its hour, once a night, and again after the sites were saved', async () => {
    expect((await call('GET', '/api/platform-backups/schedule')).body.schedule).toEqual({ enabled: true, hour: 5, targetId: null, keepDays: 30 });
    expect(await schedulePanelBackup(ctx, at(1, 4))).toBeNull();
    const id = await schedulePanelBackup(ctx, at(1, 5));
    expect(id).toBeTruthy();
    expect(await schedulePanelBackup(ctx, at(1, 5))).toBeNull(); // still waiting
    await drain();
    expect((await q(`SELECT status, scope, scheduled FROM platform_backups WHERE id=$1`, [id]))[0]).toEqual({ status: 'succeeded', scope: 'panel', scheduled: true });
    expect(await schedulePanelBackup(ctx, at(1, 7))).toBeNull(); // nothing new since
    const env = await newSite('Horaire');
    await backup(env.id, { finished_at: at(1, 8).toISOString() });
    const running = await backup(env.id, { status: 'running' });
    expect(await schedulePanelBackup(ctx, at(1, 9))).toBeNull(); // the round of backups is not over
    await q(`DELETE FROM backups WHERE id=$1`, [running]);
    expect(await schedulePanelBackup(ctx, at(1, 9))).toBeTruthy();
    await drain();
    expect(await schedulePanelBackup(ctx, at(2, 5))).toBeTruthy();
    await drain();
    expect(await schedulePanelBackup(ctx, at(3, 11))).toBeTruthy(); // stopped at 05:00: made up for
    await drain();
  });

  it('refuses bad settings, and a failure reaches the team', async () => {
    expect((await call('PUT', '/api/platform-backups/schedule', { hour: 25 })).status).toBe(422);
    expect((await call('PUT', '/api/platform-backups/schedule', { targetId: 9999 })).status).toBe(404);
    const original = agent.backupPanel;
    agent.backupPanel = async () => { throw new Error('bucket unreachable'); };
    const id = (await call('POST', '/api/platform-backups', { scope: 'panel' })).body.id;
    await drain();
    agent.backupPanel = original;
    expect((await q(`SELECT status, error FROM platform_backups WHERE id=$1`, [id]))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('bucket unreachable') });
    expect(await q(`SELECT 1 FROM mail_outbox WHERE to_address='admin@navirack.test' AND template='backup.failed'`)).toHaveLength(1);
  });

  it('forgets the old ones on the destination too, one a day kept after two days, the latest always', async () => {
    await q(`DELETE FROM platform_backups`);
    const add = async (when: Date, ref: string) => (await q(`INSERT INTO platform_backups (status, scope, scheduled, panel_ref, created_at) VALUES ('succeeded','panel',true,$1,$2) RETURNING id`, [ref, when.toISOString()]))[0].id;
    await add(at(1, 5), 'a1+a2');          // past the retention
    await add(at(10, 3), 'b1+b2');         // same day, older
    const kept = await add(at(10, 5), 'c1+c2');
    const recent = [await add(at(13, 3), 'd1+d2'), await add(at(13, 5), 'e1+e2')];
    await call('PUT', '/api/platform-backups/schedule', { keepDays: 7 });
    agent.forgotten = [];
    const forget = agent.forget;
    agent.forget = async () => { throw new Error('unreachable'); };
    await purgePanelBackups(ctx, at(13, 12));
    expect(await q(`SELECT id FROM platform_backups`)).toHaveLength(5); // the rows wait for their snapshots
    agent.forget = forget;
    await purgePanelBackups(ctx, at(13, 12));
    expect(agent.forgotten.sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
    expect((await q(`SELECT id FROM platform_backups ORDER BY id`)).map((r) => r.id)).toEqual([kept, ...recent]);
    await purgePanelBackups(ctx, at(60, 12));
    expect((await q(`SELECT id FROM platform_backups`)).map((r) => r.id)).toEqual([recent[1]]);
  });
});

describe('platform backup', () => {
  it('saves the panel last, so that its copy knows the backups of the sites', async () => {
    const id = (await call('POST', '/api/platform-backups', {})).body.id;
    let known = -1;
    const original = agent.backupPanel;
    agent.backupPanel = async function (this: FakeAgent) { known = (await q(`SELECT count(*)::int AS n FROM backups WHERE platform_backup_id=$1 AND status='succeeded'`, [id]))[0].n; return original.call(this); };
    await drain();
    agent.backupPanel = original;
    const set = (await call('GET', '/api/platform-backups')).body.find((p: any) => p.id === id);
    expect(set).toMatchObject({ status: 'succeeded', panel_ref: expect.any(String) });
    expect(known).toBe(set.sites_total);
    expect(known).toBeGreaterThan(0);
  });

  it('cut short by a restart, it goes on with the panel; a panel backup alone is closed as failed', async () => {
    const id = (await call('POST', '/api/platform-backups', {})).body.id;
    await workOnce(ctx); // queues the sites
    await q(`UPDATE operations SET status='running' WHERE kind='backup' AND status='queued'`);
    await q(`UPDATE backups SET status='running' WHERE platform_backup_id=$1`, [id]);
    await finalizePlatformBackups(ctx);
    expect((await q(`SELECT status FROM platform_backups WHERE id=$1`, [id]))[0].status).toBe('running');
    await recoverInterrupted(ctx);
    await finalizePlatformBackups(ctx);
    await drain();
    expect((await q(`SELECT status, panel_ref FROM platform_backups WHERE id=$1`, [id]))[0]).toMatchObject({ status: 'partial', panel_ref: expect.any(String) });
    expect((await q(`SELECT status, error FROM operations WHERE kind='platform-backup' ORDER BY id DESC LIMIT 1`))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('site') });

    const alone = (await call('POST', '/api/platform-backups', { scope: 'panel' })).body.id;
    await q(`UPDATE platform_backups SET status='running' WHERE id=$1`, [alone]);
    await q(`UPDATE operations SET status='failed' WHERE status='queued'`);
    await finalizePlatformBackups(ctx);
    expect((await q(`SELECT status FROM platform_backups WHERE id=$1`, [alone]))[0].status).toBe('failed');
  });
});

describe('retention', () => {
  const now = new Date('2031-06-01T00:00:00Z');
  it('never takes the latest good backup of a site, whatever fails or stops afterwards', async () => {
    const env = await newSite('Fidèle');
    const old = await backup(env.id), good = await backup(env.id);
    await backup(env.id, { status: 'failed', snapshot_ref: null });
    await q(`UPDATE clients SET status='suspended' WHERE id=$1`, [clientId]);
    await applyRetention(ctx, now);
    await q(`UPDATE clients SET status='active' WHERE id=$1`, [clientId]);
    expect([await status(old), await status(good)]).toEqual(['expired', 'succeeded']);
  });
  it('keeps the latest one that passed for good when newer ones fail their restore test, and full ones over files-only ones', async () => {
    const env = await newSite('Prudent');
    const sound = await backup(env.id), damaged = await backup(env.id, { verify_status: 'failed' });
    const filesOnly = await backup(env.id, { kind: 'pre-change' });
    await applyRetention(ctx, now);
    expect([await status(sound), await status(damaged), await status(filesOnly)]).toEqual(['succeeded', 'succeeded', 'expired']);
    await q(`UPDATE environments SET backup_keep_last=1 WHERE id=$1`, [env.id]);
    await applyRetention(ctx, now);
    expect(await status(sound)).toBe('succeeded');
  });
});

describe('backups that stop', () => {
  it('one mail a day to the team, naming the sites', async () => {
    const env = await newSite('Oublié');
    await q(`UPDATE environments SET created_at = now() - interval '10 days' WHERE id=$1`, [env.id]);
    await backup(env.id, { finished_at: new Date(Date.now() - 3 * 86400_000).toISOString() });
    expect(await reportStaleBackups(ctx, new Date())).toContain(env.slug);
    const mail = (await q(`SELECT body FROM mail_outbox WHERE template='backup.stale'`));
    expect(mail).toHaveLength(1);
    expect(mail[0].body).toContain(env.slug);
    await backup(env.id);
    expect(await reportStaleBackups(ctx, new Date())).not.toContain(env.slug);
    await q(`UPDATE environments SET backup_off=true WHERE id=$1`, [env.id]);
    await q(`DELETE FROM backups WHERE environment_id=$1`, [env.id]);
    expect(await reportStaleBackups(ctx, new Date())).not.toContain(env.slug);
  });
});

describe('lost server', () => {
  it('rebuilds each site of this server from its newest off-server backup: databases, data, container', async () => {
    await q(`UPDATE environments SET orchestrator_ref=NULL`); // the sites of the tests above
    await q(`DELETE FROM backups`);
    const target = await s3Target();
    const [alpha, beta, remote, bare] = [await newSite('Alpha'), await newSite('Beta'), await newSite('Distant'), await newSite('Nu')];
    await q(`DELETE FROM backups`);
    const server = (await q(`INSERT INTO servers (name) VALUES ('Second') RETURNING id`))[0].id;
    await q(`UPDATE environments SET server_id=$2 WHERE id=$1`, [remote.id, server]);
    expect((await call('POST', `/api/environments/${alpha.id}/services`, { kind: 'postgresql' })).status).toBe(200);
    await q(`INSERT INTO databases (environment_id, name, username, password_enc) VALUES ($1,'navirack_alpha','navirack_alpha',$2) ON CONFLICT DO NOTHING`, [alpha.id, encryptSecret(ctx.cfg.appKey, 'site-password')]);
    await drain();
    for (const [env, ref] of [[alpha, 'old'], [alpha, 'new'], [beta, 'beta'], [remote, 'remote']] as const) { agent.snapshots.set(ref, env.slug); await backup(env.id, { snapshot_ref: ref, target_id: target }); }
    agent.snapshots.set('onlocal', alpha.slug);
    await backup(alpha.id, { snapshot_ref: 'onlocal' }); // newer, but on the lost server's disk
    await backup(alpha.id, { snapshot_ref: 'bad', target_id: target, verify_status: 'failed' });
    await q(`INSERT INTO operations (environment_id, kind, payload) VALUES ($1,'scan','{}')`, [alpha.id]); // waiting when the panel was saved
    await q(`UPDATE environments SET status='stopped' WHERE id=$1`, [beta.id]);

    // Online: version 1, after going back from version 2; the branch has a newer commit that failed.
    const deployed = async (number: number, v: Record<string, unknown>) => (await q(
      `INSERT INTO deployments (environment_id, number, trigger, status, git_ref, commit_sha, rollback_of) VALUES ($1,$2,'push',$3,'main',$4,$5) RETURNING id`,
      [alpha.id, number, v.status ?? 'succeeded', v.sha ?? null, v.of ?? null]))[0].id as number;
    const first = await deployed(101, { sha: 'aaa1' });
    await deployed(102, { sha: 'bbb2' });
    await deployed(103, { of: first });
    await deployed(104, { sha: 'ccc3', status: 'failed' });

    // The server is gone.
    agent.databases.clear(); orch.databases.clear();
    for (const e of [alpha, beta, bare]) { agent.lost.add(e.slug); orch.resources.delete(e.orchestrator_ref); }
    agent.restoredRefs = [];
    const pre = (await q(`SELECT count(*)::int AS n FROM backups WHERE kind='pre-change'`))[0].n;

    const own = (await q(`INSERT INTO platform_backups (status, scope) VALUES ('running','panel') RETURNING id`))[0].id; // as its own copy knows it

    const r = await restorePlatformSites(ctx.db);
    expect((await q(`SELECT status FROM platform_backups WHERE id=$1`, [own]))[0].status).toBe('succeeded');
    expect(r).toMatchObject({ sites: 2, withoutBackup: [bare.slug] });
    await drain();
    expect(await q(`SELECT kind, error FROM operations WHERE status='failed' AND kind='restore'`)).toEqual([]);
    expect(agent.restoredRefs.sort()).toEqual(['beta', 'new']);
    expect(agent.databases.size).toBeGreaterThan(0);
    expect([...orch.databases.values()].map((d) => d.kind)).toEqual(['postgresql']);
    expect(await orch.status(alpha.orchestrator_ref)).toBe('running');
    expect(await orch.status(beta.orchestrator_ref)).toBe('stopped'); // as it was
    expect((await q(`SELECT status FROM environments WHERE id = ANY($1) ORDER BY id`, [[alpha.id, beta.id]])).map((e) => e.status)).toEqual(['running', 'stopped']);
    expect((await q(`SELECT git_ref, commit_sha FROM deployments WHERE environment_id=$1 ORDER BY id DESC LIMIT 1`, [alpha.id]))[0]).toEqual({ git_ref: 'aaa1', commit_sha: 'aaa1' });
    // Nothing existed before: no safety backup, nothing to decide.
    expect((await q(`SELECT count(*)::int AS n FROM backups WHERE kind='pre-change'`))[0].n).toBe(pre);
    expect((await q(`SELECT status FROM restores WHERE platform_restore_id=$1`, [r.platformRestoreId])).map((x) => x.status)).toEqual(['kept', 'kept']);
    expect((await q(`SELECT status FROM operations WHERE kind='scan'`)).map((x) => x.status)).toEqual(['cancelled']);
  });

  it('a site that is still there is saved first, and can go back', async () => {
    const env = (await q(`SELECT e.* FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.name='Alpha'`))[0];
    const r = await restorePlatformSites(ctx.db);
    await drain();
    const x = (await q(`SELECT status, safety_backup_id FROM restores WHERE platform_restore_id=$1 AND environment_id=$2`, [r.platformRestoreId, env.id]))[0];
    expect(x).toMatchObject({ status: 'to_decide', safety_backup_id: expect.any(Number) });
  });
});
