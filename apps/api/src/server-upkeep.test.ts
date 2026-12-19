import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { hashPassword } from './services/auth.js';
import { encryptSecret } from './lib/core.js';
import { purgePanelBackups, schedulePanelBackup } from './services/panel-backup.js';
import { finalizePlatformBackups } from './services/backups.js';
import { restorePlatformSites } from './cli.js';

// Plan 2.0, lane 2B, lot 3: nightly panel backup, restore of the sites after a lost server, system services and
// validation of the server.
const agent = new FakeAgent();
let app: any, ctx: any, clientId = 0, serverId = 0;
const jar = () => {
  let cookie = '';
  return async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
};
const call = jar();
const tech = jar();
const drain = async () => { for (let i = 0; i < 80 && (await workOnce(ctx)) > 0; i++); };
const at = (h: number, dayOffset = 0) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + dayOffset); d.setUTCHours(h, 5, 0, 0); return d; };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  await ctx.db.query(`UPDATE plans SET max_sites=50 WHERE id=$1`, [plan.id]);
  clientId = (await call('POST', '/api/clients', { name: 'Lagune', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@lagune.ci' } })).body.client.id;
  await ctx.db.query(`INSERT INTO users (email, name, role, password_hash) VALUES ('tech@navirack.test','Tech','technician',$1)`, [await hashPassword('tech-password-123')]);
  expect((await tech('POST', '/api/auth/login', { email: 'tech@navirack.test', password: 'tech-password-123' })).status).toBe(200);
  serverId = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

async function newSite(name: string) {
  const r = await call('POST', '/api/sites', { client_id: clientId, name, runtime_pack: 'php', mode: 'files' });
  expect(r.status).toBe(200);
  await drain();
  return r.body.environment as { id: number };
}
const s3Target = async () => (await ctx.db.query(
  `INSERT INTO backup_targets (name, provider, endpoint, bucket, region, access_key, secret_enc, repo_password_enc) VALUES ('Hors site','r2','https://r2.example','sauvegardes','auto','AK',$1,$2) RETURNING id`,
  [encryptSecret(ctx.cfg.appKey, 'secret'), encryptSecret(ctx.cfg.appKey, 'repo-password')])).rows[0].id as number;

describe('nightly panel backup', () => {
  it('runs once at its hour, holds the panel only, and is configured by the owner', async () => {
    expect((await call('GET', '/api/platform-backups/schedule')).body.schedule).toEqual({ enabled: true, hour: 2, targetId: null, keepDays: 30 });
    expect(await schedulePanelBackup(ctx, at(5))).toBeNull();
    const id = await schedulePanelBackup(ctx, at(2));
    expect(id).toBeTruthy();
    expect(await schedulePanelBackup(ctx, at(2))).toBeNull();
    await drain();
    const p = (await ctx.db.query(`SELECT status, scope, scheduled, panel_ref FROM platform_backups WHERE id=$1`, [id])).rows[0];
    expect(p).toMatchObject({ status: 'succeeded', scope: 'panel', scheduled: true });
    expect(p.panel_ref).toBeTruthy();
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM backups WHERE platform_backup_id=$1`, [id])).rows[0].n).toBe(0);
    // Not again the same night, but the next one.
    await ctx.db.query(`UPDATE platform_backups SET created_at=$2 WHERE id=$1`, [id, at(2).toISOString()]);
    const id2 = await schedulePanelBackup(ctx, at(2, 1));
    expect(id2).toBeTruthy();
    await drain();
    await ctx.db.query(`UPDATE platform_backups SET created_at=$2 WHERE id=$1`, [id2, at(2, 1).toISOString()]);

    expect((await tech('PUT', '/api/platform-backups/schedule', { enabled: false })).status).toBe(403);
    expect((await call('PUT', '/api/platform-backups/schedule', { hour: 25 })).status).toBe(422);
    expect((await call('PUT', '/api/platform-backups/schedule', { targetId: 9999 })).status).toBe(404);
    const target = await s3Target();
    expect((await call('PUT', '/api/platform-backups/schedule', { hour: 4, targetId: target })).status).toBe(200);
    const id3 = await schedulePanelBackup(ctx, at(4, 2));
    await drain();
    expect((await ctx.db.query(`SELECT target_id FROM platform_backups WHERE id=$1`, [id3])).rows[0].target_id).toBe(target);
    const last = (await call('GET', '/api/platform-backups/schedule')).body.last;
    expect(last).toMatchObject({ id: id3, status: 'succeeded', provider: 'r2' });
    await call('PUT', '/api/platform-backups/schedule', { enabled: false });
    expect(await schedulePanelBackup(ctx, at(2, 3))).toBeNull();
  });

  it('forgets old nightly rows but always keeps the latest successful one', async () => {
    await call('PUT', '/api/platform-backups/schedule', { keepDays: 7 });
    await ctx.db.query(`UPDATE platform_backups SET created_at = now() - interval '40 days' WHERE scheduled`);
    await purgePanelBackups(ctx.db, new Date());
    const left = (await ctx.db.query(`SELECT id FROM platform_backups WHERE scheduled`)).rows;
    expect(left.length).toBe(1);
  });

  it('the security advisor wants a recent panel backup kept off the server', async () => {
    const check = async () => (await call('GET', '/api/security/advisor')).body.checks.find((c: any) => c.id === 'panel-backup').status;
    await ctx.db.query(`UPDATE platform_backups SET created_at = now()`);
    expect(await check()).toBe('ok');
    await ctx.db.query(`UPDATE platform_backups SET target_id = NULL`);
    expect(await check()).toBe('warn');
    await ctx.db.query(`UPDATE platform_backups SET created_at = now() - interval '3 days'`);
    expect(await check()).toBe('fail');
  });
});

describe('restoring the sites after a lost server', () => {
  it('takes each site from its newest off-server backup, else from the latest complete platform backup; never a panel-only set', async () => {
    const a = await newSite('Alpha');
    const b = await newSite('Beta');
    const r0 = await call('POST', '/api/platform-backups', {});
    expect(r0.status).toBe(200);
    await drain();
    await finalizePlatformBackups(ctx);
    const full = r0.body.id;
    expect((await ctx.db.query(`SELECT status FROM platform_backups WHERE id=$1`, [full])).rows[0].status).toBe('succeeded');
    // Later, a nightly panel-only backup and a newer off-server backup of Alpha.
    const pOnly = await call('POST', '/api/platform-backups', { scope: 'panel' });
    await drain();
    const target = (await ctx.db.query(`SELECT id FROM backup_targets WHERE provider='r2'`)).rows[0].id;
    const newer = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, target_id, finished_at) VALUES ($1,'scheduled','succeeded','abc',$2, now()) RETURNING id`, [a.id, target])).rows[0].id;
    // A newer backup kept on the lost server's disk is not used.
    await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, finished_at) VALUES ($1,'scheduled','succeeded','local', now())`, [b.id]);
    const r = await restorePlatformSites(ctx.db);
    expect(r.platformBackupId).toBe(full);
    expect(r.platformBackupId).not.toBe(pOnly.body.id);
    const ops = (await ctx.db.query(`SELECT environment_id, payload FROM operations WHERE kind='restore' AND (payload->>'platformRestoreId')::int=$1`, [r.platformRestoreId])).rows;
    const byEnv = Object.fromEntries(ops.map((o: any) => [o.environment_id, o.payload.backupId]));
    expect(byEnv[a.id]).toBe(newer);
    const fromFull = (await ctx.db.query(`SELECT id FROM backups WHERE environment_id=$1 AND platform_backup_id=$2`, [b.id, full])).rows[0].id;
    expect(byEnv[b.id]).toBe(fromFull);
    // A panel-only backup has no site to restore.
    expect((await call('POST', `/api/platform-backups/${pOnly.body.id}/restore`, { confirm: 'RESTAURER' })).status).toBe(409);
    await ctx.db.query(`DELETE FROM operations WHERE kind='restore' AND status='queued'`);
  });
});

describe('system services and validation of the server', () => {
  it('lists the services; the owner acts on them; Docker, SSH and the agent are never stopped', async () => {
    const list = await tech('GET', `/api/servers/${serverId}/services`);
    expect(list.status).toBe(200);
    expect(list.body.services.map((s: any) => s.unit)).toContain('fail2ban.service');
    expect((await tech('POST', `/api/servers/${serverId}/services/fail2ban.service/stop`)).status).toBe(403);
    const stop = await call('POST', `/api/servers/${serverId}/services/fail2ban.service/stop`);
    expect(stop.status).toBe(200);
    expect(stop.body.service).toMatchObject({ unit: 'fail2ban.service', active: 'inactive' });
    expect((await call('POST', `/api/servers/${serverId}/services/fail2ban.service/start`)).body.service.active).toBe('active');
    const refused = await call('POST', `/api/servers/${serverId}/services/docker.service/stop`);
    expect(refused.status).toBe(422);
    expect((await call('POST', `/api/servers/${serverId}/services/docker.service/restart`)).status).toBe(200);
    expect((await call('POST', `/api/servers/${serverId}/services/docker.service/mask`)).status).toBe(422);
    expect((await call('POST', `/api/servers/${serverId}/services/..%2Fetc.service/start`)).status).toBe(422);
    const audited = (await ctx.db.query(`SELECT action, details FROM audit_events WHERE action LIKE 'server.service_%' ORDER BY id`)).rows;
    expect(audited.map((r: any) => r.action)).toEqual(['server.service_stop', 'server.service_start', 'server.service_restart']);
  });

  it('validates the server on the server itself', async () => {
    const r = await tech('GET', `/api/servers/${serverId}/validation`);
    expect(r.status).toBe(200);
    expect(r.body.checks).toEqual([{ id: 'docker', status: 'ok', detail: '27.3.1' }, { id: 'swap', status: 'warn', detail: 'no swap' }]);
    expect((await app.inject({ method: 'GET', url: `/api/servers/${serverId}/validation` })).statusCode).toBe(401);
  });
});
