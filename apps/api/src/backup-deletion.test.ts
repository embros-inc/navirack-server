import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { flushOutbox, LogMailer } from './services/mail.js';
import { RelayMailer } from './services/mail-relay.js';
import { currentStep, totp } from './services/automation.js';
import { applyRetention, finalizePlatformBackups } from './services/backups.js';
import { purgePanelBackups, schedulePanelBackup } from './services/panel-backup.js';
import { workOnce } from './services/operations.js';

const SECRET = 'JBSWY3DPEHPK3PXP', PW = 'admin-password-123', OWNER = 'admin@navirack.test';
const agent = new FakeAgent();
let app: any, ctx: any;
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
const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); await finalizePlatformBackups(ctx); for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); };
const backup = async (env = envId) => { const b = (await admin.call('POST', `/api/environments/${env}/backups`, {})).body; await drain(); return (await q(`SELECT * FROM backups WHERE id=$1`, [b.id]))[0]; };
const ask = (items: object) => admin.call('POST', '/api/backup-deletions', items);
const confirm = (id: number, b: object) => admin.call('POST', `/api/backup-deletions/${id}/confirm`, { word: 'SUPPRIMER', ...b });
const mailed = async (id: number) => {
  expect((await admin.call('POST', `/api/backup-deletions/${id}/code`)).status).toBe(200);
  return / : (\d{6})/.exec((await q(`SELECT body FROM mail_outbox WHERE template='account.backup_delete_code' ORDER BY id DESC LIMIT 1`))[0].body)![1];
};
const forgetAttempts = () => q(`DELETE FROM auth_throttle WHERE kind='backup_delete_code'`);
const wrong = (code: string) => (code === '000000' ? '000001' : '000000');
const erase = async (items: object, extra: object = {}) => { const r = (await ask(items)).body; const c = await confirm(r.id, { email_code: await mailed(r.id), ...extra }); await drain(); return c; };
let envId = 0, env2 = 0, clientId = 0, token = '';

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: OWNER, password: PW });
  await admin.login(OWNER, PW);
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = (await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } })).body;
  clientId = c.client.id;
  await client.login('awa@kone.ci', c.initialPassword);
  const site = async (name: string) => (await client.call('POST', '/api/sites', { client_id: clientId, name, runtime_pack: 'php', mode: 'files' })).body.environment.id;
  envId = await site('Vitrine'); env2 = await site('Blog');
  await drain();
  // A technician: same password hash as the owner.
  await q(`INSERT INTO users (email, name, password_hash, role) SELECT 'tech@navirack.test','Tech',password_hash,'technician' FROM users WHERE email=$1`, [OWNER]);
  await tech.login('tech@navirack.test', PW);
  token = (await admin.call('POST', '/api/me/tokens', { name: 'script', read_only: false })).body.token ?? '';
}, 60_000);
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('who may delete a backup', () => {
  it('only the platform owner, in a session of their own', async () => {
    const b = await backup();
    for (const who of [tech, client]) {
      expect((await who.call('POST', '/api/backup-deletions', { sites: [b.id] })).status).toBe(403);
      expect((await who.call('GET', '/api/stored-backups')).status).toBe(403);
    }
    expect((await actor().call('POST', '/api/backup-deletions', { sites: [b.id] })).status).toBe(401);
    expect(token).not.toBe('');
    expect((await actor().call('POST', '/api/backup-deletions', { sites: [b.id] }, { authorization: `Bearer ${token}` })).status).toBe(403);
    expect(await q(`SELECT 1 FROM backup_deletions`)).toEqual([]);
  });
});

