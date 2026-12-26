import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { FakeMailServer } from './mailserver.js';
import { LogMailer } from './services/mail.js';
import { analyseCpanelArchive, classify, decodeMutf7, maildirFlags, maildirFolder, messageSource, parseForwarders } from './lib/cpanel-archive.js';
import type { CpanelFetch } from './lib/cpanel-api.js';
import { MAIL_LIMITS } from './services/mailjobs.js';
import { mailboxQuota, MIGRATION_LIMITS, requeueStaleMigrations, runMailMigrationsOnce, sweepArchives } from './services/mail-migration.js';

const work = mkdtempSync(join(tmpdir(), 'navirack-migration-'));
process.env.MAIL_WORK_DIR = work;
MAIL_LIMITS.pauseMs = 0;
MIGRATION_LIMITS.keepFreeBytes = 0;

const HASH_A = '$6$abcdefgh$' + 'A'.repeat(86), HASH_B = '$6$rounds=5000$ijklmnop$' + 'b'.repeat(86);
const mail = (id: string, subject: string, eol = '\n') => ['From: Client <client@exemple.ci>', 'To: x@y.ci', `Subject: ${subject}`, 'Date: Tue, 02 Jun 2026 08:00:00 +0000', `Message-ID: <${id}>`, '', 'Bonjour,', 'Merci.', ''].join(eol);
const D1 = new Date('2026-05-02T08:30:00Z'), D2 = new Date('2026-06-11T17:45:10Z');
type F = [string, string | Buffer, Date?];
function backup(files: F[]): Promise<Buffer> {
  const p = pack();
  for (const [name, body, mtime] of files) p.entry({ name, mtime: mtime ?? D1 }, body as string);
  p.finalize();
  return new Promise((res) => { const c: Buffer[] = []; p.on('data', (x: Buffer) => c.push(x)); p.on('end', () => res(gzipSync(Buffer.concat(c)))); });
}
const B = 'backup-12.24.2026_10-00-00_kone';
const files = (extra: F[] = []): F[] => [
  [`${B}/version`, 'pkgacct version: 10'],
  [`${B}/homedir/public_html/index.php`, '<?php echo 1;'],
  [`${B}/homedir/public_html/mail/boutique.ci/ama/cur/1.x:2,S`, mail('site-file', 'Fichier du site')],
  [`${B}/homedir/mail/cur/1600000000.M1.h:2,S`, mail('cron', 'Cron')],
  [`${B}/homedir/mail/boutique.ci/ama/cur/1700000001.M1P1.srv,S=180,W=190:2,RS`, mail('in-1', 'Devis'), D1],
  [`${B}/homedir/mail/boutique.ci/ama/new/1700000002.M1P1.srv`, mail('in-2', 'Non lu'), D2],
  [`${B}/homedir/mail/boutique.ci/ama/.Sent/cur/1700000003.M1P1.srv:2,S`, mail('sent-1', 'Envoyé', '\r\n')],
  [`${B}/homedir/mail/boutique.ci/ama/.Archives.Ann&AOk-e 2024/cur/1700000004.M1P1.srv:2,FS`, gzipSync(mail('arch-1', 'Compressé'))],
  [`${B}/homedir/mail/boutique.ci/ama/.spam/cur/1700000005.M1P1.srv:2,`, mail('spam-1', 'Spam')],
  [`${B}/homedir/mail/boutique.ci/ama/dovecot.index.cache`, 'x'],
  [`${B}/homedir/mail/boutique.ci/yao/cur/1700000006.M1P1.srv:2,S`, mail('yao-1', 'Pour Yao')],
  [`${B}/homedir/mail/boutique.ci/ancien/cur/1700000007.M1P1.srv:2,S`, mail('old-1', 'Compte supprimé')],
  [`${B}/homedir/mail/atelier.ci/contact/cur/1700000008.M1P1.srv:2,S`, mail('at-1', 'Atelier')],
  [`${B}/homedir/mail/atelier.ci/gros/storage/m.1`, 'mdbox data'],
  // The accounts come after the messages on purpose: the order of a backup is not guaranteed.
  [`${B}/homedir/etc/boutique.ci/passwd`, 'ama:x:1001:1001::/home/kone/mail/boutique.ci/ama:/home/kone\nyao:x:1001:1001::/home/kone/mail/boutique.ci/yao:/home/kone\nvide:x:1001:1001::/x:/y\n'],
  [`${B}/homedir/etc/boutique.ci/shadow`, `ama:${HASH_A}:17000::::::\nyao:!${HASH_B}:17000::::::\nvide:${HASH_B}:17000::::::\n`],
  [`${B}/homedir/etc/boutique.ci/quota`, 'ama:524288000\n'],
  [`${B}/homedir/etc/atelier.ci/passwd`, 'contact:x:1:1::/a:/b\ngros:x:1:1::/a:/b\n'],
  [`${B}/homedir/etc/atelier.ci/shadow`, `contact:${HASH_B}:1::::::\ngros:${HASH_B}:1::::::\n`],
  [`${B}/va/boutique.ci`, 'info@boutique.ci: ama@boutique.ci,yao@boutique.ci\ndirection@boutique.ci: patron@gmail.com\nama@boutique.ci: ama@boutique.ci,patron@gmail.com\nabsent@boutique.ci: "|/usr/local/cpanel/bin/autorespond absent@boutique.ci /home/kone/.autorespond"\n*: ama@boutique.ci\n'],
  [`${B}/va/atelier.ci`, '*: ":fail: No Such User Here"\n'],
  ...extra,
];

