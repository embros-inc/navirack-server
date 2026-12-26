import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { FakeMailServer } from './mailserver.js';
import { LogMailer } from './services/mail.js';
import { runMailJobsOnce } from './services/mailjobs.js';
import { applyMailRetention, archiveDir, MAIL_WAIT, queueMailRebuild, scheduleMailBackups, staleMailboxes } from './services/mail-backup.js';
import { saveBackupPolicy } from './services/backup-policy.js';

const work = mkdtempSync(join(tmpdir(), 'navirack-mail-backup-'));
process.env.MAIL_WORK_DIR = work;
process.env.MAIL_JOB_PAUSE_MS = '0';

const ms = new FakeMailServer();
const agent = new FakeAgent();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body && r.headers['content-type']?.includes('json') ? JSON.parse(r.body) : r.body };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor(), other = actor();
const mail = (id: string, subject: string, body = 'Texte') => `From: Client <a@b.ci>\r\nTo: ama@cabinet.ci\r\nSubject: ${subject}\r\nMessage-ID: <${id}>\r\n\r\n${body}\r\n`;
const run = async () => { for (let i = 0; i < 20 && (await runMailJobsOnce(ctx)) > 0; i++); };
const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows as any[];
const inbox = (address: string, folder = 'INBOX') => ms.store(address).folders.get(folder)?.messages ?? [];
const remove = (address: string, folder: string, uid: number) => { const f = ms.store(address).folder(folder); f.messages = f.messages.filter((m) => m.uid !== uid); };
const boxOf = async (address: string, a = owner) => (await a.call('GET', '/api/mail/backups')).body.mailboxes.find((m: any) => m.address === address);
const backupNow = async (mailbox: number) => { const r = await owner.call('POST', '/api/mail/backups', { mailbox_id: mailbox }); expect(r.status).toBe(200); await run(); };
const lastJob = async () => (await q(`SELECT * FROM mail_jobs ORDER BY id DESC LIMIT 1`))[0];