describe('confirmation by e-mail', () => {
  it('needs the word and the code of this very request, five guesses, and works once', async () => {
    const [a, b, keep] = [await backup(), await backup(), await backup()];
    const first = (await ask({ sites: [a.id] })).body;
    expect(first).toMatchObject({ count: 1, last: [], can_mail: true, email: OWNER, second_factor: false });
    const old = await mailed(first.id);
    const r = (await ask({ sites: [a.id, b.id, b.id] })).body;
    expect(r.count).toBe(2);
    // The earlier request is gone, and its code opens nothing.
    expect((await confirm(first.id, { email_code: old })).status).toBe(410);
    expect((await confirm(r.id, { email_code: old })).status).toBe(422); // no code asked yet
    const code = await mailed(r.id);
    expect((await admin.call('POST', `/api/backup-deletions/${r.id}/confirm`, { email_code: code })).status).toBe(422);
    expect((await confirm(r.id, { word: 'supprimer', email_code: code })).status).toBe(422);
    expect((await confirm(r.id, { email_code: wrong(code) })).status).toBe(422);
    expect((await confirm(r.id, {})).status).toBe(409); // no second factor on the account
    expect((await q(`SELECT count(*)::int AS n FROM backups WHERE deleted_at IS NOT NULL`))[0].n).toBe(0);

    agent.forgotten.length = 0;
    // Two clicks at the same time delete once.
    const twice = await Promise.all([confirm(r.id, { email_code: code }), confirm(r.id, { email_code: code })]);
    expect(twice.map((x) => x.status).sort()).toEqual([200, 410]);
    expect(agent.forgotten).toEqual([]);
    expect((await admin.call('POST', `/api/backups/${a.id}/restore`, {})).status).toBe(409);
    await drain();
    expect([...agent.forgotten].sort()).toEqual([a.snapshot_ref, b.snapshot_ref].sort());
    expect((await q(`SELECT status, snapshot_ref FROM backups WHERE id = ANY($1)`, [[a.id, b.id]]))).toEqual([{ status: 'expired', snapshot_ref: null }, { status: 'expired', snapshot_ref: null }]);
    expect((await q(`SELECT status FROM backups WHERE id=$1`, [keep.id]))[0].status).toBe('succeeded');
    expect((await q(`SELECT kind, status FROM operations ORDER BY id DESC LIMIT 1`))[0]).toEqual({ kind: 'backup-delete', status: 'succeeded' });
    // Told to the whole team, written in the audit log and in the journal of the site.
    expect((await q(`SELECT to_address FROM mail_outbox WHERE template='security.backups_deleted' ORDER BY 1`)).map((x) => x.to_address)).toEqual([OWNER, 'tech@navirack.test']);
    expect((await q(`SELECT details FROM audit_events WHERE action='backup.deletion_confirmed'`))[0].details).toMatchObject({ proof: 'email', sites: [a.id, b.id] });
    expect((await q(`SELECT environment_id, details FROM audit_events WHERE action='backup.deleted'`))[0]).toMatchObject({ environment_id: envId, details: { backups: [a.id, b.id] } });
    // The code is hidden from the outbox once sent.
    await flushOutbox(ctx.db, ctx.mailer, 100);
    expect(JSON.stringify(await q(`SELECT body FROM mail_outbox WHERE template='account.backup_delete_code'`))).not.toContain(code);
  });

  it('stops after five wrong codes, even with a new code, and after 15 minutes', async () => {
    const b = await backup();
    const r = (await ask({ sites: [b.id] })).body;
    let code = await mailed(r.id);
    for (let i = 0; i < 5; i++) expect((await confirm(r.id, { email_code: wrong(code) })).status).toBe(422);
    expect((await confirm(r.id, { email_code: code })).status).toBe(422);
    // Another code would not work either: it is not sent.
    expect((await admin.call('POST', `/api/backup-deletions/${r.id}/code`)).status).toBe(422);
    const late = (await ask({ sites: [b.id] })).body;
    code = await mailed(late.id);
    await q(`UPDATE backup_deletions SET created_at=now() - interval '16 minutes' WHERE id=$1`, [late.id]);
    expect((await confirm(late.id, { email_code: code })).status).toBe(410);
    expect((await q(`SELECT status FROM backups WHERE id=$1`, [b.id]))[0].status).toBe('succeeded');
  });
});

describe('codes asked in a row', () => {
  it('ten in an hour, not one more', async () => {
    const r = (await ask({ sites: [(await backup()).id] })).body;
    const asked: number[] = [];
    for (let i = 0; i < 11; i++) asked.push((await admin.call('POST', `/api/backup-deletions/${r.id}/code`)).status);
    expect(asked).toContain(200);
    expect(asked.at(-1)).toBe(429);
    await forgetAttempts();
  });
});