const ms = new FakeMailServer();
let cpanel: CpanelFetch = async () => { throw new Error('no cPanel in this test'); };
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? JSON.parse(r.body) : r.body, text: r.body as string };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
let boutique: number, atelier: number, planId: number;
const upload = async (buf: Buffer, piece = 900) => {
  const c = await admin.call('POST', '/api/mail/migrations/upload', { filename: `${B}.tar.gz`, size: buf.length });
  expect(c.status, c.text).toBe(200);
  for (let o = 0; o < buf.length; o += piece) {
    const r = await admin.call('PUT', `/api/mail/migrations/${c.body.id}/chunk?offset=${o}`, buf.subarray(o, o + piece), { 'content-type': 'application/octet-stream' });
    expect(r.status, r.text).toBe(200);
  }
  return c.body.id as number;
};
const run = () => runMailMigrationsOnce(ctx);
const view = async (id: number) => (await admin.call('GET', `/api/mail/migrations/${id}`)).body;
const box = (a: string, folder = 'INBOX') => ms.store(a).folders.get(folder)?.messages ?? [];

beforeAll(async () => {
  process.env.MAIL_HOSTNAME = 'mail.hebergeur.test';
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, mailServer: ms,
    mailImport: { cpanelFetch: (u, i) => cpanel(u, i), cpanelPollMs: 1 } }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  planId = (await admin.call('GET', '/api/plans')).body[1].id;
  const c1 = (await admin.call('POST', '/api/clients', { name: 'Boutique', plan_id: planId, owner: { name: 'Ama', email: 'ama@perso.test' } })).body;
  const c2 = (await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: planId, owner: { name: 'Eli', email: 'eli@perso.test' } })).body;
  boutique = c1.client.id; atelier = c2.client.id;
  await owner.login('ama@perso.test', c1.initialPassword);
}, 60_000);
afterAll(async () => { await app.close(); await ctx.db.close(); await rm(work, { recursive: true, force: true }); });