let clientId: number, domainId: number, ama: any, compta: any, archive: number;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0, mailServer: ms }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel');
  await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), mailboxes_max: 3, mailbox_quota_mb: 1024 });
  const c = (await admin.call('POST', '/api/clients', { name: 'Cabinet', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@cabinet.test' } })).body;
  clientId = c.client.id;
  await owner.login('awa@cabinet.test', c.initialPassword);
  const col = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@cabinet.test', client_role: 'collaborator' });
  await collab.login('yao@cabinet.test', col.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Voisin', plan_id: plan.id, owner: { name: 'Kofi', email: 'k@voisin.test' } });
  await other.login('k@voisin.test', o.body.initialPassword);
  domainId = (await owner.call('POST', '/api/mail/domains', { domain: 'cabinet.ci' })).body.id;
  const mk = async (local: string) => (await owner.call('POST', `/api/mail/domains/${domainId}/mailboxes`, { local, password: `mot-de-passe-${local}-42`, quota_mb: 512 })).body;
  ama = await mk('ama'); compta = await mk('compta');
  const s = ms.store('ama@cabinet.ci');
  s.add('INBOX', mail('m1@b.ci', 'Contrat'), ['\\Seen'], new Date('2026-06-01T10:00:00Z'));
  s.add('INBOX', mail('m2@b.ci', '=?utf-8?B?RmFjdHVyZSBkJ8OpdMOp?='), ['\\Flagged'], new Date('2026-06-02T10:00:00Z'));
  s.add('Sent', mail('m3@b.ci', 'Devis'), ['\\Seen'], new Date('2026-06-03T10:00:00Z'));
  s.add('Archives/2024', mail('m4@b.ci', 'Ancien'), [], new Date('2024-06-03T10:00:00Z'));
  ms.store('compta@cabinet.ci').add('INBOX', mail('c1@b.ci', 'Paie'), [], new Date('2026-06-04T10:00:00Z'));
});
afterAll(async () => { await app.close(); await ctx.db.close(); await rm(work, { recursive: true, force: true }); });

/** The mail server restarts at the given exchange: that one fails, and so does everything until it answers again. */
function restartsAt(method: 'fetchRaw' | 'append', at: number, downFor: number, afterWork = false) {
  const real = { open: ms.openMailbox.bind(ms), ping: ms.ping.bind(ms), wait: { ...MAIL_WAIT } };
  let calls = 0, down = 0;
  MAIL_WAIT.everyMs = 1; MAIL_WAIT.totalMs = 200;
  let late = 2; // IMAP opens a little after the health check answers
  ms.openMailbox = async (a: string) => {
    if (down || (calls >= at && late-- > 0)) throw new Error('fetch failed');
    const s: any = await real.open(a);
    const f = s[method].bind(s);
    let dead = false;
    s[method] = async (...x: unknown[]) => {
      if (dead || ++calls === at) { if (!dead && afterWork) await f(...x); if (!dead) down = downFor; dead = true; throw new Error('Connection not available'); }
      return f(...x);
    };
    return s;
  };
  ms.ping = async () => (down && --down ? { ok: false, detail: 'down' } : { ok: true, detail: '' });
  return () => { ms.openMailbox = real.open; ms.ping = real.ping; Object.assign(MAIL_WAIT, real.wait); };
}

describe('backing a mailbox up', () => {
  it('saves every message once, readable without the panel', async () => {
    await backupNow(ama.id);
    const b = await boxOf('ama@cabinet.ci');
    expect(b).toMatchObject({ backups: 1, messages: 4, last_status: 'succeeded', deleted_at: null, job: null });
    archive = b.archive_id;
    const manifest = JSON.parse(readFileSync(join(archiveDir(archive), 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ format: 'navirack-mail-backup/1', address: 'ama@cabinet.ci' });
    expect(manifest.messages).toHaveLength(4);
    expect(JSON.stringify(manifest)).not.toContain('$argon2');
    const one = manifest.messages.find((m: any) => m.folder === 'Sent');
    expect(gunzipSync(readFileSync(join(archiveDir(archive), 'messages', one.file.slice(0, 2), `${one.file}.eml.gz`))).toString()).toBe(mail('m3@b.ci', 'Devis'));
    const l = (await owner.call('GET', `/api/mail/archives/${archive}/messages`)).body;
    expect(l.total).toBe(4);
    expect(l.messages.map((m: any) => m.subject)).toEqual(['Devis', "Facture d'été", 'Contrat', 'Ancien']);
  });

  it('reads only what is new, and follows deletions and flags', async () => {
    let read = 0;
    const open = ms.openMailbox.bind(ms);
    ms.openMailbox = async (a: string) => { const s = await open(a); const f = s.fetchRaw.bind(s); s.fetchRaw = async (x: string, u: number) => { read++; return f(x, u); }; return s; };
    remove('ama@cabinet.ci', 'INBOX', 1);
    inbox('ama@cabinet.ci').find((m) => m.uid === 2)!.flags = ['\\Seen'];
    ms.store('ama@cabinet.ci').add('INBOX', mail('m5@b.ci', 'Nouveau'), [], new Date('2026-06-05T10:00:00Z'));
    await backupNow(ama.id);
    ms.openMailbox = open;
    expect(read).toBe(1);
    const files = readdirSync(join(archiveDir(archive), 'messages'), { recursive: true }).filter((f) => String(f).endsWith('.gz'));
    expect(files).toHaveLength(4); // the deleted message is no longer copied, the first backup still has it
    const missing = (await owner.call('GET', `/api/mail/archives/${archive}/messages?missing=1`)).body;
    expect(missing.messages).toEqual([expect.objectContaining({ subject: 'Contrat', missing: true, seen: true })]);
    const [last, first] = (await owner.call('GET', `/api/mail/archives/${archive}`)).body.backups;
    const subjects = async (id: number) => (await owner.call('GET', `/api/mail/archives/${archive}/messages?backup_id=${id}`)).body.messages.map((m: any) => m.subject);
    expect(await subjects(first.id)).toContain('Contrat');
    expect(await subjects(first.id)).not.toContain('Nouveau');
    expect(await subjects(last.id)).not.toContain('Contrat');
    expect((await owner.call('GET', `/api/mail/archives/${archive}/messages?q=facture`)).body.total).toBe(1);
    expect((await owner.call('GET', `/api/mail/archives/${archive}/messages?q=100%25`)).body.total).toBe(0);
    expect((await owner.call('GET', `/api/mail/archives/${archive}/messages?folder=Sent`)).body.total).toBe(1);
  });

  it('keeps the earlier backups right when one fails, and warns the team', async () => {
    remove('ama@cabinet.ci', 'Sent', 1);
    ms.store('ama@cabinet.ci').add('Drafts', mail('m6@b.ci', 'Brouillon'), [], new Date('2026-06-06T10:00:00Z'));
    agent.failNextBackup = true;
    const now = new Date('2026-12-25T03:10:00Z');
    expect(await scheduleMailBackups(ctx, now)).toBe(2);
    expect(await scheduleMailBackups(ctx, now)).toBe(0); // once per hour
    await run();
    expect(await boxOf('ama@cabinet.ci')).toMatchObject({ last_status: 'failed', backups: 2, messages: 4 });
    expect(await q(`SELECT 1 FROM mail_outbox WHERE template='backup.failed'`)).toHaveLength(1);
    const ids = (await owner.call('GET', `/api/mail/archives/${archive}`)).body.backups.filter((b: any) => b.status === 'succeeded').map((b: any) => b.id);
    const total = async (id: number) => (await owner.call('GET', `/api/mail/archives/${archive}/messages?backup_id=${id}`)).body;
    expect((await total(ids[0])).messages.map((m: any) => m.subject)).toEqual(['Nouveau', 'Devis', "Facture d'été", 'Ancien']);
    await backupNow(ama.id);
    expect((await owner.call('GET', `/api/mail/archives/${archive}/messages?missing=1`)).body.messages.map((m: any) => m.subject)).toEqual(['Devis', 'Contrat']);
    expect((await total((await owner.call('GET', `/api/mail/archives/${archive}`)).body.backups[0].id)).messages.map((m: any) => m.subject)).toEqual(['Brouillon', 'Nouveau', "Facture d'été", 'Ancien']);
  });

  it('does not take a new message for an old one when the numbers start again', async () => {
    const s = ms.store('compta@cabinet.ci');
    const f = s.folder('INBOX');
    f.messages = []; f.next = 1;
    s.add('INBOX', mail('c2@b.ci', 'Autre'), [], new Date('2026-06-07T10:00:00Z'));
    await backupNow(compta.id);
    const b = await boxOf('compta@cabinet.ci');
    const l = (await owner.call('GET', `/api/mail/archives/${b.archive_id}/messages`)).body.messages;
    expect(l.map((m: any) => [m.subject, m.missing])).toEqual([['Autre', false], ['Paie', true]]);
  });
});

describe('a panel that stopped during a backup', () => {
  it('takes the backup up again without a restart', async () => {
    await owner.call('POST', '/api/mail/backups', { mailbox_id: compta.id });
    await q(`UPDATE mail_jobs SET status='running', heartbeat_at=now() - interval '1 minute' WHERE status='queued'`);
    await run();
    expect(await lastJob()).toMatchObject({ status: 'running' }); // maybe still at work elsewhere
    await q(`UPDATE mail_jobs SET heartbeat_at=now() - interval '10 minutes' WHERE status='running'`);
    await run();
    expect(await lastJob()).toMatchObject({ status: 'succeeded' });
  });
});

describe('restoring', () => {
  const find = async (subject: string) => (await owner.call('GET', `/api/mail/archives/${archive}/messages?q=${encodeURIComponent(subject)}`)).body.messages[0];

  it('brings one message back into its folder, once, with its date and flags', async () => {
    const m = await find('Contrat');
    agent.mailRestores.length = 0;
    expect((await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [m.id] })).status).toBe(200);
    await run();
    expect(agent.mailRestores).toEqual([{ ref: expect.any(String), hashes: [expect.stringMatching(/^[0-9a-f]{64}$/)] }]);
    const back = inbox('ama@cabinet.ci').filter((x) => x.raw.toString().includes('m1@b.ci'));
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ flags: ['\\Seen'], date: new Date('2026-06-01T10:00:00Z') });
    expect(back[0].raw.toString()).toBe(mail('m1@b.ci', 'Contrat'));
    expect(readdirSync(work).filter((d) => d.startsWith('restore-'))).toEqual([]);
    const missing = async () => (await owner.call('GET', `/api/mail/archives/${archive}/messages?missing=1&q=Contrat`)).body.total;
    expect(await missing()).toBe(0);
    remove('ama@cabinet.ci', 'INBOX', back[0].uid);
    await backupNow(ama.id);
    expect(await missing()).toBe(1); // deleted again before a backup saw it
    await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [m.id] });
    await run();
    agent.mailRestores.length = 1;
    // Asked again: already there, no backup is opened.
    await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [m.id] });
    await run();
    expect((await lastJob()).report).toMatchObject({ messages: 0, skipped: 1 });
    expect(agent.mailRestores).toHaveLength(1);
  });

  it('brings a batch back into a separate folder', async () => {
    const ids = [(await find('Contrat')).id, (await find('Devis')).id];
    await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: ids, into: 'separate' });
    await run();
    const folders = [...ms.store('ama@cabinet.ci').folders].filter(([p]) => p.startsWith('Rest')).map(([p, f]) => [p.replace(/\d{4}-\d\d-\d\d/, 'DATE'), f.messages.length]);
    expect(folders).toEqual([[expect.stringMatching(/DATE\/INBOX$/), 1], [expect.stringMatching(/DATE\/Sent$/), 1]]);
    for (const p of [...ms.store('ama@cabinet.ci').folders.keys()]) if (p.startsWith('Rest')) ms.store('ama@cabinet.ci').folders.delete(p);
  });

  it('brings a whole mailbox back as it was, without touching what came since', async () => {
    const first = (await owner.call('GET', `/api/mail/archives/${archive}`)).body.backups.at(-1);
    ms.store('ama@cabinet.ci').folders.delete('Archives/2024');
    await owner.call('POST', `/api/mail/archives/${archive}/restore`, { backup_id: first.id });
    expect((await owner.call('POST', `/api/mail/archives/${archive}/restore`, { backup_id: first.id })).status).toBe(409);
    await run();
    expect((await lastJob())).toMatchObject({ status: 'succeeded', report: { messages: 2, skipped: 2 } });
    expect(inbox('ama@cabinet.ci', 'Archives/2024')).toHaveLength(1);
    expect(inbox('ama@cabinet.ci', 'Sent')).toHaveLength(1);
    expect(inbox('ama@cabinet.ci').some((m) => m.raw.toString().includes('m5@b.ci'))).toBe(true);
  });

  it('can send the messages to another mailbox of the customer, never to someone else\'s', async () => {
    const m = await find('Contrat');
    const theirs = (await other.call('POST', '/api/mail/domains', { domain: 'voisin.ci' })).body;
    const box = (await other.call('POST', `/api/mail/domains/${theirs.id}/mailboxes`, { local: 'kofi', password: 'mot-de-passe-kofi-42', quota_mb: 512 })).body;
    expect((await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [m.id], target_mailbox_id: box.id })).status).toBe(422);
    await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [m.id], target_mailbox_id: compta.id });
    await run();
    expect(inbox('compta@cabinet.ci').some((x) => x.raw.toString().includes('m1@b.ci'))).toBe(true);
    expect((await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [999999] })).status).toBe(422);
    expect((await owner.call('POST', `/api/mail/archives/${archive}/restore`, {})).status).toBe(422);
  });

  it('stops with a clear reason when the mailbox is full', async () => {
    const m = await find('Contrat');
    ms.store('ama@cabinet.ci').folder('INBOX').messages = inbox('ama@cabinet.ci').filter((x) => !x.raw.toString().includes('m1@b.ci'));
    const open = ms.openMailbox.bind(ms);
    ms.openMailbox = async (a: string) => { const s = await open(a); s.append = async () => { throw Object.assign(new Error('Command failed'), { responseText: 'Quota exceeded.' }); }; return s; };
    await owner.call('POST', `/api/mail/archives/${archive}/restore`, { items: [m.id] });
    await run();
    ms.openMailbox = open;
    expect(await lastJob()).toMatchObject({ status: 'failed', error: expect.stringMatching(/mailbox is full|pleine/) });
  });
});

