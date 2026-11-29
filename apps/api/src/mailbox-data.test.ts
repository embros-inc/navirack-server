import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yazl from 'yazl';
import yauzl from 'yauzl';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { FakeMailServer } from './mailserver.js';
import { LogMailer } from './services/mail.js';
import { MemoryMailboxSession, MemoryStore, type ImapSpec } from './lib/mailstore.js';
import { runMailJobsOnce } from './services/mailjobs.js';
import { buildSieve, q, scorePatterns } from './lib/sieve.js';
import { decodeWords, headerParams, splitMbox } from './lib/mailformat.js';
import { mapFolder } from './services/mailjobs.js';
import { decryptSecret } from './lib/core.js';
import { Readable } from 'node:stream';

const work = mkdtempSync(join(tmpdir(), 'gsm-mail-test-'));
process.env.MAIL_WORK_DIR = work;
process.env.MAIL_JOB_PAUSE_MS = '0';

const ms = new FakeMailServer();
const remote = new MemoryStore(false);
const connections: ImapSpec[] = [];
const mailImport = {
  connect: async (spec: ImapSpec) => { connections.push({ ...spec }); if (spec.password !== 'Mot-de-passe-distant!42') throw new Error('authentication failed'); return new MemoryMailboxSession(remote); },
  lookup: async (h: string) => (h === 'interne.test' ? ['10.0.0.8'] : h === 'imap.ancien.test' ? ['203.0.113.25'] : []),
};
const IMAP_PASSWORD = 'Mot-de-passe-distant!42';

