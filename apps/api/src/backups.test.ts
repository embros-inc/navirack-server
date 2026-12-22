import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

import { applyRetention, scheduleBackups, spread, finalizePlatformBackups } from './services/backups.js';
import { enqueue, workOnce } from './services/operations.js';
import { repositoryOf } from './lib/backup-targets.js';

const agent = new FakeAgent();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? (r.headers['content-type']?.includes('json') ? JSON.parse(r.body) : r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); await finalizePlatformBackups(ctx); };
let envId: number, env2: number;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  await owner.login('awa@kone.ci', c.body.initialPassword);
  envId = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  env2 = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('destinations de sauvegarde', () => {
  it('restic repository address for S3, R2 and local disk', () => {
    expect(repositoryOf({ provider: 'r2', endpoint: 'abc123.r2.cloudflarestorage.com', bucket: 'sauvegardes', prefix: 'navirack' })).toBe('s3:https://abc123.r2.cloudflarestorage.com/sauvegardes/navirack');
    expect(repositoryOf({ provider: 'minio', endpoint: 'http://minio.local:9000', bucket: 'b1', prefix: 'prod' })).toBe('s3:http://minio.local:9000/b1/prod');
    expect(repositoryOf({ provider: 'local', prefix: 'navirack' })).toBe('/var/lib/navirack/backups/restic/navirack');
  });
  it('creation (encrypted secrets, never returned), connection test, recovery kit, default target', async () => {
    const r = await admin.call('POST', '/api/backup-targets', { provider: 'r2', name: 'R2 principal', endpoint: 'abc123.r2.cloudflarestorage.com', bucket: 'sauvegardes', access_key: 'AKIA-R2-KEY', secret_key: 'tres-secret-123' });
    expect(r.status).toBe(200);
    expect(r.body.check.ok).toBe(true);
    expect(r.body.is_default).toBe(true);
    expect(r.body.recovery_kit).toContain('RESTIC_REPOSITORY=s3:https://abc123.r2.cloudflarestorage.com/sauvegardes/navirack');
    expect(agent.targetsChecked[0]).toMatchObject({ accessKey: 'AKIA-R2-KEY', secretKey: 'tres-secret-123' });
    const list = await admin.call('GET', '/api/backup-targets');
    expect(JSON.stringify(list.body)).not.toContain('tres-secret-123');
    expect(JSON.stringify(list.body)).not.toContain('AKIA-R2-KEY');
    const raw = JSON.stringify((await ctx.db.query('SELECT * FROM backup_targets')).rows);
    expect(raw).not.toContain('tres-secret-123');
    const kit = await admin.call('GET', `/api/backup-targets/${r.body.id}/recovery-kit`);
    expect(kit.body).toContain('RESTIC_PASSWORD=');
    expect((await owner.call('GET', '/api/backup-targets')).status).toBe(403);
    agent.failTarget = true;
    expect((await admin.call('POST', `/api/backup-targets/${r.body.id}/check`)).body.ok).toBe(false);
    agent.failTarget = false;
    expect((await admin.call('POST', '/api/backup-targets', { provider: 'aws', name: 'Mauvais', endpoint: 's3.amazonaws.com/chemin', bucket: 'b', access_key: 'x', secret_key: 'y' })).status).toBe(422);
  });
  it('backups go to the default target', async () => {
    await owner.call('POST', `/api/environments/${envId}/backups`, {});
    await drain();
    const b = (await ctx.db.query(`SELECT target_id FROM backups WHERE environment_id=$1 AND kind='manual'`, [envId])).rows[0];
    expect(b.target_id).not.toBeNull();
  });
});