describe('deleted mailboxes and whole customers', () => {
  it('creates a deleted mailbox again, password, alias and messages included', async () => {
    await owner.call('POST', `/api/mail/domains/${domainId}/aliases`, { local: 'factures', mailbox_ids: [compta.id] });
    await backupNow(compta.id);
    const [before] = await q(`SELECT password_hash FROM mailboxes WHERE id=$1`, [compta.id]);
    expect((await owner.call('DELETE', `/api/mailboxes/${compta.id}`, { confirm: 'compta@cabinet.ci' })).status).toBe(200);
    ms.stores.delete('compta@cabinet.ci');
    await applyMailRetention(ctx, new Date());
    const gone = await boxOf('compta@cabinet.ci');
    expect(gone).toMatchObject({ mailbox_id: null, deleted_at: expect.any(String), last_status: 'succeeded' });
    expect(existsSync(archiveDir(gone.archive_id))).toBe(false);
    const d = (await owner.call('GET', `/api/mail/archives/${gone.archive_id}`)).body;
    expect(JSON.stringify(d)).not.toContain('$argon2');
    const r = await owner.call('POST', `/api/mail/archives/${gone.archive_id}/restore`, { backup_id: d.backups[0].id });
    expect(r.body).toMatchObject({ recreated: true, address: 'compta@cabinet.ci' });
    await run();
    const [after] = await q(`SELECT id, password_hash FROM mailboxes WHERE address='compta@cabinet.ci'`);
    expect(after.password_hash).toBe(before.password_hash);
    compta = after;
    expect(await q(`SELECT 1 FROM mail_aliases WHERE address='factures@cabinet.ci' AND mailbox_ids=ARRAY[$1::int]`, [after.id])).toHaveLength(1);
    expect(inbox('compta@cabinet.ci').length).toBe(d.backups[0].messages);
    expect(ms.quotas.get('compta@cabinet.ci')).toBe(512);
  });

  it('restores every mailbox of a customer at a date, within the plan', async () => {
    await admin.call('POST', '/api/mail/backups', { client_id: clientId });
    await run();
    ms.stores.clear();
    const r = await admin.call('POST', `/api/mail/clients/${clientId}/restore`, {});
    expect(r.body).toEqual({ started: ['ama@cabinet.ci', 'compta@cabinet.ci'], refused: [] });
    await run();
    expect(inbox('ama@cabinet.ci').length).toBeGreaterThan(0);
    expect(inbox('compta@cabinet.ci').length).toBeGreaterThan(0);
    expect((await admin.call('POST', `/api/mail/clients/${clientId}/restore`, { at: '2020-01-01T00:00:00Z' })).status).toBe(422);
  });

  it('brings all the messages back when the server was lost', async () => {
    ms.stores.clear();
    await owner.call('POST', '/api/mail/backups', { mailbox_id: ama.id }); // was waiting when the server was lost
    expect(await queueMailRebuild(ctx.db)).toBe(2);
    expect(await q(`SELECT 1 FROM mail_jobs WHERE kind='backup' AND status='queued'`)).toHaveLength(0);
    await run();
    expect(inbox('ama@cabinet.ci').length).toBeGreaterThan(0);
    expect(inbox('compta@cabinet.ci').length).toBeGreaterThan(0);
    await backupNow(ama.id);
    // The messages have new numbers on the new server: they are not reported as missing.
    const missing = (await owner.call('GET', `/api/mail/archives/${archive}/messages?missing=1&q=Nouveau`)).body;
    expect(missing.total).toBe(0);
  });
});