describe('reading a cPanel backup', () => {
  it('recognises mail paths in the three archive layouts and nothing else', () => {
    for (const root of [`${B}/homedir/`, 'homedir/', '', './']) {
      expect(classify(`${root}mail/a.ci/bob/.Sent/cur/1.h:2,S`)).toMatchObject({ kind: 'message', domain: 'a.ci', user: 'bob', folder: { path: 'Sent', specialUse: '\\Sent' }, flags: ['\\Seen'] });
      expect(classify(`${root}etc/a.ci/shadow`)).toEqual({ kind: 'config', file: 'shadow', domain: 'a.ci' });
    }
    expect(classify(`${B}/va/a.ci`)).toEqual({ kind: 'config', file: 'forwarders', domain: 'a.ci' });
    for (const n of [`${B}/homedir/public_html/mail/a.ci/bob/cur/1`, 'mail/a.ci/bob/tmp/1', 'mail/a.ci/bob/dovecot.index', 'mail/../etc/a.ci/shadow', 'etc/shadow', 'mail/.bob@a_ci/cur/1/x']) expect(classify(n), n).toBeNull();
  });
  it('decodes folder names and flags', () => {
    expect(decodeMutf7('Envoy&AOk-s &- re&AOc-us')).toBe('Envoyés & reçus');
    expect(maildirFolder('.INBOX.Projets.2024')).toEqual({ path: 'Projets/2024', delimiter: '/' });
    expect(maildirFlags('17.M1.h,S=1:2,DFRST')).toEqual(['\\Draft', '\\Flagged', '\\Answered', '\\Seen', '\\Deleted']);
    expect(maildirFlags('17.M1.h')).toEqual([]);
  });
  it('restores CRLF line ends once, and bounds compressed messages', async () => {
    expect((await messageSource(Buffer.from('a\nb\r\n\nc'), 100)).toString()).toBe('a\r\nb\r\n\r\nc');
    expect((await messageSource(Buffer.from('\nx\n'), 100)).toString()).toBe('\r\nx\r\n');
    await expect(messageSource(gzipSync(Buffer.alloc(5_000_000)), 1000)).rejects.toThrow();
  });
  it('sorts forwarders between those recreated and those to do by hand', () => {
    const r = parseForwarders('a.ci', 'x@a.ci: bob@a.ci\ny@a.ci: z@gmail.com\n*: kone\n', new Set(['bob']));
    expect(r).toMatchObject({ catch_all: null, forwarders: [{ local: 'x', possible: true }, { local: 'y', possible: false }] });
  });
  it('gives a mailbox its cPanel size, room above what it holds, never more than the plan', () => {
    expect(mailboxQuota(500, 10 * 1048576, 2048)).toBe(500);
    expect(mailboxQuota(100, 1000 * 1048576, 2048)).toBe(1200);
    expect(mailboxQuota(null, 0, 2048)).toBe(2048);
    expect(mailboxQuota(9000, 0, 2048)).toBe(2048);
  });
  it('refuses a cut archive and an archive without mail', async () => {
    const good = await backup(files()), p = join(work, 'x.tar.gz');
    writeFileSync(p, good.subarray(0, Math.floor(good.length * 0.7)));
    await expect(analyseCpanelArchive(p)).rejects.toThrow(/coupée|cut/);
    writeFileSync(p, await backup([['public_html/index.html', 'x']]));
    await expect(analyseCpanelArchive(p)).rejects.toThrow(/Aucune boîte|No mailbox/);
    writeFileSync(p, 'not an archive');
    await expect(analyseCpanelArchive(p)).rejects.toThrow();
  });
});

