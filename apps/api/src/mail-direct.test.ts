import { createHash, createPublicKey, createVerify } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { createTransport } from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeAgent } from './agent.js';
import { checkedMessage, prepareMessage, soleAddress } from './lib/mail-message.js';
import { startMailGateway } from './mail-gateway.js';
import { FakeOrchestrator } from './orchestrator.js';
import { seed } from './seed.js';
import { buildApp } from './server.js';
import { deliver, drainMailQueue, fillMessage, openMessage, purgeMailQueue, refusalHint, runDirectCheck, saveDirect, sendingDns, setDirectNet, signingKey, spfWith } from './services/mail-direct.js';
import { flushOutbox, queueMail } from './services/mail.js';
import { forgetRelayCache } from './services/mail-relay.js';
import { workOnce } from './services/operations.js';

const IP = '203.0.113.7';
const none = () => Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
/** The DNS of this test: what the "Internet" answers. */
const dns = { mx: {} as Record<string, string[]>, a: {} as Record<string, string[]>, txt: {} as Record<string, string[]>, soa: new Set<string>(), ptr: [] as string[] };
const look = <T>(v: T | undefined) => { if (!v) throw none(); return v; };
const fakeNet = (port: number) => ({
  resolveMx: async (h: string) => look(dns.mx[h]).map((exchange, i) => ({ exchange, priority: i })), resolve4: async (h: string) => look(dns.a[h]),
  resolveTxt: async (h: string) => look(dns.txt[h]).map((r) => [r]), resolveSoa: async (h: string) => { if (!dns.soa.has(h)) throw none(); return {}; },
  reverse: async () => dns.ptr, publicIp: async () => IP, port, allowPrivate: true,
});

/** Checks a relaxed/relaxed DKIM signature like a receiving server, with the key of the DNS record. */
function dkimValid(raw: string, record: string): boolean {
  const cut = raw.indexOf('\r\n\r\n'), body = raw.slice(cut + 4);
  const heads = raw.slice(0, cut).split(/\r\n(?![ \t])/);
  const relax = (h: string) => { const i = h.indexOf(':'); return `${h.slice(0, i).toLowerCase().trim()}:${h.slice(i + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' ').replace(/^ | $/g, '')}`; };
  const sig = heads.find((h) => /^dkim-signature:/i.test(h))!;
  const tag = (k: string) => new RegExp(`[;\\s]${k}=([^;]*)`).exec(sig.replace(/^[^:]*:/, ' '))![1].replace(/\s/g, '');
  expect(tag('c')).toBe('relaxed/simple');
  const canon = body.replace(/(\r\n)+$/, '') + '\r\n';
  if (createHash('sha256').update(canon, 'latin1').digest('base64') !== tag('bh')) return false;
  const left = heads.filter((h) => h !== sig);
  const lines = tag('h').split(':').flatMap((n) => { const i = left.findLastIndex((h) => h.toLowerCase().startsWith(`${n.toLowerCase()}:`)); return i < 0 ? [] : [relax(left.splice(i, 1)[0])]; });
  const v = createVerify('RSA-SHA256');
  v.update([...lines, relax(sig.replace(/([;\s]b=)[^;]*$/, '$1'))].join('\r\n'), 'latin1');
  return v.verify(createPublicKey({ key: Buffer.from(/p=(.+)$/.exec(record)![1], 'base64'), format: 'der', type: 'spki' }), tag('b'), 'base64');
}

type Received = { from: string; to: string[]; raw: string; tls: boolean; helo: string };
let app: any, ctx: any, mx: SMTPServer, mxPort = 0, gw: { port: number; close(): Promise<void> };
const received: Received[] = [];
let answer: (address: string) => { code: number; text: string } | null = () => null;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
let prod: any, smtp: { user: string; pass: string };
const outcomes = async () => (await ctx.db.query(`SELECT r.address, r.status, r.error, r.attempts FROM mail_queue_recipients r ORDER BY r.id`)).rows;
const contents = async () => Number((await ctx.db.query(`SELECT count(DISTINCT queue_id)::int AS n FROM mail_queue_chunks`)).rows[0].n);
const due = () => ctx.db.query(`UPDATE mail_queue_recipients SET next_at=now() WHERE status='queued'`);

function mailServer(tls: boolean) {
  return new SMTPServer({
    authOptional: true, logger: false, ...(tls ? {} : { disabledCommands: ['STARTTLS'] }),
    onRcptTo(a, _s, cb) { const r = answer(a.address); cb(r ? Object.assign(new Error(r.text), { responseCode: r.code }) : undefined); },
    onData(stream, s, cb) {
      const c: Buffer[] = []; stream.on('data', (x: Buffer) => c.push(x));
      stream.on('end', () => { received.push({ from: (s.envelope.mailFrom as any).address, to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString('latin1'), tls: s.secure, helo: s.hostNameAppearsAs }); cb(); });
    },
  });
}
const listen = (s: SMTPServer | Server, port = 0) => new Promise<number>((r) => (s as Server).listen(port, '127.0.0.1', () => r(((s as any).server ?? s).address().port)));

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret', publicUrl: 'https://panel.agence.ci', requireStaff2fa: false, smtpUrl: undefined, mailFrom: '' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), pollMs: 0,
    resolver: { resolve4: async (h: string) => look(dns.a[h]), resolveCname: async () => { throw none(); } } }));
  ctx.dns.target = IP;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Boutique', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@boutique.test' } });
  await owner.login('ama@boutique.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Shop', runtime_pack: 'php', mode: 'files' });
  prod = s.body.environment;
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  await owner.call('PUT', `/api/environments/${prod.id}/domains`, { domains: ['boutique.ci'], redeploy: false });
  const r = await owner.call('POST', `/api/environments/${prod.id}/mail/reset-password`);
  smtp = { user: r.body.username, pass: r.body.password };
  mx = mailServer(true);
  mxPort = await listen(mx);
  await app.listen({ port: 0, host: '127.0.0.1' });
  gw = await startMailGateway({ panelUrl: `http://127.0.0.1:${app.server.address().port}`, hookSecret: 'test-secret', host: '127.0.0.1', port: 0, log: () => {} });
});
afterAll(async () => { setDirectNet(null); await gw.close(); await new Promise<void>((r) => mx.close(() => r())); await app.close(); await ctx.db.close(); });
beforeEach(async () => {
  dns.mx = { 'gmail.com': ['mx.gmail.com'], 'client.test': ['mx1.client.test'] };
  dns.a = { 'mx.gmail.com': ['127.0.0.1'], 'mx1.client.test': ['127.0.0.1'], 'boutique.ci': [IP] };
  dns.txt = {}; dns.soa = new Set(['agence.ci', 'boutique.ci']); dns.ptr = ['vps-7.host.test'];
  received.length = 0; answer = () => null;
  setDirectNet(fakeNet(mxPort)); forgetRelayCache();
  await ctx.db.query(`DELETE FROM mail_queue`); await ctx.db.query(`DELETE FROM mail_log`); await ctx.db.query(`DELETE FROM navirack_meta WHERE key LIKE 'mail_%'`); await ctx.db.query(`DELETE FROM mail_outbox`);
});
const send = (from: string, to: string | string[], extra: object = {}) => createTransport({ host: '127.0.0.1', port: gw.port, secure: false, ignoreTLS: true, auth: smtp }).sendMail({ from, to, subject: 'Formulaire été', text: 'Bonjour', ...extra });

