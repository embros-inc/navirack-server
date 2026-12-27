import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { applyRetention, getLocalRotation } from './services/backups.js';
import { applyMailRetention, getMailBackupPolicy } from './services/mail-backup.js';
import { getPanelBackupSchedule, purgePanelBackups } from './services/panel-backup.js';
import { workOnce } from './services/operations.js';

const PW = 'admin-password-123', OWNER = 'admin@navirack.test';
let app: any, ctx: any, clientId = 0, envId = 0, env2 = 0, token = '';
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: object = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body && r.headers['content-type']?.includes('json') ? JSON.parse(r.body) : r.body };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), tech = actor(), client = actor();
const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows as any[];
const DAY = 86400_000;
/** One scheduled copy a day, the newest an hour old. Ids from the oldest to the newest. */
const copies = async (env: number, days: number, extra = 'NULL::int') => {
  const ids: number[] = [];
  for (let d = days - 1; d >= 0; d--) ids.push((await q(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, created_at, finished_at, retain_until, target_id)
    VALUES ($1,'scheduled','succeeded',$2,$3::timestamptz,$3::timestamptz,$3::timestamptz + interval '90 days',${extra}) RETURNING id`, [env, `s${env}-${d}`, new Date(Date.now() - d * DAY - 3600_000).toISOString()]))[0].id);
  return ids;
};
const left = async (env: number) => (await q(`SELECT id FROM backups WHERE environment_id=$1 AND status='succeeded' ORDER BY id`, [env])).map((r) => r.id);
const site = (env: number, keep_last: number | null, who = admin) => who.call('PUT', `/api/environments/${env}/backup-settings`, { mode: 'default', keep_last });
const rotation = (daily: number, weekly = 0, monthly = 0) => admin.call('PUT', '/api/backup-rotation', { daily, weekly, monthly });
const ask = (retention: object, who = admin) => who.call('POST', '/api/backup-deletions', { retention });
const confirm = async (id: number, extra: object = {}) => {
  await q(`DELETE FROM auth_throttle WHERE kind='backup_delete_code'`);
  const sent = await admin.call('POST', `/api/backup-deletions/${id}/code`);
  if (sent.status !== 200) return sent;
  const code = / : (\d{6})/.exec((await q(`SELECT body FROM mail_outbox WHERE template='account.backup_delete_code' ORDER BY id DESC LIMIT 1`))[0].body)![1];
  return admin.call('POST', `/api/backup-deletions/${id}/confirm`, { word: 'SUPPRIMER', email_code: code, ...extra });
};

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: OWNER, password: PW });
  await admin.login(OWNER, PW);
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = (await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } })).body;
  clientId = c.client.id;
  await client.login('awa@kone.ci', c.initialPassword);
  const make = async (name: string) => (await client.call('POST', '/api/sites', { client_id: clientId, name, runtime_pack: 'php', mode: 'files' })).body.environment.id;
  envId = await make('Vitrine'); env2 = await make('Blog');
  for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++);
  await q(`INSERT INTO users (email, name, password_hash, role) SELECT 'tech@navirack.test','Tech',password_hash,'technician' FROM users WHERE email=$1`, [OWNER]);
  await tech.login('tech@navirack.test', PW);
  token = (await admin.call('POST', '/api/me/tokens', { name: 'script', read_only: false })).body.token;
}, 60_000);
afterAll(async () => { await app.close(); await ctx.db.close(); });
beforeEach(async () => {
  await q(`DELETE FROM backups`); await q(`DELETE FROM platform_backups`); await q(`DELETE FROM mail_archives`);
  await q(`UPDATE environments SET backup_keep_last=NULL`); await q(`UPDATE clients SET private=false`);
  await q(`DELETE FROM navirack_meta WHERE key IN ('local-backup-rotation','mail-backup-policy','panel-backup-schedule')`);
});

describe('number of backups kept by a site', () => {
  it('is saved at once when nothing stored goes, and asks the owner otherwise', async () => {
    const ids = await copies(envId, 6);
    expect((await site(envId, 10)).status).toBe(200);
    expect((await site(envId, 6)).status).toBe(200); // lower, but every copy stays
    const r = await site(envId, 2);
    expect(r).toMatchObject({ status: 409, body: { details: { erases: 4 } } });
    expect((await q(`SELECT backup_keep_last AS k FROM environments WHERE id=$1`, [envId]))[0].k).toBe(6);
    await applyRetention(ctx, new Date());
    expect(await left(envId)).toEqual(ids);

    const change = { kind: 'site', environmentId: envId, settings: { mode: 'default', keep_last: 2 } };
    const p = (await ask(change)).body;
    expect(p).toMatchObject({ count: 4, last: [], can_mail: true });
    expect(p.lines[0]).toContain('Vitrine');
    expect((await q(`SELECT backup_keep_last AS k FROM environments WHERE id=$1`, [envId]))[0].k).toBe(6); // shown, not saved
    expect((await admin.call('POST', `/api/backup-deletions/${p.id}/confirm`, { word: 'SUPPRIMER', email_code: '000000' })).status).toBe(422);
    expect(await confirm(p.id)).toMatchObject({ status: 200, body: { deleted: 4 } });
    expect((await q(`SELECT backup_keep_last AS k FROM environments WHERE id=$1`, [envId]))[0].k).toBe(2);
    expect((await q(`SELECT count(*)::int AS n FROM mail_outbox WHERE template='security.backups_deleted'`))[0].n).toBeGreaterThan(0);
    await applyRetention(ctx, new Date());
    expect(await left(envId)).toEqual(ids.slice(4));
    // The rotation then goes on without asking anybody.
    const next = await copies(envId, 1);
    await applyRetention(ctx, new Date());
    expect(await left(envId)).toEqual([ids[5], next[0]]);
  });

  it('technicians, customers and API tokens cannot erase, and are told what they can keep', async () => {
    await copies(envId, 6);
    for (const who of [tech, client]) {
      const r = await site(envId, 2, who);
      expect(r.status).toBe(409);
      expect(r.body.details?.erases).toBeUndefined();
      expect(r.body.error).toContain('6');
      expect((await ask({ kind: 'site', environmentId: envId, settings: { mode: 'default', keep_last: 2 } }, who)).status).toBe(403);
      expect((await site(envId, 6, who)).status).toBe(200);
    }
    const api = await actor().call('PUT', '/api/backup-rotation', { daily: 1, weekly: 0, monthly: 0 }, { authorization: `Bearer ${token}` });
    expect(api.status).toBe(200); // this site follows its own number
    expect((await actor().call('PUT', `/api/environments/${envId}/backup-settings`, { mode: 'default', keep_last: 1 }, { authorization: `Bearer ${token}` })).status).toBe(409);
  });

  it('back to the rotation counts too', async () => {
    await rotation(3);
    await site(envId, 20);
    await copies(envId, 6);
    expect((await site(envId, null)).body.details).toEqual({ erases: 3 });
  });

  it('back to the days of the plan keeps more: saved at once, whatever expires soon', async () => {
    const target = (await q(`INSERT INTO backup_targets (name, provider, bucket, repo_password_enc) VALUES ('S3','other','b','x') RETURNING id`))[0].id;
    await copies(envId, 3, String(target));
    await q(`UPDATE backups SET retain_until=now() + interval '2 days'`);
    await site(envId, 3, client);
    expect((await site(envId, null, client)).status).toBe(200);
    // Its panel backup keeps a destination too.
    await q(`DELETE FROM backups`);
    await q(`INSERT INTO platform_backups (scope, status, panel_ref, target_id) VALUES ('panel','succeeded','x+y',$1)`, [target]);
    expect((await admin.call('DELETE', `/api/backup-targets/${target}`)).status).toBe(409);
    await q(`DELETE FROM platform_backups`);
    expect((await admin.call('DELETE', `/api/backup-targets/${target}`)).status).toBe(200);
  });

  it('a copy that is being read does not hide its loss', async () => {
    const [first] = await copies(envId, 3);
    await q(`INSERT INTO operations (environment_id, kind, status, payload) VALUES ($1,'backup-verify','running',$2)`, [envId, JSON.stringify({ backupId: first })]);
    expect((await site(envId, 2)).body.details).toEqual({ erases: 1 });
    await q(`DELETE FROM operations WHERE kind='backup-verify'`);
  });
});

describe('rotation of the server disk', () => {
  it('covers every site; a list that grew has to be shown again', async () => {
    await rotation(10);
    await copies(envId, 5); await copies(env2, 4);
    expect((await rotation(5)).status).toBe(200);
    expect((await rotation(3)).body.details).toEqual({ erases: 3 });
    const change = { kind: 'rotation', settings: { daily: 3, weekly: 0, monthly: 0 } };
    const p = (await ask(change)).body;
    expect(p.lines).toHaveLength(2);
    await q(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, created_at) VALUES ($1,'scheduled','succeeded','new',now() + interval '1 day')`, [envId]);
    expect((await confirm(p.id)).status).toBe(409);
    expect((await getLocalRotation(ctx.db)).daily).toBe(5);
    const again = (await ask(change)).body;
    expect((await confirm(again.id)).body).toEqual({ deleted: 3 }); // the fourth goes with the rotation of before
    expect((await getLocalRotation(ctx.db)).daily).toBe(3);
  });

  it('the first rotation saved ends the days of the plan: also confirmed', async () => {
    await copies(envId, 12); // default rotation 7/4/3, but within the plan's days
    const r = await rotation(7, 0, 0);
    expect(r.status).toBe(409);
    expect(await q(`SELECT 1 FROM navirack_meta WHERE key='local-backup-rotation'`)).toEqual([]);
  });

  it('does not name the sites of a private customer', async () => {
    await rotation(10); await copies(envId, 5);
    await q(`UPDATE clients SET private=true WHERE id=$1`, [clientId]);
    const p = (await ask({ kind: 'rotation', settings: { daily: 1, weekly: 0, monthly: 0 } })).body;
    expect(JSON.stringify(p)).not.toContain('Vitrine');
    expect(p.count).toBe(4);
  });
});