describe('migration', () => {
  let mig: number;
  const choice = (over: any[] = []) => ({ domains: [
    { domain: 'boutique.ci', client_id: boutique, mailboxes: ['ama', 'yao', 'vide'], forwarders: true, catch_all: true },
    { domain: 'atelier.ci', client_id: atelier, mailboxes: ['contact'], forwarders: true, catch_all: true }, ...over] });

  it('is for the team only', async () => {
    for (const [m, u] of [['GET', ''], ['POST', '/upload'], ['POST', '/cpanel'], ['GET', '/1'], ['PUT', '/1/chunk?offset=0'], ['POST', '/1/start'], ['POST', '/1/cancel'], ['DELETE', '/1']]) {
      expect((await owner.call(m, `/api/mail/migrations${u}`, m === 'PUT' ? Buffer.from('x') : undefined, m === 'PUT' ? { 'content-type': 'application/octet-stream' } : {})).status, `${m} ${u}`).toBe(403);
    }
  });

  it('receives the backup in pieces: wrong position and oversize pieces are refused, the upload resumes', async () => {
    const buf = await backup(files());
    const c = (await admin.call('POST', '/api/mail/migrations/upload', { filename: 'b.tar.gz', size: buf.length })).body;
    const put = (o: number, b: Buffer) => admin.call('PUT', `/api/mail/migrations/${c.id}/chunk?offset=${o}`, b, { 'content-type': 'application/octet-stream' });
    expect((await put(0, buf.subarray(0, 500))).body).toEqual({ received: 500, complete: false });
    expect((await put(0, buf.subarray(0, 500))).status).toBe(409);
    expect((await view(c.id)).received).toBe(500);
    expect((await put(500, Buffer.concat([buf.subarray(500), Buffer.from('too much')]))).status).toBe(413);
    expect((await put(500, buf.subarray(500))).body.complete).toBe(true);
    const file = (await ctx.db.query(`SELECT file FROM mail_migrations WHERE id=$1`, [c.id])).rows[0].file;
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(createHash('sha256').update(buf).digest('hex'));
    await run();
    mig = c.id;
  });

  it('shows what the backup holds, without the password hashes', async () => {
    const r = await admin.call('GET', `/api/mail/migrations/${mig}`);
    expect(r.body.status, r.text).toBe('ready');
    const [at, bo] = r.body.analysis.domains;
    expect(at).toMatchObject({ domain: 'atelier.ci', catch_all: null });
    expect(at.mailboxes.find((m: any) => m.user === 'gros').mdbox).toBe(true);
    expect(bo).toMatchObject({ domain: 'boutique.ci', catch_all: 'ama' });
    expect(bo.mailboxes.map((m: any) => [m.user, m.messages, m.password, m.account])).toEqual([['ama', 5, true, true], ['ancien', 1, false, false], ['vide', 0, true, true], ['yao', 1, false, true]]);
    expect(bo.mailboxes[0].quota_mb).toBe(500);
    expect(r.body.analysis.account_messages).toBe(1);
    expect(r.text).not.toContain('$6$');
    expect(r.text).not.toContain(work);
    expect(JSON.stringify((await ctx.db.query(`SELECT * FROM mail_migrations WHERE id=$1`, [mig])).rows)).not.toContain('AAAAAAAA');
  });

  it('checks the choices before starting: mdbox, plan, owner of the domain', async () => {
    const start = (b: unknown) => admin.call('POST', `/api/mail/migrations/${mig}/start`, b);
    expect((await start({ domains: [{ domain: 'atelier.ci', client_id: atelier, mailboxes: ['gros'] }] })).text).toContain('mdbox');
    expect((await start({ domains: [{ domain: 'inconnu.ci', client_id: atelier, mailboxes: [] }] })).status).toBe(422);
    await ctx.db.query(`UPDATE plans SET mailboxes_max=2 WHERE id=$1`, [planId]);
    expect((await start(choice())).status).toBe(422);
    await ctx.db.query(`UPDATE plans SET mailboxes_max=10 WHERE id=$1`, [planId]);
    expect((await ctx.db.query(`SELECT 1 FROM mail_domains`)).rows.length).toBe(0);
  });

  it('moves each domain to its customer: folders, state, dates, passwords, forwarders, catch-all', async () => {
    expect((await admin.call('POST', `/api/mail/migrations/${mig}/start`, choice())).status).toBe(200);
    await run();
    const r = await view(mig);
    expect(r.status, r.error).toBe('done');
    expect(r.report).toMatchObject({ messages: 7, skipped: 0, errors: [] });
    const rows = (await ctx.db.query(`SELECT m.address, m.password_hash, m.quota_mb, d.client_id FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id ORDER BY address`)).rows;
    expect(rows.map((x: any) => [x.address, x.client_id])).toEqual([['ama@boutique.ci', boutique], ['contact@atelier.ci', atelier], ['vide@boutique.ci', boutique], ['yao@boutique.ci', boutique]]);
    expect(rows[0]).toMatchObject({ password_hash: HASH_A, quota_mb: 500 });
    // A suspended sign-in stays closed: its hash is not taken, a random password is set.
    expect(rows[3].password_hash).toMatch(/^\$argon2/);
    expect(r.report.mailboxes.find((m: any) => m.address === 'yao@boutique.ci').password).toBe('to_set');
    const inbox = box('ama@boutique.ci');
    expect(inbox.map((m) => [m.flags, m.date.toISOString()])).toEqual([[['\\Answered', '\\Seen'], D1.toISOString()], [[], D2.toISOString()]]);
    expect(inbox[0].raw.toString()).toBe(mail('in-1', 'Devis', '\r\n'));
    expect(box('ama@boutique.ci', 'Sent')).toHaveLength(1);
    expect(box('ama@boutique.ci', 'Junk')).toHaveLength(1);
    expect(box('ama@boutique.ci', 'Archives/Année 2024')[0].raw.toString()).toContain('Compressé');
    const al = (await ctx.db.query(`SELECT address, cardinality(mailbox_ids) AS n FROM mail_aliases`)).rows;
    expect(al).toEqual([{ address: 'info@boutique.ci', n: 2 }]);
    expect(r.report.forwarders.filter((f: any) => !f.done).map((f: any) => f.address)).toEqual(['direction@boutique.ci', 'ama@boutique.ci', 'absent@boutique.ci']);
    expect(ms.domains.get('boutique.ci')?.catchAll).toBe('ama@boutique.ci');
  });

  it('a later backup only adds the new messages and leaves passwords alone', async () => {
    await ctx.db.query(`UPDATE mailboxes SET password_hash='changed-here' WHERE address='ama@boutique.ci'`);
    const second = await upload(await backup(files([[`${B}/homedir/mail/boutique.ci/ama/new/1800000001.M1P1.srv`, mail('late-1', 'Arrivé après')]])));
    await run();
    await admin.call('POST', `/api/mail/migrations/${second}/start`, choice());
    await run();
    const r = await view(second);
    expect(r.report).toMatchObject({ messages: 1, skipped: 7 });
    expect(box('ama@boutique.ci')).toHaveLength(3);
    expect((await ctx.db.query(`SELECT password_hash FROM mailboxes WHERE address='ama@boutique.ci'`)).rows[0].password_hash).toBe('changed-here');
    // The domain cannot be handed to someone else by a second migration.
    const steal = await admin.call('POST', `/api/mail/migrations/${second}/start`, { domains: [{ domain: 'boutique.ci', client_id: atelier, mailboxes: ['ama'] }] });
    expect(steal.status).toBe(409);
    expect((await admin.call('DELETE', `/api/mail/migrations/${second}`)).status).toBe(200);
    expect(box('ama@boutique.ci')).toHaveLength(3);
  });

  it('survives a dropped connection, and stops when the mail server refuses everything', async () => {
    const real = ms.openMailbox.bind(ms);
    const many: F[] = Array.from({ length: 30 }, (_, i) => [`mail/reprise.ci/bob/cur/${1700000000 + i}.M.h:2,S`, mail(`r-${i}`, `n ${i}`)]);
    const id = await upload(await backup([...many, ['etc/reprise.ci/shadow', `bob:${HASH_A}:1::::::\n`]]));
    await run();
    const body = { domains: [{ domain: 'reprise.ci', client_id: boutique, mailboxes: ['bob'] }] };
    const wait = MIGRATION_LIMITS.serverWaitMs;
    MIGRATION_LIMITS.serverWaitMs = 100;
    ms.openMailbox = async () => { throw new Error('connection refused'); };
    await admin.call('POST', `/api/mail/migrations/${id}/start`, body);
    await run();
    MIGRATION_LIMITS.serverWaitMs = wait;
    let r = await view(id);
    expect(r.status).toBe('failed');
    expect(r.archive).toBe(true);
    let n = 0;
    ms.openMailbox = async (a: string) => { const s = await real(a); const ap = s.append.bind(s); s.append = async (...x) => { if (++n === 10) throw new Error('socket closed'); return ap(...x); }; return s; };
    await admin.call('POST', `/api/mail/migrations/${id}/start`, body);
    await run();
    ms.openMailbox = real;
    r = await view(id);
    expect(r).toMatchObject({ status: 'done', report: { messages: 30, errors: [] } });
    expect(box('bob@reprise.ci')).toHaveLength(30);
  }, 30_000);

  it('waits for a mail server that restarts, without losing a message; gives up when it stays away', async () => {
    const many: F[] = Array.from({ length: 5 }, (_, i) => [`mail/attente.ci/bob/cur/${1700000000 + i}.M.h:2,S`, mail(`w-${i}`, `n ${i}`)]);
    const id = await upload(await backup(many));
    await run();
    const body = { domains: [{ domain: 'attente.ci', client_id: atelier, mailboxes: ['bob'] }] };
    const real = { open: ms.openMailbox.bind(ms), ping: ms.ping.bind(ms), wait: MIGRATION_LIMITS.serverWaitMs };
    let pings = 0;
    MIGRATION_LIMITS.serverWaitMs = 200;
    try {
      // Ready according to its health check two rounds before it accepts connections, like Stalwart.
      ms.openMailbox = async (a: string) => { if (pings < 5) throw new Error('fetch failed'); return real.open(a); };
      ms.ping = async () => ({ ok: ++pings >= 3, detail: 'down' });
      await admin.call('POST', `/api/mail/migrations/${id}/start`, body);
      await run();
      expect(await view(id)).toMatchObject({ status: 'done', report: { messages: 5, errors: [] } });
      ms.openMailbox = async () => { throw new Error('fetch failed'); };
      ms.ping = async () => ({ ok: false, detail: 'down' });
      await admin.call('POST', `/api/mail/migrations/${id}/start`, body);
      await run();
      const r = await view(id);
      expect(r).toMatchObject({ status: 'failed', archive: true });
      expect(r.error).toContain('down');
    } finally { ms.openMailbox = real.open; ms.ping = real.ping; MIGRATION_LIMITS.serverWaitMs = real.wait; }
  });

  it('an import cancelled then started again at once runs again', async () => {
    const id = await upload(await backup([['mail/vite.ci/bob/cur/1700000000.M.h:2,S', mail('v-1', 'Vite')], ['etc/vite.ci/shadow', `bob:${HASH_A}:1::::::\n`]]));
    await run();
    const body = { domains: [{ domain: 'vite.ci', client_id: atelier, mailboxes: ['bob'] }] };
    const real = ms.openMailbox.bind(ms);
    ms.openMailbox = async (a: string) => {
      ms.openMailbox = real;
      expect((await admin.call('POST', `/api/mail/migrations/${id}/cancel`)).status).toBe(200);
      expect((await admin.call('POST', `/api/mail/migrations/${id}/start`, body)).status).toBe(200);
      return real(a);
    };
    await admin.call('POST', `/api/mail/migrations/${id}/start`, body);
    await run();
    expect((await view(id)).status).toBe('queued');
    await run();
    expect(await view(id)).toMatchObject({ status: 'done', report: { skipped: 1, errors: [] } });
    expect(box('bob@vite.ci')).toHaveLength(1);
  });

  it('a step cut by a restart starts again; week-old backups and secrets are erased', async () => {
    const id = await upload(await backup(files()));
    await ctx.db.query(`UPDATE mail_migrations SET status='running', heartbeat_at=now() - interval '10 minutes' WHERE id=$1`, [id]);
    await requeueStaleMigrations(ctx);
    await run();
    expect((await view(id)).status).toBe('ready');
    const file = (await ctx.db.query(`UPDATE mail_migrations SET heartbeat_at=now() - interval '8 days' WHERE id=$1 RETURNING file`, [id])).rows[0].file;
    await sweepArchives(ctx, true);
    expect(existsSync(file)).toBe(false);
    expect((await ctx.db.query(`SELECT file, secret_enc FROM mail_migrations WHERE id=$1`, [id])).rows[0]).toEqual({ file: null, secret_enc: null });
    expect((await admin.call('POST', `/api/mail/migrations/${id}/start`, choice())).status).toBe(410);
  });
});