describe('the server sends by itself', () => {
  it('is the default: the panel\'s mail is signed, encrypted on the way, delivered, and its content not kept', async () => {
    expect((await admin.call('GET', '/api/settings/mail')).body.relay.source).toBe('direct');
    await runDirectCheck(ctx.db, ctx.cfg);
    await queueMail(ctx.db, 'moi@client.test', 'account.password_reset', { name: 'Moi' });
    await flushOutbox(ctx.db, ctx.mailer);
    expect(await contents()).toBe(1);
    await drainMailQueue(ctx.db, ctx.cfg);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ from: 'no-reply@panel.agence.ci', to: ['moi@client.test'], tls: true });
    const { records } = (await admin.call('GET', '/api/settings/mail')).body.direct.check.dns;
    const dkim = records.find((r: any) => r.id === 'dkim');
    expect(dkimValid(received[0].raw, dkim.value)).toBe(true);
    expect(dkimValid(received[0].raw.replace('Moi', 'Toi'), dkim.value)).toBe(false);
    expect(await contents()).toBe(0);
    expect((await outcomes())[0].status).toBe('sent');
  });

  it('never sends the panel\'s mail unencrypted; a site\'s mail goes even to a server without encryption', async () => {
    const plain = mailServer(false);
    setDirectNet(fakeNet(await listen(plain)));
    try {
      await queueMail(ctx.db, 'moi@client.test', 'account.password_reset', { name: 'Moi' });
      await flushOutbox(ctx.db, ctx.mailer); await drainMailQueue(ctx.db, ctx.cfg);
      expect(received).toHaveLength(0);
      expect((await outcomes())[0]).toMatchObject({ status: 'queued' });
      await send('contact@boutique.ci', 'x@client.test'); await drainMailQueue(ctx.db, ctx.cfg);
      expect(received).toHaveLength(1);
    } finally { await new Promise<void>((r) => plain.close(() => r())); }
  });

  it('a site\'s mail: same checks as before, then signed for its own domain; blind copies stay hidden', async () => {
    await send('contact@boutique.ci', ['a@client.test', 'b@gmail.com'], { text: `été ${'x'.repeat(3000)}`, textEncoding: 'base64' });
    await drainMailQueue(ctx.db, ctx.cfg);
    expect(received.map((r) => r.to.join()).sort()).toEqual(['a@client.test', 'b@gmail.com']);
    const view = (await owner.call('GET', `/api/environments/${prod.id}/mail`)).body;
    expect(view.direct).toBe(true);
    expect(dkimValid(received[0].raw, view.sending.dns.records.find((r: any) => r.id === 'dkim').value)).toBe(true);
    expect(view.log[0].delivery).toMatchObject({ sent: 2, queued: 0, failed: 0 });
    // Not an open relay: no account, someone else's address, a forged header.
    await expect(createTransport({ host: '127.0.0.1', port: gw.port, secure: false, ignoreTLS: true }).sendMail({ from: 'contact@boutique.ci', to: 'x@client.test', text: 'x' })).rejects.toMatchObject({ responseCode: 530 });
    await expect(send('service@banque.test', 'x@client.test')).rejects.toMatchObject({ responseCode: 550 });
    await expect(send('contact@boutique.ci', 'x@client.test', { from: 'x@banque.test', envelope: { from: 'contact@boutique.ci', to: 'x@client.test' } })).rejects.toMatchObject({ responseCode: 550 });
    expect(received).toHaveLength(2);
  });

  it('the content of a message is taken once, with the secret, and only for an accepted message', async () => {
    const post = (id: number, secret = 'test-secret') => app.inject({ method: 'POST', url: `/hooks/mail/queue/${id}`, headers: { 'content-type': 'application/octet-stream', 'x-navirack-hook-secret': secret }, payload: Buffer.from('From: contact@boutique.ci\r\n\r\nx') });
    const p = (await app.inject({ method: 'POST', url: '/hooks/mail/policy', headers: { 'x-navirack-hook-secret': 'test-secret' }, payload: { username: smtp.user, sender: 'contact@boutique.ci', recipients: ['a@client.test'] } })).json();
    expect(p).toMatchObject({ action: 'accept' });
    expect(p.relay).toBeUndefined();
    expect((await post(p.queue, 'faux')).statusCode).toBe(401);
    expect((await post(p.queue)).json()).toEqual({ ok: true });
    expect((await post(p.queue)).json()).toEqual({ ok: false });
    expect((await post(999999)).json()).toEqual({ ok: false });
  });

  it('a domain that does not point here needs its records; those of the panel\'s own sender prove nothing for a site', async () => {
    // Three names, since an answer is remembered for a while.
    for (const d of ['loin.ci', 'expediteur.ci', 'autre.ci']) dns.a[d] = ['198.51.100.9'];
    await ctx.db.query(`UPDATE environments SET domains='["loin.ci","expediteur.ci","autre.ci"]' WHERE id=$1`, [prod.id]);
    await expect(send('contact@loin.ci', 'x@client.test')).rejects.toMatchObject({ responseCode: 451 });
    // The server's address in SPF proves nothing (every customer shares it), nor does a key made for someone else.
    dns.txt['expediteur.ci'] = [`v=spf1 ip4:${IP} ~all`];
    await saveDirect(ctx.db, { from_address: 'no-reply@expediteur.ci' });
    const theirs = await signingKey(ctx.db, ctx.cfg.appKey, 'expediteur.ci', null);
    dns.txt[`${theirs.selector}._domainkey.expediteur.ci`] = [`v=DKIM1; k=rsa; p=${theirs.publicKey}`];
    await expect(send('contact@expediteur.ci', 'x@client.test')).rejects.toMatchObject({ responseCode: 451 });
    const { client_id } = (await ctx.db.query(`SELECT s.client_id FROM sites s JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [prod.id])).rows[0];
    const own = await signingKey(ctx.db, ctx.cfg.appKey, 'autre.ci', client_id);
    dns.txt[`${own.selector}._domainkey.autre.ci`] = [`v=DKIM1; k=rsa; p=${own.publicKey}`];
    await send('contact@autre.ci', 'x@client.test'); // published for this customer
  });

  it('retries when asked to wait, stops on a refusal, answers for each recipient', async () => {
    await ctx.db.query(`UPDATE environments SET domains='["boutique.ci"]' WHERE id=$1`, [prod.id]);
    answer = (a) => a.startsWith('later') ? { code: 451, text: 'greylisted' } : a.startsWith('no') ? { code: 550, text: '5.1.1 user unknown' } : null;
    const id = await openMessage(ctx.db, { sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['later@client.test', 'no@client.test', 'ok@client.test'] });
    expect(await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: c@boutique.ci\nSubject: x\n\nhello'))).toBe(true);
    await drainMailQueue(ctx.db, ctx.cfg);
    expect((await outcomes()).map((o: any) => [o.address.split('@')[0], o.status])).toEqual([['later', 'queued'], ['no', 'failed'], ['ok', 'sent']]);
    expect(await contents()).toBe(1);
    await drainMailQueue(ctx.db, ctx.cfg); // not due yet
    expect((await outcomes())[0].attempts).toBe(1);
    answer = () => null; await due(); await drainMailQueue(ctx.db, ctx.cfg);
    expect((await outcomes())[0]).toMatchObject({ status: 'sent', attempts: 2 });
    expect(received.map((r) => r.to)).toEqual([['ok@client.test'], ['later@client.test']]);
    expect(await contents()).toBe(0);
    // Asked to wait for longer than the limit: given up.
    answer = () => ({ code: 451, text: 'busy' });
    const old = await openMessage(ctx.db, { sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['later@client.test'] });
    await fillMessage(ctx.db, ctx.cfg, old, Buffer.from('From: c@boutique.ci\n\nx'));
    await ctx.db.query(`UPDATE mail_queue SET expires_at=now() - interval '1 second' WHERE id=$1`, [old]);
    await drainMailQueue(ctx.db, ctx.cfg);
    expect((await outcomes()).at(-1)).toMatchObject({ status: 'failed' });
  });

  it('tries the next mail server, refuses domains without one, never contacts a private address', async () => {
    const one = async (to: string) => {
      const id = await openMessage(ctx.db, { sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: [to] });
      await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: c@boutique.ci\n\nx')); await drainMailQueue(ctx.db, ctx.cfg);
      return (await outcomes()).at(-1);
    };
    dns.mx['client.test'] = ['down.client.test', 'mx1.client.test']; dns.a['down.client.test'] = ['127.0.0.2'];
    expect(await one('a@client.test')).toMatchObject({ status: 'sent' });
    dns.mx['nomail.test'] = [''];
    expect(await one('a@nomail.test')).toMatchObject({ status: 'failed' });
    expect(await one('a@nowhere.test')).toMatchObject({ status: 'failed' });
    setDirectNet({ ...fakeNet(mxPort), allowPrivate: false });
    received.length = 0;
    expect(await one('a@gmail.com')).toMatchObject({ status: 'failed' });
    expect(received).toHaveLength(0);
  });

  it('two panels at work (update without interruption) send a message once', async () => {
    for (let i = 0; i < 8; i++) {
      const id = await openMessage(ctx.db, { sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: [`r${i}@${i % 2 ? 'client.test' : 'gmail.com'}`] });
      await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: c@boutique.ci\n\nx'));
    }
    await Promise.all([drainMailQueue(ctx.db, ctx.cfg), drainMailQueue(ctx.db, ctx.cfg)]);
    expect(received).toHaveLength(8);
    expect((await outcomes()).every((o: any) => o.status === 'sent')).toBe(true);
  });
});

describe('a site cannot harm the others', () => {
  const rows = async () => (await ctx.db.query(`SELECT r.address, r.status, r.error FROM mail_queue_recipients r ORDER BY r.id`)).rows;
  const queue = async (to: string[], o: object = {}) => {
    const id = await openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: to, size: 100, ...o });
    await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: c@boutique.ci\n\nx')); return id;
  };
  beforeEach(async () => { await ctx.db.query(`UPDATE environments SET domains='["boutique.ci"]' WHERE id=$1`, [prod.id]); });
  const raw = (text: string) => createTransport({ host: '127.0.0.1', port: gw.port, secure: false, ignoreTLS: true, auth: smtp }).sendMail({ envelope: { from: 'c@boutique.ci', to: 'x@client.test' }, raw: Buffer.from(text, 'latin1') });

  it('the sender shown is the one that was checked, however the headers are written', async () => {
    for (const head of ['Subject: x\rFrom: CEO <ceo@bank.test>\r\nFrom: c@boutique.ci', '\r\n\r\nFrom: ceo@bank.test', 'From: "ceo"@bank.test, <c@boutique.ci>', 'From: (" ) <ceo@bank.test> (") c@boutique.ci',
      `X-A: ${'y'.repeat(900)}\r\n`.repeat(300) + 'From: ceo@bank.test', 'From: c@boutique.ci\r\nFrom: ceo@bank.test', 'From: ceo@bank.test\r\nFrom: c@boutique.ci', 'From : ceo@bank.test', 'From: ceo@bank.test <c@boutique.ci>, x', 'From:\r\n \r\n ceo@bank.test',
      'From: c@boutique.ci, ceo@bank.test', 'From: c@boutique.ci\r\nSender: ceo@bank.test', 'no header\r\nFrom: ceo@bank.test']) {
      await expect(raw(`${head}\r\nSubject: s\r\n\r\nx`), head.slice(0, 60)).rejects.toMatchObject({ responseCode: 550 });
    }
    expect(await rows()).toHaveLength(0);
    // None at all: the sender that was checked is written in.
    await raw('Subject: s\n\nx'); await drainMailQueue(ctx.db, ctx.cfg);
    expect(received[0].raw).toMatch(/\r\nFrom: c@boutique\.ci\r\n/);
    // The panel checks by itself, whatever the gateway let through.
    const id = await openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['x@client.test'], size: 100 });
    await expect(fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: ceo@bank.test\n\nx'))).rejects.toThrow(/Sender/);
    expect((await ctx.db.query(`SELECT 1 FROM mail_queue WHERE id=$1`, [id])).rows).toHaveLength(0);
  });

  it('a sender written loosely is written plainly, not refused; lines that are no headers are left out', async () => {
    const plain = (head: string) => /^From: (.*)\r$/m.exec(checkedMessage(Buffer.from(`${head}\nSubject: s\n\nx`), 'c@boutique.ci').toString())?.[1];
    expect(plain('From: contact@boutique.ci <contact@boutique.ci>')).toBe('"contact@boutique.ci" <contact@boutique.ci>');
    expect(plain("From: L\\'Atelier <c@boutique.ci>")).toBe(`"L'Atelier" <c@boutique.ci>`);
    for (const from of ['Boutique < c@boutique.ci >', 'Boutique <c@boutique.ci>;', 'Boutique <c@boutique.ci>, Ali <d@boutique.ci>']) expect(plain(`From: ${from}`)).toBe('Boutique <c@boutique.ci>');
    expect(plain('From: Bob :) <c@boutique.ci>')).toBe('"Bob :)" <c@boutique.ci>');
    expect(plain('X My Header: 1\n  From: ceo@bank.test\nnothing\nFrom: c@boutique.ci')).toBe('c@boutique.ci');
    // Nothing separates the headers from the text: the text is kept.
    expect(checkedMessage(Buffer.from('From: c@boutique.ci\nBonjour,\nvoici: la suite'), 'c@boutique.ci').toString()).toBe('From: c@boutique.ci\r\n\r\nBonjour,\nvoici: la suite');
    expect(checkedMessage(Buffer.from('From: c@boutique.ci\nSubject: s\nBonjour Ama,\nvotre code 12\n\nMerci'), 'c@boutique.ci').toString()).toBe('From: c@boutique.ci\r\nSubject: s\r\n\r\nBonjour Ama,\nvotre code 12\n\nMerci');
    expect(checkedMessage(Buffer.from('From: c@boutique.ci\r\r\nFrom: d@boutique.ci\r\r\n\r\nx'), 'c@boutique.ci').toString()).toBe('From: c@boutique.ci\r\n\r\nx');
    // Clear messages are not touched.
    const clear = Buffer.from('From: "Boutique, Abidjan" <c@boutique.ci>\nSubject: a\n b\n\nx'); expect(checkedMessage(clear, 'c@boutique.ci')).toBe(clear);
  });

  it('a subject ending with an accented letter keeps a valid signature', async () => {
    const { records } = { records: (await sendingDns(ctx.db, ctx.cfg.appKey, 'boutique.ci', IP, prod.client_id ?? (await ctx.db.query(`SELECT s.client_id FROM sites s JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [prod.id])).rows[0].client_id)).records.find((r: any) => r.id === 'dkim')!.value };
    await raw(Buffer.from('From: c@boutique.ci\nSubject: Rendez-vous confirmé, voilà\n\nx').toString('latin1')); await drainMailQueue(ctx.db, ctx.cfg);
    expect(dkimValid(received[0].raw, records)).toBe(true);
  });

  it('parallel messages cannot pass the quota, and the block is told once', async () => {
    const plan = (await ctx.db.query(`SELECT p.* FROM plans p JOIN clients c ON c.plan_id=p.id JOIN sites s ON s.client_id=c.id JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [prod.id])).rows[0];
    await ctx.db.query(`UPDATE plans SET mail_per_hour=30, mail_per_day=1000 WHERE id=$1`, [plan.id]);
    const ask = (n: number) => app.inject({ method: 'POST', url: '/hooks/mail/policy', headers: { 'x-navirack-hook-secret': 'test-secret' }, payload: { username: smtp.user, sender: 'c@boutique.ci', recipients: Array.from({ length: n }, (_, i) => `u${i}@client.test`), size: 10 } }).then((r: any) => r.json().action);
    const got = await Promise.all(Array.from({ length: 12 }, () => ask(10)));
    expect(got.filter((a) => a === 'accept')).toHaveLength(3);
    await ctx.db.query(`UPDATE plans SET mail_per_day=35 WHERE id=$1`, [plan.id]);
    expect(await Promise.all([ask(10), ask(10), ask(10)])).toEqual(['reject', 'reject', 'reject']);
    expect((await ctx.db.query(`SELECT 1 FROM mail_outbox WHERE template='mail.blocked'`)).rows).toHaveLength(1);
    await ctx.db.query(`UPDATE plans SET mail_per_hour=$2, mail_per_day=$3 WHERE id=$1`, [plan.id, plan.mail_per_hour, plan.mail_per_day]);
    await ctx.db.query(`UPDATE mail_accounts SET status='active', blocked_reason=NULL`);
  });

  it('a site on the domain above the panel\'s cannot write as the panel, nor for another customer\'s mailboxes', async () => {
    await ctx.db.query(`UPDATE environments SET domains='["agence.ci"]' WHERE id=$1`, [prod.id]); dns.a['agence.ci'] = [IP];
    for (const from of ['no-reply@panel.agence.ci', 'x@a.panel.agence.ci']) await expect(send(from, 'x@client.test')).rejects.toMatchObject({ responseCode: 550 });
    await send('contact@agence.ci', 'x@client.test');
    await saveDirect(ctx.db, { from_address: 'no-reply@agence.ci' });
    await expect(send('no-reply@agence.ci', 'x@client.test')).rejects.toMatchObject({ responseCode: 550 });
    await expect(send('x@agence.ci', 'x@client.test', { sender: 'no-reply@agence.ci', envelope: { from: 'x@agence.ci', to: 'x@client.test' } })).rejects.toMatchObject({ responseCode: 550 });
    await expect(send('Navirack <no-reply@agence.ci>', 'x@client.test', { envelope: { from: 'x@agence.ci', to: 'x@client.test' } })).rejects.toMatchObject({ responseCode: 550 });
    const other = (await ctx.db.query(`INSERT INTO clients (name, slug, plan_id) SELECT 'Autre', 'autre', plan_id FROM clients LIMIT 1 RETURNING id`)).rows[0].id;
    await ctx.db.query(`INSERT INTO mail_domains (client_id, domain, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,'agence.ci','s','p','x')`, [other]);
    await expect(send('contact@agence.ci', 'x@client.test')).rejects.toMatchObject({ responseCode: 550 });
    await ctx.db.query(`DELETE FROM mail_domains WHERE domain='agence.ci'`); await ctx.db.query(`DELETE FROM clients WHERE id=$1`, [other]);
  });

  it('a queue emptied while a message comes in stays empty', async () => {
    const id = await openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['x@client.test'], size: 100 });
    await owner.call('POST', `/api/environments/${prod.id}/mail/clear-queue`);
    await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: c@boutique.ci\n\nx')); await drainMailQueue(ctx.db, ctx.cfg);
    expect(received).toHaveLength(0); expect(await contents()).toBe(0);
  });

  it('cannot open mailboxes on the panel\'s domain, nor get its key', async () => {
    for (const domain of ['panel.agence.ci', 'agence.ci', 'x.panel.agence.ci']) expect((await owner.call('POST', '/api/mail/domains', { domain })).status).toBe(409);
    const [a, b, c] = await Promise.all([null, 1, 1].map((who) => signingKey(ctx.db, ctx.cfg.appKey, 'partage.ci', who)));
    expect(a.selector).not.toBe(b.selector); expect(b).toEqual(c);
  });

  it('silent mail servers hold one site\'s deliveries only: the panel\'s codes leave at once', async () => {
    const open: any[] = [], mute = createServer((s) => { open.push(s); s.on('error', () => {}); }), port = await listen(mute);
    const net = fakeNet(mxPort);
    for (const d of ['slow1.test', 'slow2.test', 'slow3.test']) { dns.mx[d] = [`mx.${d}`]; dns.a[`mx.${d}`] = ['127.0.0.1']; }
    setDirectNet({ ...net, port });
    for (let i = 0; i < 6; i++) await queue([`x@slow${(i % 3) + 1}.test`]);
    const work = drainMailQueue(ctx.db, ctx.cfg);
    for (let i = 0; i < 100 && open.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    expect(open).toHaveLength(2); // per_site
    // The panel's own mail to dead servers does not hold the codes either: one conversation per domain.
    for (let i = 0; i < 5; i++) { const id = await openMessage(ctx.db, { sender: 'n@panel.agence.ci', signAs: 'panel.agence.ci', recipients: [`x@slow${(i % 3) + 1}.test`], secure: true }); await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: n@panel.agence.ci\n\nx')); }
    const alerts = drainMailQueue(ctx.db, ctx.cfg);
    for (let i = 0; i < 100 && open.length < 5; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200)); expect(open).toHaveLength(5);
    setDirectNet(net);
    await queueMail(ctx.db, 'moi@client.test', 'account.login_code', { name: 'Moi', code: '123456' }); await flushOutbox(ctx.db, ctx.mailer);
    const more = drainMailQueue(ctx.db, ctx.cfg);
    for (let i = 0; i < 100 && !received.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(1);
    await ctx.db.query(`UPDATE mail_queue_recipients SET status='failed' WHERE status='queued'`);
    for (const s of open) s.destroy();
    await Promise.all([work, more, alerts]); await new Promise((r) => mute.close(r));
  });

  it('blocked, switched off, suspended or on hold: nothing more leaves, and the queue can be emptied', async () => {
    const id = await queue(['x@client.test']);
    for (const [stop, start] of [[`UPDATE mail_accounts SET status='blocked'`, `UPDATE mail_accounts SET status='active'`], [`UPDATE mail_accounts SET mode='disabled'`, `UPDATE mail_accounts SET mode='deliver'`], [`UPDATE clients SET status='suspended'`, `UPDATE clients SET status='active'`]]) {
      await ctx.db.query(stop); await drainMailQueue(ctx.db, ctx.cfg); expect(received).toHaveLength(0);
      expect((await admin.call('GET', '/api/settings/mail')).body.direct.queue.sites).toMatchObject([{ environment_id: prod.id, waiting: 1, held: true }]);
      await ctx.db.query(start);
    }
    await admin.call('PUT', '/api/settings/mail/direct', { paused: true }); await drainMailQueue(ctx.db, ctx.cfg); expect(received).toHaveLength(0);
    await admin.call('PUT', '/api/settings/mail/direct', { paused: false });
    expect((await owner.call('POST', '/api/settings/mail/direct/clear-queue', { environment_id: prod.id })).status).toBe(403);
    expect((await owner.call('POST', `/api/environments/${prod.id}/mail/clear-queue`)).body).toEqual({ removed: 1 });
    await drainMailQueue(ctx.db, ctx.cfg);
    expect(received).toHaveLength(0); expect(await contents()).toBe(0);
    await queue(['y@client.test']); await drainMailQueue(ctx.db, ctx.cfg);
    expect(received).toHaveLength(1); expect(id).toBeGreaterThan(0);
  });

  it('has a limited room, in messages of a limited size', async () => {
    await saveDirect(ctx.db, { max_mb: 1, site_mb: 2 });
    await expect(send('c@boutique.ci', 'x@client.test', { text: 'x\n'.repeat(600_000) })).rejects.toMatchObject({ responseCode: 550 });
    const mb = { size: 900_000 };
    await queue(['a@client.test'], mb); await openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['b@client.test'], ...mb });
    await openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['b@client.test'], ...mb });
    await expect(openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['b@client.test'], ...mb })).rejects.toThrow();
    // More than announced: refused.
    const id = await openMessage(ctx.db, { environmentId: prod.id, sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['b@client.test'], size: 10 });
    await expect(fillMessage(ctx.db, ctx.cfg, id, Buffer.alloc(5000, 'x'))).rejects.toThrow(/announced/);
    // The panel's own mail needs no room.
    await openMessage(ctx.db, { sender: 'n@panel.agence.ci', signAs: 'panel.agence.ci', recipients: ['b@client.test'] });
  });

  it('a very large message does not stop the panel', () => {
    for (const line of [76, 500, 989, 25_000_000]) {
      const raw = Buffer.concat([Buffer.from('From: a@b.ci\n\n'), Buffer.from(`${'a'.repeat(line)}\n`.repeat(Math.ceil(25_000_000 / line)))]);
      const began = performance.now(); prepareMessage(raw, 'a@b.ci');
      expect(performance.now() - began).toBeLessThan(1500);
    }
    { const began = performance.now(); checkedMessage(Buffer.from(`${'From: a@b.ci\n'.repeat(11_000)}${'X:\n'.repeat(35_000)}\nx`), 'a@b.ci'); expect(performance.now() - began).toBeLessThan(300); }
    for (const head of ['X: 1\r\n\ta', 'From: a', 'From: a@b.ci\r\nX']) { const began = performance.now(); try { checkedMessage(Buffer.from(`${head}${' '.repeat(250_000)}x\r\n\r\n`), 'a@b.ci'); } catch { /* refused */ } expect(performance.now() - began).toBeLessThan(200); }
    for (const evil of ['('.repeat(3900), '"a" '.repeat(900) + '<', '\\'.repeat(3900) + '<a@b.ci>', '()'.repeat(1900) + '"<a@b.ci>']) { const began = performance.now(); soleAddress(evil); expect(performance.now() - began).toBeLessThan(100); }
  });
});

describe('nothing is lost or said wrong', () => {
  const fill = async (o: any) => { const id = await openMessage(ctx.db, { sender: 'c@boutique.ci', signAs: 'boutique.ci', ...o }); await fillMessage(ctx.db, ctx.cfg, id, Buffer.from('From: c@boutique.ci\n\nx')); return id; };

  it('a short failure of the network is not a closed port; a closed port keeps the panel\'s mail', async () => {
    await runDirectCheck(ctx.db, ctx.cfg);
    const shut = createServer(); const port = await listen(shut); await new Promise((r) => shut.close(r));
    setDirectNet(fakeNet(port));
    expect((await runDirectCheck(ctx.db, ctx.cfg)).port25).toBe('unknown');
    expect((await runDirectCheck(ctx.db, ctx.cfg)).port25).toBe('unknown');
    expect((await runDirectCheck(ctx.db, ctx.cfg)).port25).toBe('blocked');
    await queueMail(ctx.db, 'moi@client.test', 'mail.blocked', { site: 'S', environment: 'production', limit: 1 }); await flushOutbox(ctx.db, ctx.mailer);
    expect((await ctx.db.query(`SELECT status FROM mail_outbox`)).rows).toEqual([{ status: 'queued' }]);
    setDirectNet(fakeNet(mxPort)); await runDirectCheck(ctx.db, ctx.cfg);
    await ctx.db.query(`UPDATE mail_outbox SET locked_until=NULL`); await flushOutbox(ctx.db, ctx.mailer); await drainMailQueue(ctx.db, ctx.cfg);
    expect(received).toHaveLength(1);
  });

  it('a refused recipient is said refused, whatever the case of the domain; odd bytes of an answer do no harm', async () => {
    answer = (a) => a.startsWith('no') ? { code: 550, text: 'no\0pe' } : null;
    await fill({ recipients: ['no@Client.Test', 'ok@client.test'] }); await drainMailQueue(ctx.db, ctx.cfg);
    expect((await outcomes()).map((o: any) => o.status)).toEqual(['failed', 'sent']);
    expect((await outcomes())[0].error).toContain('no pe');
  });

  it('what is too old, or came back without its content from a backup, is not sent', async () => {
    const old = await fill({ recipients: ['a@client.test'] }), bare = await fill({ recipients: ['b@client.test'] });
    await ctx.db.query(`UPDATE mail_queue SET expires_at=now() - interval '1 minute' WHERE id=$1`, [old]);
    await ctx.db.query(`DELETE FROM mail_queue_chunks WHERE queue_id=$1`, [bare]);
    await drainMailQueue(ctx.db, ctx.cfg);
    expect(received).toHaveLength(0);
    expect((await outcomes()).map((o: any) => o.status)).toEqual(['failed', 'failed']);
    await queueMail(ctx.db, 'moi@client.test', 'account.login_code', { code: '123456' }); await flushOutbox(ctx.db, ctx.mailer);
    const left = (await ctx.db.query(`SELECT extract(epoch FROM expires_at - now())::int AS s FROM mail_queue ORDER BY id DESC LIMIT 1`)).rows[0].s;
    expect(left).toBeGreaterThan(500); expect(left).toBeLessThanOrEqual(600);
  });

  it('a content that breaks off never leaves as a whole message', async () => {
    const r = await deliver({ domain: 'client.test', sender: 'c@boutique.ci', to: ['x@client.test'], helo: null, secure: false,
      content: { size: 100, eightBit: false, open: async function* () { yield Buffer.from('From: c@boutique.ci\r\n\r\nhalf'); await new Promise((d) => setTimeout(d, 50)); throw new Error('content missing'); } } });
    expect(r[0].status).toBe('later'); expect(received).toHaveLength(0);
  });

  it('a relay that cannot be read is not replaced by direct sending; MAIL_DIRECT=off always wins', async () => {
    const source = async () => { forgetRelayCache(); return (await admin.call('GET', '/api/settings/mail')).body.relay.source; };
    await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('mail_relay', '{"host":"smtp.x.ci","port":587,"security":"starttls","password":"damaged"}')`);
    expect(await source()).toBe('none');
    await saveDirect(ctx.db, {}); expect(await source()).toBe('direct');
    process.env.MAIL_DIRECT = 'off'; try { expect(await source()).toBe('none'); } finally { delete process.env.MAIL_DIRECT; }
  });
});

