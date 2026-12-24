import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { flushOutbox, type MailMessage } from './services/mail.js';

let db: any;
let failure: Error | null = null;
let tries = 0;
const sent: string[] = [];
const mailer = { async send(m: MailMessage) { tries++; if (failure) throw failure; sent.push(m.subject); } };
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET' });
const add = (subject: string, template = 'site.down', age = '0 seconds') =>
  db.query(`INSERT INTO mail_outbox (to_address, template, subject, body, created_at) VALUES ('ops@navirack.test',$1,$2,'code 123456',now() - $3::interval)`, [template, subject, age]);
const row = async (subject: string) => (await db.query(`SELECT *, extract(epoch FROM locked_until - now())::int AS wait FROM mail_outbox WHERE subject=$1`, [subject])).rows[0];
const elapse = () => db.query(`UPDATE mail_outbox SET locked_until=NULL WHERE status='queued'`);

beforeAll(async () => {
  const built = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: mailer as any, pollMs: 0 });
  db = built.ctx.db;
  await seed(db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await db.query('DELETE FROM mail_outbox');
});

describe('mail outbox during an outage of the provider', () => {
  it('keeps an alert through a long outage, waiting longer each time, then delivers it once', async () => {
    failure = refused();
    await add('alert');
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) { await flushOutbox(db, mailer as any); waits.push((await row('alert')).wait); await elapse(); }
    expect((await row('alert')).status).toBe('queued');
    expect(waits[0]).toBeGreaterThan(5);
    expect(waits[3]).toBeGreaterThan(250);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1800);
    failure = null;
    await flushOutbox(db, mailer as any);
    await flushOutbox(db, mailer as any);
    expect(sent).toEqual(['alert']);
  });

  it('is not tried again before its wait is over', async () => {
    failure = refused();
    await add('patient');
    await flushOutbox(db, mailer as any);
    tries = 0;
    await flushOutbox(db, mailer as any);
    expect(tries).toBe(0);
  });

  it('meets an unreachable provider once per turn, without counting an attempt for the other mails', async () => {
    await db.query('DELETE FROM mail_outbox');
    for (const s of ['a', 'b', 'c']) await add(s);
    tries = 0;
    await flushOutbox(db, mailer as any);
    expect(tries).toBe(1);
    expect((await row('c')).attempts).toBe(0);
    expect((await row('c')).wait).toBeNull();
  });

  it('one refused address does not hold the other mails', async () => {
    await db.query('DELETE FROM mail_outbox');
    failure = Object.assign(new Error('550 no such user'), { code: 'EENVELOPE' });
    await add('a'); await add('b');
    tries = 0;
    await flushOutbox(db, mailer as any);
    expect(tries).toBe(2);
  });

  it.each([
    ['an unknown address', { code: 'EENVELOPE', responseCode: 550 }, 5],
    ['a cut that may have followed the acceptance', { code: 'ETIMEDOUT' }, 8],
    ['a busy provider', { code: 'EENVELOPE', responseCode: 421 }, null],
    ['a wrong relay password', { code: 'EAUTH', responseCode: 535 }, null],
  ])('limits the attempts by kind of failure: %s', async (_n, props, limit) => {
    await db.query('DELETE FROM mail_outbox');
    failure = Object.assign(new Error('refused'), props);
    await add('x'); tries = 0;
    for (let i = 0; i < 12; i++) { await flushOutbox(db, mailer as any); await elapse(); }
    expect(tries).toBe(limit ?? 12);
    expect((await row('x')).status).toBe(limit ? 'failed' : 'queued');
  });

  it('gives up after a day, and never sends an expired one-time code', async () => {
    await db.query('DELETE FROM mail_outbox');
    await add('old', 'site.down', '25 hours');
    await flushOutbox(db, mailer as any);
    expect((await row('old')).status).toBe('failed');
    failure = null; tries = 0;
    await add('code', 'account.login_code', '11 minutes');
    await flushOutbox(db, mailer as any);
    expect(tries).toBe(0);
    expect((await row('code')).status).toBe('failed');
    expect((await row('code')).body).not.toContain('123456');
  });
});