describe('link with a cPanel account', () => {
  const TOKEN = 'JETON-TRES-SECRET-42';
  let archive: Buffer, asked = 0, looks = 0, html = false;
  const seen: string[] = [];
  const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  beforeAll(async () => {
    archive = await backup(files());
    cpanel = async (url, init) => {
      const u = new URL(url);
      seen.push(u.pathname);
      expect(u.origin).toBe('https://cpanel.ancien.test:2083');
      if (init.headers?.authorization !== `cpanel kone:${TOKEN}`) return new Response('no', { status: 401 });
      if (u.pathname === '/execute/Email/list_pops') return json({ status: 1, data: [{ email: 'kone' }, { email: 'ama@boutique.ci' }] });
      if (u.pathname === '/execute/Variables/get_user_information') return json({ status: 1, data: { home: '/home/kone' } });
      if (u.pathname === '/execute/Backup/fullbackup_to_homedir') { asked++; return json({ status: 1, data: { pid: '12' } }); }
      if (u.pathname === '/json-api/cpanel') {
        const old = { file: 'backup-1.1.2020_kone.tar.gz', status: 'complete', time: 1 };
        return json({ cpanelresult: { data: !asked ? [old] : [old, { file: `${B}.tar.gz`, status: ++looks < 3 ? 'inprogress' : 'complete', time: 2 }] } });
      }
      if (u.pathname === '/download') {
        expect(u.searchParams.get('file')).toBe(`/home/kone/${B}.tar.gz`);
        return html ? new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }) : new Response(new Uint8Array(archive), { headers: { 'content-type': 'application/x-gzip', 'content-length': String(archive.length) } });
      }
      return new Response('?', { status: 404 });
    };
  });
  const link = (secret = TOKEN) => admin.call('POST', '/api/mail/migrations/cpanel', { host: 'https://CPANEL.ancien.test:2083/', user: 'kone', auth: 'token', secret });

  it('refuses a wrong token at once, without repeating it', async () => {
    const r = await link('faux-jeton-9999');
    expect(r.status).toBe(422);
    expect(r.text).not.toContain('faux-jeton-9999');
    expect(asked).toBe(0);
  });
  it('makes the backup, waits for it, downloads it and reads it; the token is erased', async () => {
    const r = await link();
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain(TOKEN);
    await run();
    const m = await view(r.body.id);
    expect(m.status, m.error).toBe('ready');
    expect(m.analysis.domains).toHaveLength(2);
    expect(asked).toBe(1);
    expect(seen.some((p) => /delete|trash|unlink/i.test(p))).toBe(false);
    const { decryptSecret } = await import('./lib/core.js');
    expect(decryptSecret(ctx.cfg.appKey, (await ctx.db.query(`SELECT secret_enc FROM mail_migrations WHERE id=$1`, [m.id])).rows[0].secret_enc)).not.toContain(TOKEN);
  });
  it('says what to do when the host does not allow the download, and leaves no file behind', async () => {
    html = true; asked = 0; looks = 0;
    const before = (await readdir(join(work, 'migrations'))).length;
    const r = await link();
    await run();
    const m = await view(r.body.id);
    expect(m.status).toBe('failed');
    expect(m.error).toContain(`${B}.tar.gz`);
    expect((await readdir(join(work, 'migrations'))).length).toBe(before);
    expect((await ctx.db.query(`SELECT secret_enc FROM mail_migrations WHERE id=$1`, [m.id])).rows[0].secret_enc).toBeNull();
  });
});