describe('schedule and retention', () => {
  it('up to the plan\'s daily maximum; one backup per hourly slot', async () => {
    expect(spread(4)).toEqual([2, 8, 14, 20]);
    expect((await owner.call('PUT', `/api/environments/${envId}/backup-settings`, { hours: spread(6), keep_last: 10 })).status).toBe(422);
    const ok = await owner.call('PUT', `/api/environments/${envId}/backup-settings`, { hours: [2, 8, 14, 20], keep_last: 2 });
    expect(ok.body).toMatchObject({ hours: [2, 8, 14, 20], keep_last: 2, max_per_day: 4 });
    expect((await owner.call('PUT', `/api/environments/${envId}/backup-settings`, { hours: [2], keep_last: 2, target_id: 1 })).status).toBe(403);
    await owner.call('PUT', `/api/environments/${envId}/backup-settings`, { hours: [2, 8, 14, 20], keep_last: 2 });
    for (const h of [2, 8, 14, 20]) {
      const at = new Date(Date.UTC(2026, 10, 29, h, 3));
      await scheduleBackups(ctx, at, enqueue);
      await scheduleBackups(ctx, new Date(at.getTime() + 20 * 60_000), enqueue);
    }
    await drain();
    const n = (await ctx.db.query(`SELECT count(*)::int AS n FROM backups WHERE environment_id=$1 AND kind='scheduled'`, [envId])).rows[0].n;
    expect(n).toBe(4);
    await applyRetention(ctx, new Date());
    const kept = (await ctx.db.query(`SELECT status, snapshot_ref FROM backups WHERE environment_id=$1 AND kind='scheduled' ORDER BY id`, [envId])).rows;
    expect(kept.map((k: any) => k.status)).toEqual(['expired', 'expired', 'succeeded', 'succeeded']);
    expect(kept[0].snapshot_ref).toBeNull();
    expect(agent.forgotten.length).toBeGreaterThanOrEqual(2);
  });
});