describe('settings, access and retention', () => {
  it('is reserved to the customer and its mail manager', async () => {
    const urls: [string, string, any?][] = [['GET', `/api/mail/archives/${archive}`], ['GET', `/api/mail/archives/${archive}/messages`], ['POST', `/api/mail/archives/${archive}/restore`, { items: [1] }],
      ['POST', '/api/mail/backups', { mailbox_id: ama.id }], ['POST', '/api/mail/backups', { client_id: clientId }], ['POST', `/api/mail/clients/${clientId}/restore`, {}],
      ['GET', `/api/mail/clients/${clientId}/backup-settings`], ['PUT', `/api/mail/clients/${clientId}/backup-settings`, { mode: 'off' }]];
    for (const [m, u, b] of urls) {
      expect((await other.call(m, u, b)).status, `${m} ${u}`).toBe(404);
      expect((await collab.call(m, u, b)).status, `${m} ${u}`).toBe(403);
    }
    expect((await other.call('GET', '/api/mail/backups')).body.mailboxes.every((m: any) => m.address.endsWith('@voisin.ci'))).toBe(true);
    expect((await owner.call('GET', '/api/mail/backup-policy')).status).toBe(403);
    expect((await owner.call('PUT', '/api/mail/backup-policy', { enabled: false })).status).toBe(403);
    await q(`UPDATE clients SET private=true WHERE id=$1`, [clientId]);
    expect((await admin.call('GET', `/api/mail/archives/${archive}`)).status).toBe(404);
    expect((await admin.call('GET', '/api/mail/backups')).body.mailboxes.some((m: any) => m.client_id === clientId)).toBe(false);
    await q(`UPDATE clients SET private=false WHERE id=$1`, [clientId]);
  });

  it('follows the hours of the platform, of the customer, and both switches', async () => {
    const at = (h: number) => new Date(`2026-12-26T${String(h).padStart(2, '0')}:05:00Z`);
    expect((await admin.call('PUT', '/api/mail/backup-policy', { hours: [4], targetId: 999 })).status).toBe(422);
    expect((await admin.call('PUT', '/api/mail/backup-policy', { hours: [4] })).body.policy).toMatchObject({ hours: [4], enabled: true });
    expect((await owner.call('PUT', `/api/mail/clients/${clientId}/backup-settings`, { mode: 'off' })).status).toBe(403);
    await admin.call('PUT', '/api/mail/backup-policy', { clientsMayChange: true });
    expect((await owner.call('PUT', `/api/mail/clients/${clientId}/backup-settings`, { mode: 'custom', hours: [6] })).body).toMatchObject({ mode: 'custom', hours: [6] });
    expect(await scheduleMailBackups(ctx, at(3))).toBe(0);
    expect(await scheduleMailBackups(ctx, at(4))).toBe(1); // the neighbour, on the platform hours
    expect(await scheduleMailBackups(ctx, at(6))).toBe(2);
    await run();
    await owner.call('PUT', `/api/mail/clients/${clientId}/backup-settings`, { mode: 'off' });
    expect(await scheduleMailBackups(ctx, new Date('2026-12-27T06:05:00Z'))).toBe(0);
    await owner.call('PUT', `/api/mail/clients/${clientId}/backup-settings`, { mode: 'default' });
    expect(await scheduleMailBackups(ctx, new Date('2026-12-27T04:05:00Z'))).toBe(3);
    await saveBackupPolicy(ctx.db, { enabled: false });
    expect(await q(`SELECT 1 FROM mail_jobs WHERE status='queued'`)).toHaveLength(0);
    expect(await scheduleMailBackups(ctx, new Date('2026-12-28T04:05:00Z'))).toBe(0);
    await saveBackupPolicy(ctx.db, { enabled: true });
  });

  it('reports the mailboxes that are no longer saved', async () => {
    expect(await staleMailboxes(ctx.db, new Date())).toEqual([]);
    expect(await staleMailboxes(ctx.db, new Date(Date.now() + 5 * 86400_000))).toEqual(['ama@cabinet.ci', 'compta@cabinet.ci', 'kofi@voisin.ci']);
  });

  it('frees the space of old backups, never the latest one, nor the messages still kept', async () => {
    await admin.call('PUT', '/api/mail/backup-policy', { rotation: { daily: 1, weekly: 0, monthly: 0 } });
    const before = (await q(`SELECT id FROM mail_backups WHERE archive_id=$1 AND status='succeeded' ORDER BY id`, [archive])).map((b) => b.id);
    await q(`UPDATE mail_backups SET created_at=now() - interval '60 days' WHERE id = ANY($1::int[]) AND archive_id=$2`, [before, archive]);
    agent.forgotten.length = 0;
    await applyMailRetention(ctx, new Date());
    const kept = (await q(`SELECT id FROM mail_backups WHERE archive_id=$1 AND status='succeeded'`, [archive])).map((b) => b.id);
    expect(kept).toContain(before.at(-1));
    expect(kept.length).toBeLessThan(before.length);
    expect(agent.forgotten.length).toBeGreaterThanOrEqual(before.length - kept.length);
    expect(await q(`SELECT 1 FROM mail_backup_items i WHERE archive_id=$1 AND NOT EXISTS (SELECT 1 FROM mail_backups b WHERE b.archive_id=i.archive_id AND b.status='succeeded' AND b.id >= i.first_backup AND (i.last_backup IS NULL OR b.id <= i.last_backup))`, [archive])).toHaveLength(0);
    expect((await owner.call('GET', `/api/mail/archives/${archive}/messages`)).body.total).toBeGreaterThan(0);
  });

  it('forgets a deleted mailbox after its delay', async () => {
    await owner.call('DELETE', `/api/mailboxes/${ama.id}`, { confirm: 'ama@cabinet.ci' });
    const day = 86400_000, now = Date.now();
    await applyMailRetention(ctx, new Date(now));
    await applyMailRetention(ctx, new Date(now + 29 * day));
    expect(await boxOf('ama@cabinet.ci')).toBeTruthy();
    await applyMailRetention(ctx, new Date(now + 31 * day));
    expect(await boxOf('ama@cabinet.ci')).toBeUndefined();
    expect(await q(`SELECT 1 FROM mail_archives WHERE id=$1`, [archive])).toHaveLength(0);
  });

  it('does not let a destination go while it holds backups of mailboxes', async () => {
    const target = (await admin.call('POST', '/api/backup-targets', { provider: 'local', name: 'Disque' })).body;
    await admin.call('POST', '/api/mail/backups', { mailbox_id: compta.id });
    await run();
    expect((await admin.call('DELETE', `/api/backup-targets/${target.id}`)).status).toBe(409);
  });
});