describe('confirmation by second factor', () => {
  it('replaces the e-mail when the panel cannot send any', async () => {
    const mailer = ctx.mailer;
    ctx.mailer = new RelayMailer(ctx.db, ctx.cfg);
    await q(`UPDATE users SET totp_secret=$1, totp_confirmed=TRUE, totp_last_step=NULL WHERE email=$2`, [SECRET, OWNER]);
    try {
      const b = await backup();
      const r = (await ask({ sites: [b.id] })).body;
      expect(r).toMatchObject({ can_mail: false, second_factor: true });
      expect((await admin.call('POST', `/api/backup-deletions/${r.id}/code`)).status).toBe(409);
      const probe = await confirm(r.id, {});
      expect(probe.status).toBe(422);
      expect(probe.body.details ?? probe.body.error?.details).toMatchObject({ secondFactor: true, totp: true });
      const good = totp(SECRET, currentStep());
      expect((await confirm(r.id, { code: wrong(good) })).status).toBe(422);
      expect((await confirm(r.id, { code: good })).body).toEqual({ deleted: 1 });
    } finally { ctx.mailer = mailer; }
  });
});

describe('a way to confirm that was just set up', () => {
  const event = (action: string) => q(`INSERT INTO audit_events (actor_id, action) SELECT id, $2 FROM users WHERE email=$1`, [OWNER, action]);
  const settle = () => q(`UPDATE audit_events SET at=at - interval '25 hours' WHERE action IN ('settings.mail_updated','settings.mail_removed','auth.totp_enabled')`);
  it('proves nothing for a day: a stolen session could have added it', async () => {
    const b = await backup();
    const good = async () => { await q(`UPDATE users SET totp_last_step=NULL WHERE email=$1`, [OWNER]); return totp(SECRET, currentStep()); };
    const first = (await ask({ sites: [b.id] })).body, code = await mailed(first.id);
    await admin.call('PUT', '/api/settings/mail', { host: 'smtp.evil.example', port: 587, security: 'starttls', username: 'x', password: 'secret-123', from: 'panel@evil.example' });
    expect((await q(`SELECT 1 FROM audit_events WHERE action='settings.mail_updated'`)).length).toBe(1);
    expect((await confirm(first.id, { email_code: code })).status).toBe(409);
    const r = (await ask({ sites: [b.id] })).body;
    expect(r).toMatchObject({ can_mail: false, mail_doubt: 'changed' });
    expect((await admin.call('POST', `/api/backup-deletions/${r.id}/code`)).status).toBe(409);
    await event('auth.totp_enabled');
    expect((await confirm(r.id, { code: await good() })).status).toBe(409);
    expect((await q(`SELECT status FROM backups WHERE id=$1`, [b.id]))[0].status).toBe('succeeded');
    await settle();
    expect((await confirm(r.id, { code: await good() })).status).toBe(200);
    await admin.call('DELETE', '/api/settings/mail');
    await settle();
    await drain();
  });
});