describe('what the owner sees', () => {
  it('the check: port, reverse DNS, and the records, with an SPF that keeps the other senders', async () => {
    dns.txt = { 'panel.agence.ci': ['v=spf1 include:_spf.google.com -all'], '_dmarc.agence.ci': ['v=DMARC1; p=reject'] };
    dns.a['vps-7.host.test'] = [IP];
    const v = (await admin.call('POST', '/api/settings/mail/direct/check')).body.direct;
    expect(v.check).toMatchObject({ ip: IP, port25: 'open', ptr: { name: 'vps-7.host.test', ok: true }, helo: 'vps-7.host.test' });
    const [spf, dkim, dmarc] = v.check.dns.records;
    expect(spf).toMatchObject({ host: 'panel', value: `v=spf1 ip4:${IP} include:_spf.google.com -all`, ok: false, replace: true });
    expect(dkim.host).toMatch(/^navirack-[0-9a-f]{8}\._domainkey\.panel$/);
    expect(dmarc.ok).toBe(true); // the policy of the domain covers its subdomains
    expect((await admin.call('GET', '/api/server/todo')).body.items).toEqual(['mail_dns']);
    dns.txt['panel.agence.ci'] = [spf.value]; dns.txt[dkim.name] = [dkim.value];
    await admin.call('POST', '/api/settings/mail/direct/check');
    expect((await admin.call('GET', '/api/server/todo')).body.items).toEqual([]);
    expect(JSON.stringify(v)).not.toContain('PRIVATE KEY');
  });

  it('mailboxes hosted elsewhere: the DMARC policy proposed never sends their mail to spam', async () => {
    const policy = async () => (await admin.call('POST', '/api/settings/mail/direct/check')).body.direct.check.dns.records[2].value;
    dns.txt = {}; const mx = dns.mx['panel.agence.ci'];
    expect(await policy()).toBe('v=DMARC1; p=quarantine');
    dns.mx['panel.agence.ci'] = ['mx.elsewhere.test'];
    expect(await policy()).toBe('v=DMARC1; p=none');
    if (mx) dns.mx['panel.agence.ci'] = mx; else delete dns.mx['panel.agence.ci'];
  });

  it('port 25 closed: said clearly, nothing promised, and a relay can be chosen then left without losing it', async () => {
    const shut = createServer(); const port = await listen(shut); await new Promise((r) => shut.close(r));
    setDirectNet(fakeNet(port));
    expect((await admin.call('POST', '/api/settings/mail/direct/check')).body.direct.check.port25).toBe('blocked');
    expect((await admin.call('GET', '/api/server/todo')).body.items).toEqual(['mail_port']);
    expect((await admin.call('GET', '/api/me/profile')).body.can_mail).toBe(false);
    await expect(send('contact@boutique.ci', 'x@client.test')).rejects.toMatchObject({ responseCode: 451 });
    const relay = { host: 'smtp.exemple.ci', port: 587, security: 'starttls', username: 'u', password: 'secret', from_name: 'N', from_address: 'n@agence.ci' };
    expect((await admin.call('PUT', '/api/settings/mail', relay)).body.relay.source).toBe('settings');
    expect((await admin.call('GET', '/api/server/todo')).body.items).toEqual([]);
    const back = (await admin.call('PUT', '/api/settings/mail/direct', { from_name: 'Agence' })).body;
    expect(back).toMatchObject({ relay: { source: 'direct' }, saved: { host: 'smtp.exemple.ci', has_password: true } });
    expect((await admin.call('POST', '/api/settings/mail/use-relay')).body.relay).toMatchObject({ source: 'settings', has_password: true });
    for (const [m, u] of [['PUT', '/api/settings/mail/direct'], ['POST', '/api/settings/mail/use-relay'], ['POST', '/api/settings/mail/direct/check'], ['POST', '/api/settings/mail/direct/publish-dns']]) expect((await owner.call(m, u, {})).status).toBe(403);
  });

  it('the test e-mail gives the answer of the recipient\'s server', async () => {
    await runDirectCheck(ctx.db, ctx.cfg);
    expect((await admin.call('POST', '/api/settings/mail/test', { to: 'moi@client.test' })).body).toMatchObject({ ok: true, host: 'mx1.client.test' });
    expect(received[0].helo).toBe('panel.agence.ci');
    answer = () => ({ code: 550, text: '5.7.26 unauthenticated' });
    const r = (await admin.call('POST', '/api/settings/mail/test', { to: 'moi@client.test' })).body;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('5.7.26');
    expect(refusalHint(r.error)).toMatch(/SPF/);
  });

  it('publishes the records in a zone managed here, replacing the SPF record instead of adding a second one', async () => {
    const zone = { records: [{ id: '1', type: 'TXT', name: 'panel.agence.ci', content: '"v=spf1 mx ~all"', ttl: 300 }, { id: '2', type: 'TXT', name: 'panel.agence.ci', content: 'google-site-verification=x', ttl: 300 }] as any[] };
    const former = ctx.dns.local;
    ctx.dns.local = { kind: 'local', listRecords: async () => zone.records, createRecord: async (_z: any, r: any) => { zone.records.push({ ...r, id: String(zone.records.length + 1) }); }, updateRecord: async (_z: any, id: string, r: any) => { Object.assign(zone.records.find((x) => x.id === id), r); }, deleteRecord: async () => { throw new Error('nothing to delete'); } };
    await ctx.db.query(`INSERT INTO dns_zones (provider, name, provider_ref) VALUES ('local','agence.ci','z1')`);
    try {
      expect((await admin.call('POST', '/api/settings/mail/direct/check')).body.direct.can_publish).toBe(true);
      expect((await admin.call('POST', '/api/settings/mail/direct/publish-dns')).status).toBe(200);
      expect(zone.records.map((r) => r.name).sort()).toEqual([expect.stringMatching(/^_dmarc/), expect.stringMatching(/_domainkey/), 'panel.agence.ci', 'panel.agence.ci']);
      expect(zone.records[0].content).toBe(`v=spf1 ip4:${IP} mx ~all`);
      // The platform's zone is not the customer's.
      expect((await owner.call('POST', `/api/environments/${prod.id}/mail/publish-dns`)).status).toBe(409);
    } finally { ctx.dns.local = former; await ctx.db.query(`DELETE FROM dns_zones`); }
  });

  it('a panel that only has the address of a wildcard record keeps it, or gets it back', async () => {
    const zone = { records: [{ id: '1', type: 'A', name: '*.agence.ci', content: IP, ttl: 1, proxied: true }] as any[] };
    const former = { local: ctx.dns.local, a: dns.a, txt: dns.txt, soa: [...dns.soa] };
    ctx.dns.local = { kind: 'local', listRecords: async () => zone.records, createRecord: async (_z: any, r: any) => { zone.records.push({ ...r, id: String(zone.records.length + 1) }); return r; }, updateRecord: async (_z: any, id: string, r: any) => { Object.assign(zone.records.find((x) => x.id === id), r); }, deleteRecord: async () => undefined };
    await ctx.db.query(`INSERT INTO dns_zones (provider, name, provider_ref) VALUES ('local','agence.ci','z1')`);
    // DNS answers from the zone, with its wildcard.
    const node = (h: string) => zone.records.some((r) => r.name === h || r.name.endsWith(`.${h}`));
    const at = (h: string, type: string) => !h.endsWith('.agence.ci') ? [] : zone.records.filter((r) => r.type === type && r.name === (node(h) ? h : '*.agence.ci')).map((r) => r.content);
    dns.a = new Proxy({}, { get: (_o, h) => { const v = at(String(h), 'A'); return v.length ? v : undefined; } }) as any;
    dns.txt = new Proxy({}, { get: (_o, h) => { const v = at(String(h), 'TXT'); return v.length ? v : undefined; } }) as any;
    dns.soa.clear(); dns.soa.add('agence.ci');
    try {
      const check = async () => (await admin.call('POST', '/api/settings/mail/direct/check')).body.direct;
      expect((await check()).check.dns.wildcard).toBe('maybe');
      const after = (await admin.call('POST', '/api/settings/mail/direct/publish-dns')).body.direct;
      expect(zone.records[1]).toMatchObject({ type: 'A', name: 'panel.agence.ci', content: IP, proxied: true });
      expect(after.check.dns).toMatchObject({ ready: true, wildcard: null });
      // The same records added by hand, without the address.
      zone.records.splice(1, 1);
      const lost = await check();
      expect(lost.check.dns).toMatchObject({ ready: false, wildcard: 'lost' });
      expect(lost.can_publish).toBe(true);
      expect((await admin.call('POST', '/api/settings/mail/direct/publish-dns')).body.direct.check.dns.wildcard).toBe(null);
    } finally {
      ctx.dns.local = former.local; dns.a = former.a; dns.txt = former.txt; dns.soa.clear(); former.soa.forEach((s) => dns.soa.add(s));
      await ctx.db.query(`DELETE FROM dns_zones`);
    }
  });

  it('mailboxes opened later on a sending domain keep its key', async () => {
    const key = (await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.sending.dns.records.find((r: any) => r.id === 'dkim');
    const d = (await owner.call('POST', '/api/mail/domains', { domain: 'boutique.ci' })).body;
    const rec = (await owner.call('GET', `/api/mail/domains/${d.id}`)).body.records.find((r: any) => r.name.includes('_domainkey'));
    expect(`${rec.name}.boutique.ci`).toBe(key.name);
    expect(rec.value).toBe(key.value);
  });
});

describe('small parts', () => {
  it('SPF', () => {
    expect(spfWith([], IP)).toBe(`v=spf1 ip4:${IP} ~all`);
    expect(spfWith(['v=spf1 mx ~all', 'v=spf1 include:x ~all'], IP)).toBe(`v=spf1 ip4:${IP} mx include:x ~all`);
    expect(spfWith([`v=spf1 ip4:${IP} -all`], IP)).toBe(`v=spf1 ip4:${IP} -all`);
    expect(spfWith(['v=spf1 redirect=_spf.x.ci'], IP)).toBe(`v=spf1 ip4:${IP} redirect=_spf.x.ci`);
  });
  it('messages of PHP: line ends, long lines, date, identifier, blind copies', () => {
    const m = prepareMessage(Buffer.from(`From: a@b.ci\nBcc: x@y.ci,\n z@y.ci\nSubject: s\n\n${'a'.repeat(2500)}\nfin`), 'a@b.ci'), out = `${m.head}\r\n${m.body.toString('latin1')}`;
    // The header itself: the random identifier may well contain "bcc".
    expect(out).not.toMatch(/^bcc:|[xz]@y\.ci/im);
    expect(out).toMatch(/\r\nDate: .*\+0000\r\nMessage-ID: <[^>]+@b\.ci>\r\n\r\n/);
    expect(Math.max(...out.split('\r\n').map((l) => l.length))).toBeLessThanOrEqual(998);
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    expect(out.endsWith('fin\r\n')).toBe(true);
  });
  it('old rows go', async () => {
    const id = await openMessage(ctx.db, { sender: 'c@boutique.ci', signAs: 'boutique.ci', recipients: ['a@client.test'] });
    await purgeMailQueue(ctx.db);
    expect((await ctx.db.query(`SELECT 1 FROM mail_queue WHERE id=$1`, [id])).rows).toHaveLength(1);
    await purgeMailQueue(ctx.db, new Date(Date.now() + 2 * 3600_000));
    expect((await ctx.db.query(`SELECT 1 FROM mail_queue WHERE id=$1`, [id])).rows).toHaveLength(0);
  });
});