let app: any, ctx: any;
function actor() {
  let cookie = '';
  const raw = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return r;
  };
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await raw(method, url, payload);
    return { status: r.statusCode, body: r.body && r.headers['content-type']?.includes('json') ? JSON.parse(r.body) : r.body };
  };
  return { call, raw, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor(), other = actor();
let ama: any, compta: any, archive: any;
const logs: string[] = [];

const PDF = Buffer.from('%PDF-1.4 facture factice\n' + 'x'.repeat(300));
const withAttachment = (n: number, subject: string) => [
  `From: Client <client@exemple.ci>`, `To: ama@cabinet.ci`, `Subject: ${subject}`, `Date: Mon, 0${n} Jun 2026 10:00:00 +0000`,
  `Message-ID: <att-${n}@exemple.ci>`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b1"', '',
  '--b1', 'Content-Type: text/plain; charset=utf-8', '', 'Bonjour,', 'From here on, see the invoice.', '',
  '--b1', 'Content-Type: application/pdf; name="facture.pdf"', 'Content-Disposition: attachment; filename="facture.pdf"', 'Content-Transfer-Encoding: base64', '',
  ...(PDF.toString('base64').match(/.{1,76}/g) as string[]), '--b1--', ''].join('\r\n');
const simple = (id: string, subject: string, body = 'Texte') => `From: a@b.ci\r\nTo: x@y.ci\r\nSubject: ${subject}\r\nDate: Tue, 02 Jun 2026 08:00:00 +0000\r\nMessage-ID: <${id}>\r\n\r\n${body}\r\n`;

async function zipEntries(buf: Buffer): Promise<Map<string, Buffer>> {
  const z = await new Promise<yauzl.ZipFile>((res, rej) => yauzl.fromBuffer(buf, { lazyEntries: true }, (e, zf) => (e ? rej(e) : res(zf!))));
  const out = new Map<string, Buffer>();
  await new Promise<void>((resolve, reject) => {
    z.on('end', resolve); z.on('error', reject);
    z.on('entry', (en: yauzl.Entry) => z.openReadStream(en, (e, s) => {
      if (e) return reject(e);
      const parts: Buffer[] = []; s!.on('data', (c) => parts.push(c)); s!.on('end', () => { out.set(en.fileName, Buffer.concat(parts)); z.readEntry(); });
    }));
    z.readEntry();
  });
  return out;
}
const makeZip = (files: Record<string, string>) => new Promise<Buffer>((resolve) => {
  const z = new yazl.ZipFile();
  for (const [n, c] of Object.entries(files)) z.addBuffer(Buffer.from(c), n);
  const parts: Buffer[] = []; z.outputStream.on('data', (c: Buffer) => parts.push(c)); z.outputStream.on('end', () => resolve(Buffer.concat(parts)));
  z.end();
});
const run = async () => { for (let i = 0; i < 10 && (await runMailJobsOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  for (const k of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
  process.env.MAIL_HOSTNAME = 'mail.hebergeur.test';
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, mailServer: ms, mailImport,
    mailResolver: { resolveTxt: async () => { throw new Error('ENODATA'); }, resolveMx: async () => { throw new Error('ENODATA'); } } }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel');
  await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), mailboxes_max: 5, mailbox_quota_mb: 1024 });
  const c = await admin.call('POST', '/api/clients', { name: 'Cabinet', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@cabinet.test' } });
  await owner.login('awa@cabinet.test', c.body.initialPassword);
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@cabinet.test', client_role: 'collaborator' });
  await collab.login('yao@cabinet.test', col.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Voisin', plan_id: plan.id, owner: { name: 'Kofi', email: 'k@voisin.test' } });
  await other.login('k@voisin.test', o.body.initialPassword);
  const d = (await owner.call('POST', '/api/mail/domains', { domain: 'cabinet.ci' })).body;
  const mk = async (local: string) => (await owner.call('POST', `/api/mail/domains/${d.id}/mailboxes`, { local, password: `mot-de-passe-${local}-42`, quota_mb: 512 })).body;
  ama = await mk('ama'); compta = await mk('compta'); archive = await mk('archive');
  const s = ms.store('ama@cabinet.ci');
  s.add('INBOX', withAttachment(1, '=?utf-8?B?RmFjdHVyZSBqdWlu?='), ['\\Seen'], new Date('2026-06-01T10:00:00Z'));
  s.add('INBOX', withAttachment(2, 'Relance facture'), [], new Date('2026-06-02T10:00:00Z')); // same attachment
  s.add('Archives/2024', simple('old@b.ci', 'Ancien', 'From the archive\r\n>From quoted'), ['\\Seen'], new Date('2024-03-01T00:00:00Z'));
});
afterAll(async () => { vi.restoreAllMocks(); await app.close(); await ctx.db.close(); await rm(work, { recursive: true, force: true }); delete process.env.MAIL_HOSTNAME; });

describe('export d\'une boîte', () => {
  let fileId: number, attId: number;
  it('produit un ZIP avec dossiers, .eml, mbox et manifeste, et un ZIP des pièces jointes dédoublonnées', async () => {
    const r = await owner.call('POST', `/api/mailboxes/${ama.id}/exports`, { attachments: true });
    expect(r.status).toBe(200);
    expect((await owner.call('POST', `/api/mailboxes/${ama.id}/exports`, {})).status).toBe(409); // one job per mailbox
    await run();
    const job = (await owner.call('GET', `/api/mailboxes/${ama.id}/jobs`)).body[0];
    expect(job.report.errors).toEqual([]);
    expect(job).toMatchObject({ kind: 'export', status: 'succeeded', progress: { messages: 3, errors: 0 } });
    expect(job.files.map((f: any) => f.kind).sort()).toEqual(['attachments', 'mail']);
    fileId = job.files.find((f: any) => f.kind === 'mail').id;
    attId = job.files.find((f: any) => f.kind === 'attachments').id;
    const dl = await owner.raw('GET', `/api/mail/export-files/${fileId}/download`);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toContain('ama@cabinet.ci');
    const z = await zipEntries(dl.rawPayload);
    expect([...z.keys()].sort()).toEqual(['mail/Archives/2024/000001.eml', 'mail/INBOX/000001.eml', 'mail/INBOX/000002.eml', 'manifest.json', 'mbox/Archives/2024.mbox',
      'mbox/Drafts.mbox', 'mbox/INBOX.mbox', 'mbox/Junk.mbox', 'mbox/Sent.mbox', 'mbox/Trash.mbox']); // empty folders kept (structure)
    expect(z.get('mail/INBOX/000001.eml')!.toString()).toContain('Content-Disposition: attachment; filename="facture.pdf"');
    const mbox = z.get('mbox/Archives/2024.mbox')!.toString();
    expect(mbox.startsWith('From MAILER-DAEMON Fri Mar  1 00:00:00 2024\n')).toBe(true);
    expect(mbox).toContain('\n>From the archive\n>>From quoted\n');
    expect(z.get('mbox/INBOX.mbox')!.toString().match(/^From MAILER-DAEMON /gm)).toHaveLength(2);
    const manifest = JSON.parse(z.get('manifest.json')!.toString());
    expect(manifest.folders.find((f: any) => f.folder === 'INBOX')).toMatchObject({ messages: 2, mbox: 'mbox/INBOX.mbox' });
    expect(manifest.attachments).toMatchObject({ files: 1, duplicates: 1 });
    const att = await zipEntries((await owner.raw('GET', `/api/mail/export-files/${attId}/download`)).rawPayload);
    expect([...att.keys()]).toEqual(['attachments/INBOX/2026-06-01-Facture juin-facture.pdf']);
    expect(att.values().next().value!.equals(PDF)).toBe(true);
  });

  it('lien à usage unique, valable 24 h, introuvable pour un autre client ; journalisé', async () => {
    expect((await owner.raw('GET', `/api/mail/export-files/${fileId}/download`)).statusCode).toBe(404);
    await new Promise((r) => setTimeout(r, 20));
    const f = (await ctx.db.query(`SELECT * FROM mail_export_files WHERE id=$1`, [fileId])).rows[0];
    expect(f.downloaded_at).not.toBeNull();
    expect(existsSync(f.path)).toBe(false);
    await owner.call('POST', `/api/mailboxes/${ama.id}/exports`, {});
    await run();
    const job = (await owner.call('GET', `/api/mailboxes/${ama.id}/jobs`)).body[0];
    const id = job.files[0].id;
    expect((await other.raw('GET', `/api/mail/export-files/${id}/download`)).statusCode).toBe(404);
    expect((await collab.raw('GET', `/api/mail/export-files/${id}/download`)).statusCode).toBe(403);
    const path = (await ctx.db.query(`SELECT path FROM mail_export_files WHERE id=$1`, [id])).rows[0].path;
    await ctx.db.query(`UPDATE mail_export_files SET expires_at = now() - interval '1 minute' WHERE id=$1`, [id]);
    expect((await owner.raw('GET', `/api/mail/export-files/${id}/download`)).statusCode).toBe(404);
    await runMailJobsOnce(ctx); // sweeps expired files
    expect(existsSync(path)).toBe(false);
    const actions = (await admin.call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['mail.export_requested', 'mail.export_succeeded', 'mail.export_downloaded']));
  });
});

describe('import depuis un serveur IMAP', () => {
  beforeAll(() => {
    remote.folders.set('INBOX', { next: 1, messages: [] });
    remote.folders.set('Sent Items', { specialUse: '\\Sent', next: 1, messages: [] });
    remote.folders.set('Projets', { next: 1, messages: [] });
    remote.add('INBOX', simple('r1@ancien.ci', 'Un'), ['\\Seen', '\\Flagged']);
    remote.add('INBOX', simple('r2@ancien.ci', 'Deux'), []);
    remote.add('Sent Items', simple('r3@ancien.ci', 'Envoyé'), ['\\Seen']);
    remote.add('Projets', simple('r4@ancien.ci', 'Projet'), ['\\Answered']);
  });

  it('refuse un serveur sur un réseau privé et les données invalides', async () => {
    const base = { host: 'interne.test', port: 993, tls: true, login: 'awa', password: IMAP_PASSWORD };
    expect((await owner.call('POST', `/api/mailboxes/${compta.id}/imports/imap`, base)).status).toBe(422);
    expect((await owner.call('POST', `/api/mailboxes/${compta.id}/imports/imap`, { ...base, host: 'imap.ancien.test', port: 25 })).status).toBe(422);
    expect((await owner.call('POST', `/api/mailboxes/${compta.id}/imports/imap`, { ...base, host: 'bad host;' })).status).toBe(422);
  });

  it('copie dossiers et indicateurs ; le mot de passe n\'est gardé que chiffré pendant la tâche, puis effacé', async () => {
    const r = await owner.call('POST', `/api/mailboxes/${compta.id}/imports/imap`, { host: 'imap.ancien.test', port: 993, tls: true, login: 'awa@ancien.ci', password: IMAP_PASSWORD });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(IMAP_PASSWORD);
    const queued = (await ctx.db.query(`SELECT * FROM mail_jobs WHERE id=$1`, [r.body.id])).rows[0];
    expect(JSON.stringify(queued.options)).not.toContain(IMAP_PASSWORD);
    expect(queued.secret_enc).not.toContain(IMAP_PASSWORD);
    expect(decryptSecret(ctx.cfg.appKey, queued.secret_enc)).toBe(IMAP_PASSWORD);
    await run();
    expect(connections.at(-1)).toMatchObject({ host: '203.0.113.25', servername: 'imap.ancien.test', port: 993, tls: true, login: 'awa@ancien.ci' });
    const job = (await owner.call('GET', `/api/mailboxes/${compta.id}/jobs`)).body[0];
    expect(job).toMatchObject({ status: 'succeeded', progress: { messages: 4, skipped: 0 } });
    expect(job.report.folders.find((f: any) => f.folder === 'Sent Items').to).toBe('Sent'); // special use mapped
    const t = ms.store('compta@cabinet.ci');
    expect(t.folders.get('INBOX')!.messages.map((m) => m.flags)).toEqual([['\\Seen', '\\Flagged'], []]);
    expect(t.folders.get('Sent')!.messages).toHaveLength(1);
    expect(t.folders.get('Projets')!.messages[0].flags).toEqual(['\\Answered']);
    expect((await ctx.db.query(`SELECT secret_enc FROM mail_jobs WHERE id=$1`, [r.body.id])).rows[0].secret_enc).toBeNull();
  });

  it('relancé, il ne copie que ce qui manque (Message-ID + taille) ; reprise sans doublon', async () => {
    remote.add('INBOX', simple('r5@ancien.ci', 'Nouveau'), []);
    await owner.call('POST', `/api/mailboxes/${compta.id}/imports/imap`, { host: 'imap.ancien.test', port: 993, tls: true, login: 'awa@ancien.ci', password: IMAP_PASSWORD });
    await run();
    const job = (await owner.call('GET', `/api/mailboxes/${compta.id}/jobs`)).body[0];
    expect(job.progress).toMatchObject({ messages: 1, skipped: 4 });
    expect(ms.store('compta@cabinet.ci').folders.get('INBOX')!.messages).toHaveLength(3);
  });

  it('mauvais mot de passe : échec rapporté sans le mot de passe ; aucune trace en clair nulle part', async () => {
    await owner.call('POST', `/api/mailboxes/${compta.id}/imports/imap`, { host: 'imap.ancien.test', port: 993, tls: true, login: 'awa@ancien.ci', password: 'faux-mot-de-passe-777' });
    await run();
    const job = (await owner.call('GET', `/api/mailboxes/${compta.id}/jobs`)).body[0];
    expect(job.status).toBe('failed');
    expect(job.error).toContain('connexion au serveur source impossible');
    for (const table of ['mail_jobs', 'audit_events', 'operations', 'webhook_deliveries', 'mail_export_files']) {
      const dump = JSON.stringify((await ctx.db.query(`SELECT * FROM ${table}`)).rows);
      expect(dump).not.toContain(IMAP_PASSWORD);
      expect(dump).not.toContain('faux-mot-de-passe-777');
    }
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM mail_jobs WHERE secret_enc IS NOT NULL`)).rows[0].n).toBe(0);
    expect(logs.join('\n')).not.toContain(IMAP_PASSWORD);
    const actions = (await admin.call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['mail.import_requested', 'mail.import_succeeded', 'mail.import_failed']));
  });

  it('associe les dossiers par usage spécial puis par chemin', () => {
    const target = [{ path: 'INBOX', delimiter: '/' }, { path: 'Sent', delimiter: '/', specialUse: '\\Sent' }];
    expect(mapFolder({ path: 'inbox', delimiter: '.' }, target)).toBe('INBOX');
    expect(mapFolder({ path: 'Éléments envoyés', delimiter: '.', specialUse: '\\Sent' }, target)).toBe('Sent');
    expect(mapFolder({ path: 'Clients.Dupont', delimiter: '.' }, target)).toBe('Clients/Dupont');
  });
});

describe('import depuis un fichier', () => {
  it('ZIP de .eml (dossiers = répertoires), idempotent', async () => {
    const zip = await makeZip({ 'Clients/Dupont/a.eml': simple('z1@x.ci', 'A'), 'Clients/Dupont/b.eml': simple('z2@x.ci', 'B'), 'notes.txt': 'ignoré' });
    const up = () => owner.raw('POST', `/api/mailboxes/${archive.id}/imports/file?filename=export.zip`, zip, { 'content-type': 'application/octet-stream' });
    expect((await up()).statusCode).toBe(200);
    await run();
    let job = (await owner.call('GET', `/api/mailboxes/${archive.id}/jobs`)).body[0];
    expect(job).toMatchObject({ kind: 'import_file', status: 'succeeded', progress: { messages: 2 } });
    expect(job.options.file).toBeUndefined();
    expect(ms.store('archive@cabinet.ci').folders.get('Clients/Dupont')!.messages).toHaveLength(2);
    await up(); await run();
    job = (await owner.call('GET', `/api/mailboxes/${archive.id}/jobs`)).body[0];
    expect(job.progress).toMatchObject({ messages: 0, skipped: 2 });
  });

  it('fichier .mbox dans le dossier choisi ; refuse les autres formats et sans droits', async () => {
    const mbox = `From a@b Mon Jun  1 10:00:00 2026\n${simple('m1@x.ci', 'M1').replace(/\r\n/g, '\n')}\nFrom a@b Mon Jun  1 11:00:00 2026\n${simple('m2@x.ci', 'M2', '>From quoted').replace(/\r\n/g, '\n')}\n`;
    const r = await owner.raw('POST', `/api/mailboxes/${archive.id}/imports/file?filename=old.mbox&folder=Ancien`, Buffer.from(mbox), { 'content-type': 'application/octet-stream' });
    expect(r.statusCode).toBe(200);
    await run();
    const msgs = ms.store('archive@cabinet.ci').folders.get('Ancien')!.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[1].raw.toString()).toContain('\r\nFrom quoted\r\n');
    expect((await owner.raw('POST', `/api/mailboxes/${archive.id}/imports/file?filename=x.exe`, Buffer.from('x'), { 'content-type': 'application/octet-stream' })).statusCode).toBe(422);
    expect((await collab.raw('POST', `/api/mailboxes/${archive.id}/imports/file?filename=x.zip`, Buffer.from('x'), { 'content-type': 'application/octet-stream' })).statusCode).toBe(403);
    expect((await other.raw('POST', `/api/mailboxes/${archive.id}/imports/file?filename=x.zip`, Buffer.from('x'), { 'content-type': 'application/octet-stream' })).statusCode).toBe(404);
  });

  it('un export du panneau se réimporte tel quel (aller-retour)', async () => {
    await owner.call('POST', `/api/mailboxes/${ama.id}/exports`, {});
    await run();
    const job = (await owner.call('GET', `/api/mailboxes/${ama.id}/jobs`)).body[0];
    const zip = (await owner.raw('GET', `/api/mail/export-files/${job.files[0].id}/download`)).rawPayload;
    const imp = await admin.raw('POST', `/api/mailboxes/${archive.id}/imports/file?filename=retour.zip`, zip, { 'content-type': 'application/octet-stream' });
    expect(imp.statusCode).toBe(200);
    await run();
    const s = ms.store('archive@cabinet.ci');
    expect(s.folders.get('INBOX')!.messages).toHaveLength(2);
    expect(s.folders.get('Archives/2024')!.messages).toHaveLength(1);
  });
});

describe('répondeur, filtres, antispam (Sieve)', () => {
  /** Removes every quoted string (with its escapes): what is left is the script's own syntax. */
  const syntax = (script: string) => script.replace(/"(?:[^"\\]|\\.)*"/gs, '""').replace(/^#.*$/gm, '');

  it('échappe toute saisie : aucune injection de commande', () => {
    const evil = 'x"; discard; if true { redirect "pirate@mal.ci"; } #\\';
    const s = buildSieve({
      autoresponder: { enabled: true, subject: evil, body: `${evil}\nligne 2 \${variable}`, start_date: '2026-07-01', end_date: '2026-07-31' },
      filters: [{ field: 'subject', contains: evil, action: 'move', folder: 'Factures "2026"' }],
      antispam: { threshold: null, allow: [], deny: [], deny_action: 'junk' },
    })!;
    const bare = syntax(s);
    expect(bare).not.toContain('discard');
    expect(bare).not.toContain('redirect');
    expect(bare).not.toContain('pirate');
    expect(s).toContain('currentdate :value "ge" "date" "2026-07-01"');
    expect(s).not.toContain('"variables"');
    expect(q('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(q('nul\u0000ctl\u0007')).toBe('"nulctl"');
  });

  it('seuil de spam par boîte, listes autorisée/refusée', () => {
    const s = buildSieve({ antispam: { threshold: 8, allow: ['ami@exemple.ci', '@partenaire.ci'], deny: ['spammeur.biz'], deny_action: 'discard' } })!;
    expect(s).toContain('address :domain :is "from" ["spammeur.biz"]');
    expect(s).toContain('"*score=8.*"');
    expect(s).not.toContain('"*score=7.*"');
    expect(scorePatterns(8)).toContain('*score=1??*');
    expect(s).toMatch(/discard;/);
    expect(buildSieve({ autoresponder: { enabled: false, subject: '', body: '', start_date: null, end_date: null }, filters: [] })).toBeNull();
  });

  it('enregistre et pousse le script au serveur ; validations ; droits', async () => {
    const url = `/api/mailboxes/${ama.id}`;
    expect((await owner.call('PUT', `${url}/autoresponder`, { enabled: true, subject: 'Absent', body: 'Je suis en congé.', start_date: '2026-08-01', end_date: '2026-08-20' })).status).toBe(200);
    expect(ms.sieve.get('ama@cabinet.ci')).toContain('vacation :days 1 :subject "Absent" "Je suis en congé.";');
    expect((await owner.call('PUT', `${url}/autoresponder`, { enabled: true, subject: '', body: '', start_date: null, end_date: null })).status).toBe(422);
    expect((await owner.call('PUT', `${url}/autoresponder`, { enabled: true, subject: '', body: 'x', start_date: '2026-09-01', end_date: '2026-08-01' })).status).toBe(422);
    expect((await owner.call('PUT', `${url}/filters`, { filters: [{ field: 'from', contains: 'facture', action: 'forward', forward_to: 'pas une adresse' }] })).status).toBe(422);
    expect((await owner.call('PUT', `${url}/filters`, { filters: [{ field: 'from', contains: 'x', action: 'move', folder: '../etc' }] })).status).toBe(422);
    expect((await owner.call('PUT', `${url}/filters`, { filters: [{ field: 'from', contains: 'banque.ci', action: 'move', folder: 'Banque' }, { field: 'subject', contains: 'promo', action: 'discard' }] })).status).toBe(200);
    expect((await owner.call('PUT', `${url}/antispam`, { threshold: 6, allow: ['ami@exemple.ci'], deny: [], deny_action: 'junk' })).status).toBe(200);
    expect((await owner.call('PUT', `${url}/antispam`, { threshold: 6, allow: ['pas valide'], deny: [] })).status).toBe(422);
    const script = ms.sieve.get('ama@cabinet.ci')!;
    expect(script).toContain('fileinto :create "Banque";');
    expect(script).toContain('vacation');
    expect(script).toContain('"*score=6.*"');
    const tools = (await owner.call('GET', `${url}/tools`)).body;
    expect(tools.filters).toHaveLength(2);
    expect(tools.antispam.threshold).toBe(6);
    expect((await collab.call('GET', `${url}/tools`)).status).toBe(403);
    expect((await other.call('GET', `${url}/tools`)).status).toBe(404);
    expect((await other.call('PUT', `${url}/filters`, { filters: [] })).status).toBe(404);
    expect((await admin.call('GET', `${url}/tools`)).status).toBe(200);
    // Everything off: the panel script is removed from the server.
    await owner.call('PUT', `${url}/autoresponder`, { enabled: false, subject: '', body: '', start_date: null, end_date: null });
    await owner.call('PUT', `${url}/filters`, { filters: [] });
    await owner.call('PUT', `${url}/antispam`, { threshold: null, allow: [], deny: [] });
    expect(ms.sieve.has('ama@cabinet.ci')).toBe(false);
    const actions = (await admin.call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['mail.autoresponder_updated', 'mail.filters_updated', 'mail.antispam_updated']));
  });

  it('respecte la fonctionnalité « mailboxes » du forfait', async () => {
    const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel');
    await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), disabled_features: ['mailboxes'] });
    expect((await owner.call('POST', `/api/mailboxes/${ama.id}/exports`, {})).status).toBe(403);
    await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), disabled_features: [] });
  });
});

describe('formats', () => {
  it('décode les en-têtes et paramètres (RFC 2047, RFC 2231)', () => {
    expect(decodeWords('=?iso-8859-1?Q?Caf=E9_cr=E8me?=')).toBe('Café crème');
    expect(headerParams(`attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf`).params.filename).toBe('résumé.pdf');
    expect(headerParams('application/pdf; name="a;b.pdf"').params.name).toBe('a;b.pdf');
  });
  it('découpe un mbox et ignore les messages trop gros', async () => {
    const big = 'x'.repeat(2000);
    const out = [];
    for await (const m of splitMbox(Readable.from([`From a\nSubject: 1\n\nok\n\nFrom b\nSubject: 2\n\n${big}\n`]), 1000)) out.push(m);
    expect(out[0]).toHaveProperty('raw');
    expect((out[0] as any).raw.toString()).toBe('Subject: 1\r\n\r\nok\r\n');
    expect(out[1]).toHaveProperty('tooLarge');
  });
});