describe('what a stolen session could prepare', () => {
  const doubt = async (id: number) => (await ask({ sites: [id] })).body.mail_doubt;
  it('an administrator it has just added deletes nothing, and the team hears of them', async () => {
    const b = await backup();
    await q(`DELETE FROM mail_outbox`);
    const m = (await admin.call('POST', '/api/team', { name: 'Mallory', email: 'mallory@evil.example', role: 'superadmin' })).body;
    expect((await q(`SELECT to_address FROM mail_outbox WHERE template='security.owner_added'`)).map((x) => x.to_address)).toEqual(expect.arrayContaining([OWNER, 'tech@navirack.test']));
    expect((await q(`SELECT 1 FROM mail_outbox WHERE template='security.owner_added' AND to_address='mallory@evil.example'`))).toEqual([]);
    await q(`UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE email=$1) WHERE id=$2`, [OWNER, m.id]);
    const mallory = actor(); await mallory.login('mallory@evil.example', PW);
    expect((await mallory.call('POST', '/api/backup-deletions', { sites: [b.id] })).status).toBe(409);
    // Promoted, or enabled again: the same wait.
    const t2 = (await q(`SELECT id FROM users WHERE email='tech@navirack.test'`))[0].id;
    await admin.call('PATCH', `/api/team/${t2}`, { role: 'superadmin' });
    await tech.login('tech@navirack.test', PW);
    expect((await tech.call('POST', '/api/backup-deletions', { sites: [b.id] })).status).toBe(409);
    await q(`UPDATE users SET owner_since=now() - interval '25 hours' WHERE id=$1`, [t2]);
    expect((await tech.call('POST', '/api/backup-deletions', { sites: [b.id] })).status).toBe(200);
    await admin.call('PATCH', `/api/team/${t2}`, { disabled: true });
    await admin.call('PATCH', `/api/team/${t2}`, { disabled: false });
    expect((await q(`SELECT owner_since > now() - interval '1 minute' AS fresh FROM users WHERE id=$1`, [t2]))[0].fresh).toBe(true);
    // Put out of the team just before: told all the same.
    await admin.call('PATCH', `/api/team/${t2}`, { disabled: true });
    await admin.call('DELETE', `/api/team/${m.id}`);
    await q(`DELETE FROM mail_outbox`);
    expect((await erase({ sites: [b.id] })).status).toBe(200);
    expect((await q(`SELECT to_address FROM mail_outbox WHERE template='security.backups_deleted'`)).map((x) => x.to_address)).toEqual(expect.arrayContaining([OWNER, 'tech@navirack.test', 'mallory@evil.example']));
    await admin.call('PATCH', `/api/team/${t2}`, { disabled: false, role: 'technician' });
  });

  it('an address changed today, or held by this panel, receives no code', async () => {
    const b = await backup();
    expect(await doubt(b.id)).toBe(null);
    for (const [who, action, want] of [[OWNER, 'user.email_changed', 'changed'], ['tech@navirack.test', 'user.email_changed', null], [OWNER, 'settings.mail_direct', 'changed'], [OWNER, 'settings.mail_removed', 'changed']] as const) {
      const [e] = await q(`INSERT INTO audit_events (actor_id, action) SELECT id, $2 FROM users WHERE email=$1 RETURNING id`, [who, action]);
      expect(await doubt(b.id)).toBe(want);
      await q(`DELETE FROM audit_events WHERE id=$1`, [e.id]);
    }
    const [z] = await q(`INSERT INTO dns_zones (provider, name, provider_ref) VALUES ('local','navirack.test','z') RETURNING id`);
    const r = (await ask({ sites: [b.id] })).body;
    expect(r).toMatchObject({ mail_doubt: 'hosted', can_mail: false });
    expect((await admin.call('POST', `/api/backup-deletions/${r.id}/code`)).status).toBe(409);
    expect((await confirm(r.id, { email_code: '123456' })).status).toBe(409);
    // Taken out of the panel, its mail may already go elsewhere: not trusted before a day, whatever removed it.
    await q(`DELETE FROM dns_zones WHERE id=$1`, [z.id]);
    expect(await doubt(b.id)).toBe('changed');
    await q(`DELETE FROM released_domains`);
    await q(`INSERT INTO mail_domains (client_id, domain, dkim_public, dkim_private_enc) VALUES ($1,'navirack.test','p','k')`, [clientId]);
    expect(await doubt(b.id)).toBe('hosted');
    await q(`DELETE FROM mail_domains WHERE domain='navirack.test'`);
    expect(await doubt(b.id)).toBe('changed');
    await q(`UPDATE released_domains SET released_at=now() - interval '25 hours'`);
    expect(await doubt(b.id)).toBe(null);
  });
});

