/** Bringing mailboxes from another panel, over HTTP between two real panels; the mail servers are in memory. */
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptSecret } from './lib/core.js';
import { MemoryMailboxSession } from './lib/mailstore.js';
import type { FakeMailServer } from './mailserver.js';
import { seed } from './seed.js';
import { buildApp } from './server.js';
import { hashPassword } from './services/auth.js';
import { currentStep, totp } from './services/automation.js';
import { LogMailer } from './services/mail.js';
import { runMailJobsOnce } from './services/mailjobs.js';
import { ASK_AGAIN, MAIL_MOVE, runMailMoves, unpack } from './services/server-move-mail.js';
import { parseCode } from './services/server-move.js';

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const SECRET = 'JBSWY3DPEHPK3PXP', HOUR = 3600_000;

async function panel() {
  const port = await freePort();
  const { app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false, publicUrl: `http://127.0.0.1:${port}` }, mailer: new LogMailer(), pollMs: 0 });
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await app.listen({ port, host: '127.0.0.1' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' } });
  const cookie = [r.headers['set-cookie']].flat().filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
  const admin = async (method: string, url: string, payload?: unknown) => {
    const x = await app.inject({ method: method as 'GET', url, payload: payload as object, headers: { cookie } });
    return { status: x.statusCode, body: x.body ? JSON.parse(x.body) : null };
  };
  const one = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows[0];
  return { app, ctx, ms: ctx.mailServer as FakeMailServer, admin, one };
}
type Panel = Awaited<ReturnType<typeof panel>>;
let old: Panel, fresh: Panel, moveId: number, domainId: number, hidden: number, hash: string, mx = 'mail.ancien.ci';
let dnsDown = false;
const resolver = { resolveMx: async () => { if (dnsDown) throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); return [{ exchange: mx }]; }, resolve4: async () => ['192.0.2.1'] };
const msg = (id: string, body = 'Bonjour') => `Message-ID: <${id}@exemple.ci>\r\nFrom: a@b.ci\r\nSubject: ${id}\r\nDate: Mon, 01 Dec 2025 10:00:00 +0000\r\n\r\n${body}\r\n`;