describe('mail and panel', () => {
  const archive = async (deletedDays: number | null, days: number, address = 'awa@kone.ci') => {
    const a = (await q(`INSERT INTO mail_archives (client_id, address, deleted_at) VALUES ($1,$2,$3) RETURNING id`, [clientId, address, deletedDays === null ? null : new Date(Date.now() - deletedDays * DAY).toISOString()]))[0].id;
    for (let d = days - 1; d >= 0; d--) await q(`INSERT INTO mail_backups (archive_id, kind, status, snapshot_ref, created_at, finished_at) VALUES ($1,'scheduled','succeeded',$2,$3::timestamptz,$3::timestamptz)`, [a, `m${a}-${d}`, new Date(Date.now() - d * DAY).toISOString()]);
    return a;
  };
  const mail = (x: object) => admin.call('PUT', '/api/mail/backup-policy', x);

  it('a deleted mailbox that would go with its last copy is accepted apart', async () => {
    await archive(20, 2);
    expect((await mail({ hours: [4] })).status).toBe(200);
    expect((await mail({ deletedKeepDays: 60 })).status).toBe(200);
    expect((await mail({ deletedKeepDays: 28 })).status).toBe(200); // eight days left
    expect((await mail({ deletedKeepDays: 21 })).body.details).toEqual({ erases: 2 }); // it would go tomorrow
    const p = (await ask({ kind: 'mail', settings: { deletedKeepDays: 10 } })).body;
    expect(p.last).toEqual(['awa@kone.ci']);
    expect((await confirm(p.id)).status).toBe(409);
    expect((await getMailBackupPolicy(ctx.db)).deletedKeepDays).toBe(28);
    expect((await confirm(p.id, { accept_last: true })).body).toEqual({ deleted: 2 });
    await applyMailRetention(ctx, new Date());
    expect(await q(`SELECT 1 FROM mail_backups WHERE status='succeeded'`)).toEqual([]);
  });

  it('keeping deleted mailboxes only a few days is confirmed first: deleting them next would take their copies', async () => {
    const a = await archive(null, 3);
    const domain = (await q(`INSERT INTO mail_domains (client_id, domain, dkim_public, dkim_private_enc) VALUES ($1,'kone.ci','x','x') RETURNING id`, [clientId]))[0].id;
    const box = (await q(`INSERT INTO mailboxes (domain_id, address, password_hash, quota_mb) VALUES ($1,'awa@kone.ci','x',100) RETURNING id`, [domain]))[0].id;
    await q(`UPDATE mail_archives SET mailbox_id=$2 WHERE id=$1`, [a, box]);
    expect((await mail({ deletedKeepDays: 14 })).status).toBe(200);
    expect((await mail({ deletedKeepDays: 1 })).body.details).toEqual({ erases: 0 });
    const p = (await ask({ kind: 'mail', settings: { deletedKeepDays: 1 } })).body;
    expect(p).toMatchObject({ count: 0, last: [] });
    expect(p.lines).toHaveLength(1);
    expect((await confirm(p.id)).body).toEqual({ deleted: 0 });
    expect((await mail({ hours: [5] })).status).toBe(200); // already so: other settings stay simple
    await q(`DELETE FROM mail_domains`);
  });

  it('the rotation of the mailboxes', async () => {
    await archive(1, 5);
    expect((await mail({ rotation: { daily: 5, weekly: 0, monthly: 0 } })).status).toBe(200);
    expect((await mail({ rotation: { daily: 2, weekly: 0, monthly: 0 } })).body.details).toEqual({ erases: 3 });
  });

  it('the days of the nightly panel backups', async () => {
    for (let d = 12; d >= 0; d--) await q(`INSERT INTO platform_backups (scheduled, scope, status, panel_ref, created_at) VALUES (true,'panel','succeeded',$1,$2)`, [`p${d}+s${d}`, new Date(Date.now() - d * DAY).toISOString()]);
    const put = (keepDays: number) => admin.call('PUT', '/api/platform-backups/schedule', { enabled: true, hour: 5, targetId: null, keepDays });
    expect((await put(60)).status).toBe(200);
    expect((await put(25)).status).toBe(200);
    expect((await put(3)).body.details.erases).toBe(12);
    const p = (await ask({ kind: 'panel', settings: { enabled: true, hour: 5, targetId: null, keepDays: 3 } })).body;
    expect(p.lines).toHaveLength(1);
    expect((await confirm(p.id)).status).toBe(200);
    expect((await getPanelBackupSchedule(ctx.db)).keepDays).toBe(3);
    await purgePanelBackups(ctx, new Date());
    expect((await q(`SELECT count(*)::int AS n FROM platform_backups`))[0].n).toBeLessThanOrEqual(4);
  });

  it('settings and copies are not mixed in a request, and wrong settings are refused', async () => {
    const [id] = await copies(envId, 1);
    expect((await admin.call('POST', '/api/backup-deletions', { sites: [id], retention: { kind: 'rotation', settings: { daily: 1, weekly: 0, monthly: 0 } } })).status).toBe(422);
    expect((await ask({ kind: 'rotation', settings: { daily: 0 } })).status).toBe(422);
    expect((await ask({ kind: 'rotation', settings: { daily: 1, weekly: 0, monthly: 0 } })).status).toBe(409); // erases nothing
  });
});