describe('what cannot go, or not without a word', () => {
  it('the last copy of a site asks for one more agreement', async () => {
    const b = await backup(env2);
    const all = (await q(`SELECT id FROM backups WHERE environment_id=$1 AND status='succeeded'`, [env2])).map((x) => x.id);
    const r = (await ask({ sites: all })).body;
    expect(r.last).toEqual([expect.stringContaining('Blog')]);
    const code = await mailed(r.id);
    expect((await confirm(r.id, { email_code: code })).status).toBe(409);
    // Refused before the code is looked at: it still works.
    expect((await confirm(r.id, { email_code: code, accept_last: true })).status).toBe(200);
    await drain();
    expect((await q(`SELECT status FROM backups WHERE id=$1`, [b.id]))[0].status).toBe('expired');
  });

  it('a copy that failed its restore test, or files only, is not something left', async () => {
    const [good, bad] = [await backup(env2), await backup(env2)];
    expect((await ask({ sites: [good.id] })).body.last).toEqual([]);
    await q(`UPDATE backups SET verify_status='failed' WHERE id=$1`, [bad.id]);
    expect((await ask({ sites: [good.id] })).body.last).toEqual([expect.stringContaining('Blog')]);
    await q(`UPDATE backups SET verify_status=NULL, kind='pre-change' WHERE id=$1`, [bad.id]);
    expect((await ask({ sites: [good.id] })).body.last).toEqual([expect.stringContaining('Blog')]);
  });

  it('a copy being restored, the way back of a restore to confirm, or one already gone', async () => {
    const b = await backup();
    const op = (await q(`INSERT INTO operations (environment_id, kind, status, payload) VALUES ($1,'restore','queued',$2) RETURNING id`, [envId, JSON.stringify({ backupId: b.id })]))[0];
    expect((await ask({ sites: [b.id] })).status).toBe(409);
    await q(`DELETE FROM operations WHERE id=$1`, [op.id]);
    // Taken by a restore between the request and its confirmation.
    const r = (await ask({ sites: [b.id] })).body, code = await mailed(r.id);
    const rs = (await q(`INSERT INTO restores (environment_id, safety_backup_id, decide_before) VALUES ($1,$2,now() + interval '7 days') RETURNING id`, [envId, b.id]))[0];
    expect((await confirm(r.id, { email_code: code })).status).toBe(409);
    const row = (await admin.call('GET', '/api/stored-backups?type=site')).body.backups.find((x: any) => x.id === b.id);
    expect(row.held).toBe('way_back');
    await q(`DELETE FROM restores WHERE id=$1`, [rs.id]);
    expect((await confirm(r.id, { email_code: code })).status).toBe(200);
    expect((await ask({ sites: [b.id] })).status).toBe(409);
    expect((await ask({ sites: [999999] })).status).toBe(409);
    expect((await ask({})).status).toBe(422);
    await drain();
  });

  it('the safety copy of a site rebuilt over its own files is held while it is written, then by the choice left to the person', async () => {
    const b = await backup();
    const restore = agent.restore.bind(agent);
    let during = 0;
    (agent as any).restore = async (...args: Parameters<typeof restore>) => {
      const safety = (await q(`SELECT max(id) AS id FROM backups WHERE environment_id=$1 AND kind='pre-change'`, [envId]))[0].id;
      during = (await ask({ sites: [safety] })).status;
      return restore(...args);
    };
    try {
      await q(`INSERT INTO operations (environment_id, kind, payload) VALUES ($1,'restore',$2)`, [envId, JSON.stringify({ backupId: b.id, rebuild: true })]);
      await drain();
    } finally { agent.restore = restore; }
    expect(during).toBe(409);
    const op = (await q(`SELECT status, payload FROM operations WHERE kind='restore' ORDER BY id DESC LIMIT 1`))[0];
    expect(op.status).toBe('succeeded');
    // A panel stopped after that point no longer undoes what was restored.
    expect(op.payload.safetyBackupId).toBeUndefined();
    const r = (await q(`SELECT id, status, safety_backup_id FROM restores ORDER BY id DESC LIMIT 1`))[0];
    expect(r.status).toBe('to_decide');
    expect((await ask({ sites: [r.safety_backup_id] })).status).toBe(409);
    await q(`UPDATE restores SET status='kept' WHERE id=$1`, [r.id]);
  });

  it('those of a private customer stay out of sight and out of reach', async () => {
    const b = await backup();
    await q(`UPDATE clients SET private=TRUE WHERE id=$1`, [clientId]);
    try {
      expect((await admin.call('GET', '/api/stored-backups?type=site')).body.total).toBe(0);
      expect((await ask({ sites: [b.id] })).status).toBe(409);
    } finally { await q(`UPDATE clients SET private=FALSE WHERE id=$1`, [clientId]); }
  });
});