describe('a mail server that restarts in the middle', () => {
  let box: any, id: number;
  const count = 6;
  beforeAll(async () => {
    const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel');
    await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), mailboxes_max: 10 });
    box = (await owner.call('POST', `/api/mail/domains/${domainId}/mailboxes`, { local: 'coupure', password: 'mot-de-passe-coupure-42', quota_mb: 512 })).body;
    for (let i = 0; i < count; i++) ms.store('coupure@cabinet.ci').add('INBOX', mail(`k${i}@b.ci`, `Message ${i}`), [], new Date(Date.UTC(2026, 5, 1 + i)));
  });

  it('still saves every message', async () => {
    const back = restartsAt('fetchRaw', 3, 4);
    try { await backupNow(box.id); } finally { back(); }
    expect(await lastJob()).toMatchObject({ kind: 'backup', status: 'succeeded' });
    const b = await boxOf('coupure@cabinet.ci');
    expect(b).toMatchObject({ messages: count, last_status: 'succeeded' });
    id = b.archive_id;
    expect((await q(`SELECT unread FROM mail_backups WHERE archive_id=$1`, [id]))[0].unread).toBe(0);
  });

  it('does not call a backup good when the server stays down', async () => {
    ms.store('coupure@cabinet.ci').add('INBOX', mail('k9@b.ci', 'Tard'), [], new Date('2026-06-20T00:00:00Z'));
    const back = restartsAt('fetchRaw', 1, 1e9);
    try { await backupNow(box.id); } finally { back(); }
    expect(await lastJob()).toMatchObject({ kind: 'backup', status: 'failed' });
    expect((await boxOf('coupure@cabinet.ci')).messages).toBe(count); // the good one is still there
  });

  it.each([['before', false], ['after', true]])('restores every message once when it stops %s storing one', async (_, afterWork) => {
    for (const m of [...inbox('coupure@cabinet.ci')]) remove('coupure@cabinet.ci', 'INBOX', m.uid);
    const last = (await q(`SELECT max(id) AS id FROM mail_backups WHERE archive_id=$1 AND status='succeeded'`, [id]))[0].id;
    const back = restartsAt('append', 3, 4, afterWork);
    try { expect((await owner.call('POST', `/api/mail/archives/${id}/restore`, { backup_id: last })).status).toBe(200); await run(); } finally { back(); }
    expect(await lastJob()).toMatchObject({ kind: 'restore', status: 'succeeded' });
    expect(inbox('coupure@cabinet.ci')).toHaveLength(count);
  });
});