describe('restauration : garder ou revenir', () => {
  it('restore, then go back to the previous state; then restore and keep', async () => {
    const backups = (await owner.call('GET', `/api/environments/${envId}/backups`)).body;
    const target = backups.find((b: any) => b.status === 'succeeded' && b.kind === 'scheduled');
    await owner.call('POST', `/api/backups/${target.id}/restore`);
    await drain();
    const open = (await owner.call('GET', `/api/environments/${envId}/restores/open`)).body;
    expect(open).toMatchObject({ status: 'to_decide', backup_id: target.id });
    const safety = (await ctx.db.query(`SELECT * FROM backups WHERE id=$1`, [open.safety_backup_id])).rows[0];
    expect(safety.status).toBe('succeeded');
    const restoresBefore = agent.restores?.length ?? 0;
    expect((await owner.call('POST', `/api/restores/${open.id}/revert`)).status).toBe(200);
    await drain();
    const r = (await ctx.db.query(`SELECT status FROM restores WHERE id=$1`, [open.id])).rows[0];
    expect(r.status).toBe('reverted');
    void restoresBefore;
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM backups WHERE environment_id=$1 AND note LIKE 'État restauré abandonné%'`, [envId])).rows[0].n).toBe(1);
    expect((await owner.call('GET', `/api/environments/${envId}/restores/open`)).body).toBeNull();
    expect((await owner.call('POST', `/api/restores/${open.id}/keep`)).status).toBe(409);

    await owner.call('POST', `/api/backups/${target.id}/restore`);
    await drain();
    const again = (await owner.call('GET', `/api/environments/${envId}/restores/open`)).body;
    expect((await owner.call('POST', `/api/restores/${again.id}/keep`)).status).toBe(200);
    expect((await owner.call('GET', `/api/environments/${envId}/restores/open`)).body).toBeNull();
  });
  it('without a decision, the restore is kept after the delay', async () => {
    const b = (await ctx.db.query(`SELECT id FROM backups WHERE environment_id=$1 AND status='succeeded' ORDER BY id DESC LIMIT 1`, [envId])).rows[0];
    await owner.call('POST', `/api/backups/${b.id}/restore`);
    await drain();
    await applyRetention(ctx, new Date(Date.now() + 8 * 86400_000));
    expect((await ctx.db.query(`SELECT status FROM restores ORDER BY id DESC LIMIT 1`)).rows[0].status).toBe('kept');
  });
});

describe('sauvegarde globale', () => {
  it('panel database + all sites, then restore everything and grouped rollback', async () => {
    const p = await admin.call('POST', '/api/platform-backups', { note: 'Avant migration' });
    expect(p.status).toBe(200);
    expect((await admin.call('POST', '/api/platform-backups', {})).status).toBe(409);
    await drain();
    const list = (await admin.call('GET', '/api/platform-backups')).body;
    expect(list[0]).toMatchObject({ status: 'succeeded', sites_total: 2, sites_ok: 2 });
    expect(list[0].panel_ref).toMatch(/^snap-panel-/);
    expect((await owner.call('POST', '/api/platform-backups', {})).status).toBe(403);
    expect((await admin.call('POST', `/api/platform-backups/${p.body.id}/restore`, { confirm: 'oui' })).status).toBe(422);
    const r = await admin.call('POST', `/api/platform-backups/${p.body.id}/restore`, { confirm: 'RESTAURER' });
    expect(r.body.sites).toBe(2);
    await drain();
    const pr = (await admin.call('GET', '/api/platform-restores')).body[0];
    expect(pr).toMatchObject({ total: 2, to_decide: 2 });
    expect((await admin.call('POST', `/api/platform-restores/${pr.id}/revert`)).body.sites).toBe(2);
    await drain();
    const after = (await admin.call('GET', '/api/platform-restores')).body[0];
    expect(after).toMatchObject({ to_decide: 0, reverted: 2 });
    void env2;
  });
});

describe('navirack commands (in the container)', () => {
  it('backup --all queues a global backup; restore-platform-sites restores the latest', async () => {
    const { platformBackup, restorePlatformSites } = await import('./cli.js');
    const id = await platformBackup(ctx.db);
    await expect(platformBackup(ctx.db)).rejects.toThrow('déjà en cours');
    await drain();
    expect((await ctx.db.query(`SELECT status FROM platform_backups WHERE id=$1`, [id])).rows[0].status).toBe('succeeded');
    const r = await restorePlatformSites(ctx.db);
    expect(r).toMatchObject({ platformBackupId: id, sites: 2 });
    await drain();
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM restores WHERE platform_restore_id=$1 AND status='to_decide'`, [r.platformRestoreId])).rows[0].n).toBe(2);
  });
});

describe('a backup is read back from where it was written', () => {
  it('on this server for a backup made before external storage was added, on that storage for a safety backup', async () => {
    const seen: { ref: string; target: number | null }[] = [];
    const original = agent.restore.bind(agent);
    agent.restore = async (slug: string, ref: string, _db?: string | null, target?: any) => { seen.push({ ref, target: target?.id ?? null }); return original(slug, ref); };
    try {
      const def = (await ctx.db.query(`SELECT id FROM backup_targets WHERE is_default`)).rows[0].id;
      const old = (await agent.backup((await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug)).snapshotRef;
      const b = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, target_id, retain_until) VALUES ($1,'manual','succeeded',$2,NULL, now() + interval '9 days') RETURNING id`, [envId, old])).rows[0];
      expect((await owner.call('POST', `/api/backups/${b.id}/restore`, { confirm: 'production' })).status).toBe(200);
      await drain();
      expect(seen).toEqual([{ ref: old, target: null }]);

      agent.failNextImport = true;
      const r = await owner.call('POST', `/api/environments/${envId}/database/import`, { dataBase64: Buffer.from('-- x\nCREATE TABL broken;').toString('base64'), filename: 'broken.sql', confirm: 'production' });
      expect(r.status).toBe(422);
      expect(seen[1].target).toBe(def);
    } finally { agent.restore = original as any; }
  });
});