describe('platform backups, mailboxes, destinations', () => {
  it('a platform backup goes with its sites; the night after, the panel is not saved again at once', async () => {
    await admin.call('POST', '/api/platform-backups', {});
    await drain();
    const p = (await q(`SELECT * FROM platform_backups ORDER BY id DESC LIMIT 1`))[0];
    expect(p.status).toBe('succeeded');
    const sites = await q(`SELECT snapshot_ref FROM backups WHERE platform_backup_id=$1`, [p.id]);
    expect(sites.length).toBe(2);
    const line = (await admin.call('GET', '/api/stored-backups?type=platform')).body.backups[0];
    expect(line).toMatchObject({ id: p.id, sites: 2 });
    agent.forgotten.length = 0;
    expect((await ask({ platform: [p.id] })).body.last).toContain('Panneau');
    expect((await erase({ platform: [p.id] }, { accept_last: true })).status).toBe(200);
    expect([...agent.forgotten].sort()).toEqual([...p.panel_ref.split('+'), ...sites.map((s) => s.snapshot_ref)].sort());
    expect((await admin.call('GET', '/api/platform-backups')).body.some((x: any) => x.id === p.id)).toBe(false);
    expect((await admin.call('POST', `/api/platform-backups/${p.id}/restore`, { confirm: 'RESTAURER' })).status).toBe(404);

    // Scheduled copy of the panel, deleted by hand: the schedule still counts it.
    const now = new Date('2027-01-10T05:10:00Z');
    const id = await schedulePanelBackup(ctx, now);
    await drain();
    expect((await erase({ platform: [id] }, { accept_last: true })).status).toBe(200);
    expect(await schedulePanelBackup(ctx, new Date('2027-01-10T07:00:00Z'))).toBe(null);
    await purgePanelBackups(ctx, new Date('2027-01-10T07:00:00Z'));
    expect((await q(`SELECT panel_ref FROM platform_backups WHERE id=$1`, [id]))[0].panel_ref).toBe(null);
  });

  it('a mail backup takes along the messages only it had', async () => {
    const ar = (await q(`INSERT INTO mail_archives (client_id, address) VALUES ($1,'ama@kone.ci') RETURNING id`, [clientId]))[0].id;
    const mk = async (ref: string) => (await q(`INSERT INTO mail_backups (archive_id, status, snapshot_ref, finished_at) VALUES ($1,'succeeded',$2,now()) RETURNING id`, [ar, ref]))[0].id as number;
    const [m1, m2] = [await mk('aaaa1111'), await mk('bbbb2222')];
    const item = (hash: string, from: number, to: number | null) => q(`INSERT INTO mail_backup_items (archive_id, folder, uid, uid_validity, hash, size_bytes, received_at, first_backup, last_backup) VALUES ($1,'INBOX',1,'1',$2,10,now(),$3,$4)`, [ar, hash, from, to]);
    await item('old', m1, m1); await item('both', m1, m2); await item('here', m2, null);
    agent.forgotten.length = 0;
    expect((await erase({ mail: [m1] })).status).toBe(200);
    expect(agent.forgotten).toEqual(['aaaa1111']);
    expect((await q(`SELECT hash FROM mail_backup_items WHERE archive_id=$1 ORDER BY id`, [ar])).map((x) => x.hash)).toEqual(['both', 'here']);
    expect((await ask({ mail: [m2] })).body.last).toEqual(['ama@kone.ci']);
    // A restore of this mailbox under way holds its copies.
    const job = (await q(`INSERT INTO mail_jobs (client_id, kind, options) VALUES ($1,'restore',$2) RETURNING id`, [clientId, JSON.stringify({ archive_id: ar })]).catch(() => []))[0];
    if (job) { expect((await ask({ mail: [m2] })).status).toBe(409); await q(`DELETE FROM mail_jobs WHERE id=$1`, [job.id]); }
  });

  it('a destination out of reach: said so, tried again later, and kept until its files are erased', async () => {
    const target = (await admin.call('POST', '/api/backup-targets', { provider: 'r2', name: 'R2', endpoint: 'abc.r2.cloudflarestorage.com', bucket: 'sauvegardes', access_key: 'AKIA-R2-KEY', secret_key: 'tres-secret-123' })).body.id;
    const b = await backup();
    await q(`UPDATE backups SET target_id=$2 WHERE id=$1`, [b.id, target]);
    const forget = agent.forget;
    agent.forget = async () => { throw new Error('unreachable'); };
    expect((await erase({ sites: [b.id] })).status).toBe(200);
    const op = (await q(`SELECT status, error FROM operations WHERE kind='backup-delete' ORDER BY id DESC LIMIT 1`))[0];
    expect(op.status).toBe('failed');
    expect(op.error).toContain('unreachable');
    expect((await admin.call('GET', '/api/stored-backups')).body.backups.some((x: any) => x.type === 'site' && x.id === b.id)).toBe(false);
    await q(`UPDATE backups SET target_id=NULL WHERE target_id=$1 AND id<>$2`, [target, b.id]);
    expect((await admin.call('DELETE', `/api/backup-targets/${target}`)).status).toBe(409);
    agent.forget = forget;
    await applyRetention(ctx, new Date());
    expect((await q(`SELECT snapshot_ref FROM backups WHERE id=$1`, [b.id]))[0].snapshot_ref).toBe(null);
    expect((await admin.call('DELETE', `/api/backup-targets/${target}`)).status).toBe(200);
  });

  it('a server switched off keeps its own copies only; an old copy elsewhere does not fail the deletion', async () => {
    const [here, there, old] = [await backup(), await backup(env2), await backup()];
    const srv = (await q(`INSERT INTO servers (name, is_local) VALUES ('Lyon', FALSE) RETURNING id`))[0].id;
    await q(`UPDATE backups SET status='expired', snapshot_ref='dead0000' WHERE id=$1`, [old.id]);
    const before = (await q(`SELECT server_id FROM environment_placements WHERE environment_id=$1 AND role='primary'`, [env2]))[0]?.server_id;
    if (before) await q(`UPDATE environment_placements SET server_id=$2 WHERE environment_id=$1 AND role='primary'`, [env2, srv]);
    else await q(`UPDATE environments SET server_id=$2 WHERE id=$1`, [env2, srv]);
    const forget = agent.forget.bind(agent);
    agent.forget = async (refs: string[], t: any) => { if (refs.some((r) => [there.snapshot_ref, 'dead0000'].includes(r))) throw new Error('offline'); return forget(refs, t); };
    const ref = async (id: number) => (await q(`SELECT snapshot_ref FROM backups WHERE id=$1`, [id]))[0].snapshot_ref;
    const status = async () => (await q(`SELECT status FROM operations WHERE kind='backup-delete' ORDER BY id DESC LIMIT 1`))[0].status;
    try {
      expect((await erase({ sites: [here.id, there.id] }, { accept_last: true })).status).toBe(200);
      expect(await ref(here.id)).toBe(null);
      expect(await ref(there.id)).toBe(there.snapshot_ref);
      expect(await status()).toBe('failed');
      await q(`UPDATE backups SET snapshot_ref=NULL WHERE id=$1`, [there.id]);
      const more = await backup();
      expect((await erase({ sites: [more.id] }, { accept_last: true })).status).toBe(200);
      expect(await status()).toBe('succeeded');
    } finally {
      agent.forget = forget;
      if (before) await q(`UPDATE environment_placements SET server_id=$2 WHERE environment_id=$1 AND role='primary'`, [env2, before]);
      else await q(`UPDATE environments SET server_id=NULL WHERE id=$1`, [env2]);
    }
  });

  it('the panel is saved again after a deletion, within the hour', async () => {
    const at = Date.now();
    await q(`UPDATE platform_backups SET created_at=now() - interval '30 days'`);
    await q(`INSERT INTO platform_backups (scope, status, scheduled, created_at) VALUES ('panel','succeeded',TRUE,now() - interval '2 hours')`);
    await q(`UPDATE backups SET finished_at=now() - interval '3 hours', deleted_at=CASE WHEN deleted_at IS NOT NULL THEN now() - interval '3 hours' END`);
    await q(`UPDATE mail_backups SET deleted_at=NULL`);
    const hour = new Date(at).getUTCHours();
    await admin.call('PUT', '/api/panel-backup', { enabled: true, hour: (hour + 12) % 24, targetId: null });
    await q(`UPDATE navirack_meta SET value=jsonb_set(value::jsonb,'{hour}',to_jsonb($1::int)) WHERE key='panel-backup-schedule'`, [(hour + 12) % 24]).catch(() => null);
    expect(await schedulePanelBackup(ctx, new Date(at))).toBe(null);
    await q(`UPDATE backups SET deleted_at=now() WHERE id=(SELECT max(id) FROM backups WHERE deleted_at IS NOT NULL)`);
    expect(await schedulePanelBackup(ctx, new Date(at))).toEqual(expect.any(Number));
    await drain();
  });

  it('the list is filtered by text, type, destination and date', async () => {
    const all = (await admin.call('GET', '/api/stored-backups')).body;
    expect(all.total).toBe(all.backups.length);
    const names = (await admin.call('GET', '/api/stored-backups?q=vitrine&target=0')).body;
    expect(names.total).toBeGreaterThan(0);
    expect(names.backups.every((b: any) => b.name.includes('Vitrine'))).toBe(true);
    expect((await admin.call('GET', '/api/stored-backups?q=%25')).body.total).toBe(0);
    expect((await admin.call('GET', '/api/stored-backups?before=2020-01-01T00:00:00Z')).body.total).toBe(0);
  });
});