const at = (ms: number) => new Date(Date.now() + ms);
/** One look at the old server: the step of the domains, then every job it asked for. */
async function look(now = at(0)) {
  await runMailMoves(fresh.ctx, now);
  while (await runMailJobsOnce(fresh.ctx));
}
/** The same, while the old server cannot be reached. */
async function cut(work: () => Promise<void>) {
  const { url } = await fresh.one(`SELECT url FROM moves WHERE id=$1`, [moveId]);
  await fresh.ctx.db.query(`UPDATE moves SET url='http://127.0.0.1:9' WHERE id=$1`, [moveId]);
  await work();
  await fresh.ctx.db.query(`UPDATE moves SET url=$2 WHERE id=$1`, [moveId, url]);
}
const bodies = (p: Panel, address: string, folder = 'INBOX') => p.ms.store(address).folder(folder).messages.map((m) => /Subject: (.*)\r/.exec(m.raw.toString())![1]);
const page = async () => (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.mail;
const itemOf = async (domain = 'exemple.ci') => (await page()).domains.find((d: any) => d.domain === domain).item;

async function mailDomain(p: Panel, clientId: number, domain: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return (await p.one(`INSERT INTO mail_domains (client_id, domain, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,$2,'gsm',$3,$4) RETURNING id`,
    [clientId, domain, publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), encryptSecret(p.ctx.cfg.appKey, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())])).id as number;
}
const mailbox = async (address: string, domain: number, more: Record<string, unknown> = {}) =>
  (await old.one(`INSERT INTO mailboxes (domain_id, address, display_name, password_hash, quota_mb, active, filters) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [domain, address, more.name ?? '', more.hash ?? hash, more.quota ?? 2000, more.active ?? true, JSON.stringify(more.filters ?? [])])).id as number;

beforeAll(async () => {
  vi.stubEnv('MAIL_HOSTNAME', 'mail.nouveau.ci');
  ASK_AGAIN.ms = 1; MAIL_MOVE.resolver = resolver;
  [old, fresh] = [await panel(), await panel()];
  hash = await hashPassword('un-mot-de-passe-42');
  const plan = (await old.admin('GET', '/api/plans')).body[1];
  const c = (await old.admin('POST', '/api/clients', { name: 'Atelier Ama', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } })).body.client;
  const p = (await old.admin('POST', '/api/clients', { name: 'Cabinet Discret', plan_id: plan.id, private: true, owner: { name: 'Eve', email: 'eve@discret.test' } })).body.client;
  domainId = await mailDomain(old, c.id, 'exemple.ci');
  hidden = await mailDomain(old, p.id, 'discret.ci');
  await old.one(`INSERT INTO mailboxes (domain_id, address, password_hash, quota_mb) VALUES ($1,'eve@discret.ci',$2,100) RETURNING id`, [hidden, hash]);
  const awa = await mailbox('awa@exemple.ci', domainId, { name: 'Awa', filters: [{ field: 'from', contains: 'banque', action: 'move', folder: 'Banque' }] });
  const koffi = await mailbox('koffi@exemple.ci', domainId, { active: false });
  await old.one(`INSERT INTO mail_aliases (domain_id, address, mailbox_ids) VALUES ($1,'contact@exemple.ci',$2) RETURNING id`, [domainId, [awa, koffi]]);
  await old.ctx.db.query(`UPDATE mail_domains SET catch_all='awa@exemple.ci' WHERE id=$1`, [domainId]);
  const store = old.ms.store('awa@exemple.ci');
  for (let i = 1; i <= 5; i++) store.add('INBOX', msg(`m${i}`), i < 3 ? ['\\Seen'] : [], new Date('2025-12-01T10:00:00Z'));
  store.add('Sent', msg('envoi'), ['\\Seen']);
  store.add('Clients/Boutique', msg('commande'), ['\\Flagged']);
  old.ms.store('koffi@exemple.ci').add('INBOX', msg('k1'));

  await old.ctx.db.query(`UPDATE users SET totp_secret=$1, totp_confirmed=TRUE WHERE email='admin@navirack.test'`, [SECRET]);
  const code = (await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) })).body.code;
  expect(parseCode(code).url).toContain('127.0.0.1');
  moveId = (await fresh.admin('POST', '/api/server-moves', { code })).body.id;
}, 120_000);
afterAll(async () => { vi.unstubAllEnvs(); for (const p of [old, fresh]) { await p.app.close(); await p.ctx.db.close(); } });

describe('mailboxes brought from another Navirack', () => {
  it('shows the mail domains, without those of private customers', async () => {
    const m = await page();
    expect(m.ready).toBe(true);
    expect(m.domains).toMatchObject([{ domain: 'exemple.ci', mailboxes: 2, blocker: null, item: null }]);
    expect((await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.others.mailboxes).toBe(1);
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [hidden] })).status).toBe(422);
  });

  it('creates the customer, the domain with its key, the mailboxes with their passwords, and copies the messages', async () => {
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [domainId] })).body).toEqual({ queued: 1 });
    await look();
    const d = await fresh.one(`SELECT d.*, c.name AS client FROM mail_domains d JOIN clients c ON c.id=d.client_id WHERE domain='exemple.ci'`);
    const was = await old.one(`SELECT * FROM mail_domains WHERE id=$1`, [domainId]);
    expect(d).toMatchObject({ client: 'Atelier Ama', dkim_selector: 'gsm', dkim_public: was.dkim_public, catch_all: 'awa@exemple.ci' });
    expect(fresh.ms.domains.get('exemple.ci')).toMatchObject({ selector: 'gsm', catchAll: 'awa@exemple.ci' });
    expect(await fresh.one(`SELECT display_name, password_hash, quota_mb, active FROM mailboxes WHERE address='awa@exemple.ci'`)).toEqual({ display_name: 'Awa', password_hash: hash, quota_mb: 2000, active: true });
    expect(fresh.ms.sieve.get('awa@exemple.ci')).toContain('banque');
    expect(bodies(fresh, 'awa@exemple.ci')).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    const copied = fresh.ms.store('awa@exemple.ci').folder('INBOX').messages;
    expect(copied.map((m) => m.flags.length)).toEqual([1, 1, 0, 0, 0]);
    expect(copied[0].date.toISOString()).toBe('2025-12-01T10:00:00.000Z');
    expect(bodies(fresh, 'awa@exemple.ci', 'Sent')).toEqual(['envoi']);
    expect(bodies(fresh, 'awa@exemple.ci', 'Clients/Boutique')).toEqual(['commande']);
    expect(bodies(fresh, 'koffi@exemple.ci')).toEqual(['k1']);
    expect((await fresh.one(`SELECT cardinality(mailbox_ids) AS n FROM mail_aliases WHERE address='contact@exemple.ci'`)).n).toBe(2);
    expect((await fresh.one(`SELECT count(*)::int AS n FROM users WHERE email='ama@atelier.test'`)).n).toBe(1);
    expect(await itemOf()).toMatchObject({ status: 'following', messages: 8, left: [], mx_since: null });
  });

  it('suspends here, as soon as it is copied, a mailbox suspended there', async () => {
    expect(await fresh.one(`SELECT active, password_hash FROM mailboxes WHERE address='koffi@exemple.ci'`)).toEqual({ active: false, password_hash: hash });
  });

  it('then brings only what is new: what was read, moved or deleted here is left alone', async () => {
    const here = fresh.ms.store('awa@exemple.ci');
    here.folder('INBOX').messages.splice(0, 2);
    old.ms.store('awa@exemple.ci').add('INBOX', msg('m6'));
    await old.ctx.db.query(`UPDATE mailboxes SET password_hash=$1 WHERE address='awa@exemple.ci'`, [await hashPassword('un-autre-secret-43')]);
    await look(); // not due yet
    expect(bodies(fresh, 'awa@exemple.ci')).toEqual(['m3', 'm4', 'm5']);
    await look(at(HOUR * 1.1));
    expect(bodies(fresh, 'awa@exemple.ci')).toEqual(['m3', 'm4', 'm5', 'm6']);
    expect((await fresh.one(`SELECT password_hash FROM mailboxes WHERE address='awa@exemple.ci'`)).password_hash).not.toBe(hash);
    expect((await fresh.one(`SELECT count(*)::int AS n FROM mail_jobs WHERE kind='move'`)).n).toBe(2);
  });

  it('brings once the messages of a mailing list, which each of its members sees', async () => {
    const list = 'Shared Folders/contact@exemple.ci/INBOX', shared = { old: old.ms.store('koffi@exemple.ci').folder(list), here: fresh.ms.store('koffi@exemple.ci').folder(list) };
    old.ms.store('awa@exemple.ci').folders.set(list, shared.old);
    fresh.ms.store('awa@exemple.ci').folders.set(list, shared.here);
    old.ms.store('awa@exemple.ci').add('Shared Folders/inconnue@exemple.ci/INBOX', msg('autre'));
    old.ms.store('awa@exemple.ci').add(list, msg('l1'));
    await look(at(HOUR * 1.8));
    await look(at(HOUR * 2.1));
    old.ms.store('awa@exemple.ci').add(list, msg('l2'));
    await look(at(HOUR * 2.9));
    expect(bodies(fresh, 'koffi@exemple.ci', list)).toEqual(['l1', 'l2']);
    expect(fresh.ms.store('awa@exemple.ci').folders.has('Shared Folders/inconnue@exemple.ci/INBOX')).toBe(false);
    expect((await itemOf()).left).toMatchObject([{ address: 'awa@exemple.ci', count: 1 }]);
    old.ms.store('awa@exemple.ci').folders.delete('Shared Folders/inconnue@exemple.ci/INBOX');
  });

  it('goes on after a cut in the middle, without a message twice; one that cannot be read is asked again', async () => {
    const store = old.ms.store('awa@exemple.ci');
    for (let i = 7; i <= 12; i++) store.add('INBOX', msg(`m${i}`));
    const open = old.ms.openMailbox.bind(old.ms);
    // The connections left open by the last look are closed first.
    const { closeIdleMailboxes } = await import('./services/server-move-mail.js');
    closeIdleMailboxes();
    old.ms.openMailbox = async (a: string) => new MemoryMailboxSession(old.ms.store(a), { failOn: (_f, uid) => uid === 8 });
    const count = MAIL_MOVE.batchCount;
    MAIL_MOVE.batchCount = 1;
    // The mail server here refuses the tenth message, then goes away: the job stops there.
    const append = MemoryMailboxSession.prototype.append;
    MemoryMailboxSession.prototype.append = async function (f, raw, ...x) { if (raw.includes('<m10@')) { fresh.ms.ping = async () => ({ ok: false }); throw new Error('ECONNRESET'); } return append.call(this, f, raw, ...x); };
    const wait = (await import('./services/mail-backup.js')).MAIL_WAIT, before = { ...wait };
    Object.assign(wait, { everyMs: 1, totalMs: 20 });
    await look(at(HOUR * 4));
    expect(await itemOf()).toMatchObject({ status: 'following', stopped: [{ address: 'awa@exemple.ci' }] });
    expect(bodies(fresh, 'awa@exemple.ci')).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm9']);
    MemoryMailboxSession.prototype.append = append;
    Object.assign(wait, before);
    fresh.ms.ping = async () => ({ ok: true, detail: 'simulation' });
    await look(at(HOUR * 5));
    expect(bodies(fresh, 'awa@exemple.ci')).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm9', 'm10', 'm11', 'm12']);
    expect((await itemOf()).left).toMatchObject([{ address: 'awa@exemple.ci', count: 1 }]);
    old.ms.openMailbox = open; closeIdleMailboxes();
    MAIL_MOVE.batchCount = count;
    await look(at(HOUR * 7));
    expect(bodies(fresh, 'awa@exemple.ci').filter((x) => x === 'm8')).toHaveLength(1);
    expect((await itemOf()).left).toEqual([]);
  });

  it('stops by itself once the DNS has led here for two days, and no longer touches the settings in between', async () => {
    mx = 'mail.nouveau.ci';
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/close`)).status).toBe(409);
    await look(at(HOUR * 9));
    expect((await itemOf()).mx_since).not.toBeNull();
    const mine = await hashPassword('choisi-ici-44');
    await fresh.ctx.db.query(`UPDATE mailboxes SET password_hash=$1 WHERE address='awa@exemple.ci'`, [mine]);
    await old.ctx.db.query(`UPDATE mailboxes SET password_hash=$1, display_name='Autre' WHERE address='awa@exemple.ci'`, [hash]);
    old.ms.store('awa@exemple.ci').add('INBOX', msg('tardif'));
    await look(at(HOUR * 60));
    expect(bodies(fresh, 'awa@exemple.ci')).toContain('tardif');
    expect((await fresh.one(`SELECT password_hash, display_name FROM mailboxes WHERE address='awa@exemple.ci'`))).toEqual({ password_hash: mine, display_name: 'Awa' });
    expect((await itemOf()).status).toBe('done');
  });

  it('takes a domain whose DNS already leads here: lists, catch-all, suspended mailbox, equal messages, a message too large', async () => {
    const c = await old.one(`SELECT client_id FROM mail_domains WHERE id=$1`, [domainId]);
    const second = await mailDomain(old, c.client_id, 'second.ci');
    const a1 = await mailbox('a@second.ci', second), b1 = await mailbox('b@second.ci', second, { active: false });
    await mailbox('c@second.ci', second);
    await old.ctx.db.query(`UPDATE mail_domains SET catch_all='a@second.ci' WHERE id=$1`, [second]);
    await old.one(`INSERT INTO mail_aliases (domain_id, address, mailbox_ids) VALUES ($1,'liste@second.ci',$2) RETURNING id`, [second, [a1, b1]]);
    const store = old.ms.store('a@second.ci'), when = new Date('2025-11-01T00:00:00Z');
    for (const x of ['un', 'de', 'un']) store.add('INBOX', `Subject: ${x}\r\n\r\nsans identifiant\r\n`, [], when);
    store.add('INBOX', msg('gros', 'x'.repeat(5000)));
    store.add('INBOX', msg('apres'));
    const { MAIL_LIMITS } = await import('./services/mailjobs.js'), max = MAIL_LIMITS.messageBytes;
    MAIL_LIMITS.messageBytes = 4000;
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [second] })).body).toEqual({ queued: 1 });
    await look();
    await look();
    expect(bodies(fresh, 'a@second.ci')).toEqual(['un', 'de', 'un', 'apres']);
    expect(await fresh.one(`SELECT catch_all FROM mail_domains WHERE domain='second.ci'`)).toEqual({ catch_all: 'a@second.ci' });
    expect((await fresh.one(`SELECT cardinality(mailbox_ids) AS n FROM mail_aliases WHERE address='liste@second.ci'`)).n).toBe(2);
    expect(await fresh.one(`SELECT active, password_hash FROM mailboxes WHERE address='b@second.ci'`)).toEqual({ active: false, password_hash: hash });
    // The message too large is still said later, and what is removed here is not put back, even if the DNS does not answer.
    await fresh.ctx.db.query(`DELETE FROM mail_aliases WHERE address='liste@second.ci'`);
    dnsDown = true;
    await look(at(HOUR * 1.1));
    dnsDown = false;
    expect(await itemOf('second.ci')).toMatchObject({ status: 'following', mx_since: expect.any(String), left: [{ address: 'a@second.ci', count: 1 }] });
    expect(await fresh.one(`SELECT 1 FROM mail_aliases WHERE address='liste@second.ci'`)).toBeUndefined();
    MAIL_LIMITS.messageBytes = max;

    // A mailbox deleted there, a job cancelled by somebody: the others go on.
    await old.ctx.db.query(`DELETE FROM mailboxes WHERE address='c@second.ci'`);
    store.add('INBOX', msg('encore'));
    await runMailMoves(fresh.ctx, at(HOUR * 2.3));
    await fresh.ctx.db.query(`UPDATE mail_jobs SET status='cancelled', finished_at=now() WHERE kind='move' AND status='queued'`);
    await look(at(HOUR * 2.3));
    expect((await itemOf('second.ci')).status).toBe('waiting');
    await look(at(HOUR * 3.5));
    expect(bodies(fresh, 'a@second.ci')).toContain('encore');
    expect(await itemOf('second.ci')).toMatchObject({ status: 'following', notes: [expect.stringContaining('c@second.ci')] });

    // Private here since: the team no longer brings anything of theirs.
    await fresh.ctx.db.query(`UPDATE clients SET private=TRUE WHERE id=(SELECT client_id FROM mail_domains WHERE domain='second.ci')`);
    await look(at(HOUR * 4.7));
    expect(await itemOf('second.ci')).toMatchObject({ status: 'failed', error: expect.stringMatching(/privé/) });
    await fresh.ctx.db.query(`UPDATE clients SET private=FALSE`);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [second] });
    await look();

    // The same domain by another import of the same server: once is enough, and what was copied is not copied again.
    await old.ctx.db.query(`UPDATE users SET totp_last_step=NULL`);
    const code = (await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) })).body.code;
    const again = (await fresh.admin('POST', '/api/server-moves', { code })).body.id;
    expect((await fresh.admin('POST', `/api/server-moves/${again}/mail`, { domains: [second] })).status).toBe(409);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail/${(await itemOf('second.ci')).id}/stop`);
    expect((await fresh.admin('POST', `/api/server-moves/${again}/mail`, { domains: [second] })).body).toEqual({ queued: 1 });
    await look();
    expect(bodies(fresh, 'a@second.ci')).toHaveLength(5);
    // Back to the first import: what the second one brought does not come twice.
    store.add('INBOX', msg('par-le-second'));
    await look(at(HOUR * 1.1));
    await fresh.admin('POST', `/api/server-moves/${again}/mail/${(await fresh.one(`SELECT id FROM move_mails WHERE move_id=$1`, [again])).id}/stop`);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [second] });
    await cut(() => look()); // the first look after it fails
    expect((await itemOf('second.ci')).status).toBe('waiting');
    await look(at(HOUR * 1.1));
    expect(bodies(fresh, 'a@second.ci')).toHaveLength(6);
    await fresh.ctx.db.query(`DELETE FROM moves WHERE id=$1`, [again]);
  });

  it('ends only with a look that starts two days after the DNS, closes what was open for its copy, and does not wait for ever for one mailbox', async () => {
    const c = await old.one(`SELECT client_id FROM mail_domains WHERE id=$1`, [domainId]);
    const d = await mailDomain(old, c.client_id, 'fin.ci');
    await mailbox('a@fin.ci', d, { filters: [{ field: 'from', contains: 'banque', action: 'move', folder: 'Banque' }] });
    await mailbox('b@fin.ci', d, { active: false });
    const gone = await mailbox('c@fin.ci', d, { active: false });
    for (const x of ['a', 'b', 'c']) old.ms.store(`${x}@fin.ci`).add('INBOX', msg(`${x}1`));
    const inHere = (address: string) => fresh.one(`SELECT active, password_hash=$2 AS own FROM mailboxes WHERE address=$1`, [address, hash]);
    const start = async () => { await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`); expect((await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [d] })).status).toBe(200); };
    const id = async () => (await itemOf('fin.ci')).id;

    // The mail server refuses the settings of one mailbox once: said, and sent again, although mail already arrives here.
    const sieve = vi.spyOn(fresh.ms, 'setSieve').mockRejectedValueOnce(new Error('503'));
    await start();
    await runMailMoves(fresh.ctx);
    expect(await itemOf('fin.ci')).toMatchObject({ status: 'copying', notes: [expect.stringContaining('503')] });
    expect(await inHere('b@fin.ci')).toEqual({ active: true, own: false });
    // Stopped before the copy: nothing stays open. Started again: open for the copy.
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail/${await id()}/stop`);
    expect(await inHere('b@fin.ci')).toEqual({ active: false, own: true });
    sieve.mockClear();
    await start();
    await runMailMoves(fresh.ctx);
    expect(sieve.mock.calls.map((x) => x[0])).toContain('a@fin.ci');
    expect(await inHere('b@fin.ci')).toEqual({ active: true, own: false });
    // One mailbox deleted there before its copy, and a pass longer than two days.
    await old.ctx.db.query(`DELETE FROM mailboxes WHERE id=$1`, [gone]);
    await fresh.ctx.db.query(`UPDATE move_mails SET mx_since=now() - interval '3 days' WHERE id=$1`, [await id()]);
    while (await runMailJobsOnce(fresh.ctx));
    expect(await itemOf('fin.ci')).toMatchObject({ status: 'following' });
    expect(await inHere('b@fin.ci')).toEqual({ active: false, own: true });
    old.ms.store('a@fin.ci').add('INBOX', msg('pendant'));

    // One mailbox keeps failing: the pass counts for the others, and what is deleted here stays deleted.
    await fresh.ctx.db.query(`UPDATE move_mails SET mx_since=now() WHERE id=$1`, [await id()]);
    await runMailMoves(fresh.ctx, at(HOUR * 1.1));
    await fresh.ctx.db.query(`UPDATE mail_jobs SET status='failed', error='panne' WHERE kind='move' AND mailbox_id=(SELECT id FROM mailboxes WHERE address='b@fin.ci')`);
    while (await runMailJobsOnce(fresh.ctx));
    expect(bodies(fresh, 'a@fin.ci')).toEqual(['a1', 'pendant']);
    expect(await inHere('c@fin.ci')).toEqual({ active: false, own: true });
    expect(await itemOf('fin.ci')).toMatchObject({ status: 'following', stopped: [{ address: 'b@fin.ci', error: 'panne' }] });
    // The domain counts its own failures apart: one cut of the old server does not end it.
    await fresh.ctx.db.query(`UPDATE move_mails SET box_tries=60, next_at=now() WHERE id=$1`, [await id()]);
    await cut(() => look(at(HOUR * 3)));
    expect((await itemOf('fin.ci')).status).toBe('waiting');
    await look(at(HOUR * 50));
    expect(await itemOf('fin.ci')).toMatchObject({ status: 'done', stopped: [] });
    // Stopped while its mailboxes are being created: nothing stays open.
    await mailbox('d@fin.ci', d, { active: false });
    vi.spyOn(fresh.ms, 'accountsChanged').mockImplementationOnce(async () => { await fresh.admin('POST', `/api/server-moves/${moveId}/mail/${await id()}/stop`); });
    await start();
    await look(at(HOUR * 50.5));
    expect(await inHere('d@fin.ci')).toEqual({ active: false, own: true });

    await start();
    await look(at(HOUR * 51));
    await fresh.ctx.db.query(`DELETE FROM mail_domains WHERE domain='fin.ci'`);
    await look(at(HOUR * 53));
    expect(await itemOf('fin.ci')).toMatchObject({ status: 'failed', error: expect.stringMatching(/supprimé de ce serveur/) });
    expect(await fresh.one(`SELECT 1 FROM mail_domains WHERE domain='fin.ci'`)).toBeUndefined();
  });

  it('creates nothing of a domain stopped meanwhile, and goes by the last start', async () => {
    const c = await old.one(`SELECT client_id FROM mail_domains WHERE id=$1`, [domainId]);
    const ids: number[] = [];
    for (const x of ['aa.ci', 'bb.ci', 'cc.ci']) {
      ids.push(await mailDomain(old, c.client_id, x));
      await mailbox(`a@${x}`, ids.at(-1)!, { active: false });
      old.ms.store(`a@${x}`).add('INBOX', msg(`a-${x}`));
    }
    const act = async (domain: string, stop: boolean) => {
      const url = `/api/server-moves/${moveId}/mail`;
      expect((stop ? await fresh.admin('POST', `${url}/${(await itemOf(domain)).id}/stop`) : await fresh.admin('POST', url, { domains: [ids[['aa.ci', 'bb.ci', 'cc.ci'].indexOf(domain)]] })).status).toBe(200);
    };
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: ids });
    // While the first one is prepared, the second is stopped; the third is stopped just before its mailboxes are created.
    const real = fresh.ms.ensureDomain.bind(fresh.ms);
    const spy = vi.spyOn(fresh.ms, 'ensureDomain').mockImplementation(async (...a) => { await act(a[0] === 'aa.ci' ? 'bb.ci' : a[0], true); return real(...a); });
    await runMailMoves(fresh.ctx);
    spy.mockRestore();
    expect((await fresh.ctx.db.query(`SELECT domain FROM mail_domains WHERE domain IN ('aa.ci','bb.ci','cc.ci')`)).rows.map((r: any) => r.domain).sort()).toEqual(['aa.ci', 'cc.ci']);
    expect((await fresh.ctx.db.query(`SELECT address FROM mailboxes WHERE address = ANY($1)`, [['a@aa.ci', 'a@bb.ci', 'a@cc.ci']])).rows).toEqual([{ address: 'a@aa.ci' }]);
    expect(await itemOf('cc.ci')).toMatchObject({ status: 'cancelled' });

    // Stopped and started again during the preparation: the second start opens the suspended mailbox for its copy.
    await act('bb.ci', false);
    vi.spyOn(fresh.ms, 'accountsChanged').mockImplementationOnce(async () => { await act('bb.ci', true); await act('bb.ci', false); });
    await runMailMoves(fresh.ctx);
    expect(await itemOf('bb.ci')).toMatchObject({ status: 'queued' });
    await look();
    expect(await itemOf('bb.ci')).toMatchObject({ status: 'following', stopped: [] });
    expect(bodies(fresh, 'a@bb.ci')).toEqual(['a-bb.ci']);
    expect(await fresh.one(`SELECT active, password_hash=$1 AS own FROM mailboxes WHERE address='a@bb.ci'`, [hash])).toEqual({ active: false, own: true });
    for (const x of ['aa.ci', 'bb.ci']) await act(x, true);
  });

  it('keeps what people changed here while the mail server refuses the settings of a mailbox', async () => {
    const was = mx;
    mx = 'mail.ancien.ci';
    const c = await old.one(`SELECT client_id FROM mail_domains WHERE id=$1`, [domainId]);
    const d = await mailDomain(old, c.client_id, 'refus.ci');
    const a = await mailbox('a@refus.ci', d, { filters: [{ field: 'from', contains: 'banque', action: 'move', folder: 'Banque' }] });
    await old.ctx.db.query(`UPDATE mail_domains SET catch_all='a@refus.ci' WHERE id=$1`, [d]);
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [d] });
    const sieve = vi.spyOn(fresh.ms, 'setSieve').mockRejectedValue(new Error('no such rule')), all = vi.spyOn(fresh.ms, 'setCatchAll').mockRejectedValue(new Error('no catch-all'));
    await look();
    expect(await itemOf('refus.ci')).toMatchObject({ status: 'following', refused: true, notes: [expect.stringContaining('no such rule'), expect.stringContaining('no catch-all')] });
    await fresh.ctx.db.query(`UPDATE mailboxes SET password_hash='changed-here', quota_mb=777 WHERE address='a@refus.ci'`);
    await look(at(HOUR * 1.1));
    const here = () => fresh.one(`SELECT password_hash, quota_mb FROM mailboxes WHERE address='a@refus.ci'`);
    expect(await here()).toEqual({ password_hash: 'changed-here', quota_mb: 777 });
    // Taken at last, with what is here; then the old server is only followed for what changes there.
    sieve.mockReset().mockResolvedValue(undefined as never); all.mockRestore();
    await look(at(HOUR * 2.3));
    expect(sieve).toHaveBeenCalledTimes(1);
    expect(await itemOf('refus.ci')).toMatchObject({ refused: false, notes: [] });
    expect(fresh.ms.domains.get('refus.ci')).toMatchObject({ catchAll: 'a@refus.ci' });
    await look(at(HOUR * 3.5));
    expect(sieve).toHaveBeenCalledTimes(1);
    expect(await here()).toEqual({ password_hash: 'changed-here', quota_mb: 777 });
    await old.ctx.db.query(`UPDATE mailboxes SET quota_mb=900 WHERE id=$1`, [a]);
    await look(at(HOUR * 4.7));
    expect(await here()).toEqual({ password_hash: hash, quota_mb: 900 });
    sieve.mockRestore();
    mx = was;
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail/${(await itemOf('refus.ci')).id}/stop`);
  });

  it('does not take, after a cut, a message already brought for one that only looks the same', async () => {
    const c = await old.one(`SELECT client_id FROM mail_domains WHERE id=$1`, [domainId]);
    const d = await mailDomain(old, c.client_id, 'coupe.ci');
    await mailbox('a@coupe.ci', d);
    const when = new Date('2025-11-01T00:00:00Z'), batch = MAIL_MOVE.batchCount;
    for (const x of ['un', 'de']) old.ms.store('a@coupe.ci').add('INBOX', `Subject: ${x}\r\n\r\nsans identifiant\r\n`, [], when);
    MAIL_MOVE.batchCount = 1;
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [d] });
    const real = MemoryMailboxSession.prototype.append;
    let n = 0;
    const refuse = vi.spyOn(MemoryMailboxSession.prototype, 'append').mockImplementation(function (this: MemoryMailboxSession, ...a: Parameters<typeof real>) { if (n++) throw Object.assign(new Error('cut')); return real.apply(this, a); });
    const ping = vi.spyOn(fresh.ms, 'ping').mockResolvedValue({ ok: false } as never);
    const wait = (await import('./services/mail-backup.js')).MAIL_WAIT, before = { ...wait };
    Object.assign(wait, { everyMs: 1, totalMs: 20 });
    await look();
    Object.assign(wait, before);
    refuse.mockRestore(); ping.mockRestore();
    expect(bodies(fresh, 'a@coupe.ci')).toEqual(['un']);
    await look(at(HOUR * 1.1));
    MAIL_MOVE.batchCount = batch;
    expect(bodies(fresh, 'a@coupe.ci')).toEqual(['un', 'de']);
    for (const x of ['coupe.ci', 'second.ci']) await fresh.admin('POST', `/api/server-moves/${moveId}/mail/${(await itemOf(x)).id}/stop`);
  });

  it('refuses a domain that is another customer\'s here, and an answer that does not hold together', async () => {
    const plan = (await fresh.admin('GET', '/api/plans')).body[0];
    const other = (await fresh.admin('POST', '/api/clients', { name: 'Autre', plan_id: plan.id })).body.client;
    await fresh.ctx.db.query(`UPDATE mail_domains SET client_id=$1`, [other.id]);
    expect((await page()).domains[0].blocker).toMatch(/autre client/);
    await fresh.admin('POST', `/api/server-moves/${moveId}/mail`, { domains: [domainId] });
    await look();
    expect(await itemOf()).toMatchObject({ status: 'failed', error: expect.stringMatching(/autre client/) });
    const head = Buffer.from(JSON.stringify([{ uid: 1, size: 5 }])), n = Buffer.alloc(4); n.writeUInt32BE(head.length);
    expect(unpack(Buffer.concat([n, head, Buffer.from('12345')]))[0].raw!.toString()).toBe('12345');
    for (const bad of ['1234', '123456']) expect(() => unpack(Buffer.concat([n, head, Buffer.from(bad)]))).toThrow();
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/close`)).status).toBe(200);
  });
});
