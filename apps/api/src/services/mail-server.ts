/**
 * Links the mail server to the panel (`navirack mail-setup`: installation, update, server rebuilt from a backup). What
 * Stalwart does not read from the panel's SQL views is given to it again: domains and their DKIM keys, catch-all
 * addresses, quotas, mailbox rules.
 */
import type { Queryable } from '../db/index.js';
import { decryptSecret } from '../lib/core.js';
import { buildSieve } from '../lib/sieve.js';
import { type MailServer, type StalwartOptions, StalwartMailServer } from '../mailserver.js';

export async function linkMailServer(db: Queryable, appKey: Buffer, o: StalwartOptions, hostname: string, roPassword: string) {
  const server = new StalwartMailServer(o);
  // It was just started, or restarted.
  for (let i = 0; !(await server.ping()).ok && i < 60; i++) await new Promise((r) => setTimeout(r, 1000));
  const state = await server.setup({ hostname, database: { host: 'navirack-postgres', port: 5432, name: 'navirack', user: 'navirack_mail_ro', password: roPassword } });
  return state === 'restart' ? { state } : { state, ...(await syncMailServer(db, appKey, server)) };
}

export async function syncMailServer(db: Queryable, appKey: Buffer, server: MailServer) {
  const errors: string[] = [];
  const step = async (what: string, f: () => Promise<unknown>) => { try { await f(); } catch (e) { errors.push(`${what}: ${(e as Error).message}`); } };
  const domains = (await db.query(`SELECT * FROM mail_domains ORDER BY id`)).rows;
  for (const d of domains) await step(d.domain, () => server.ensureDomain(d.domain, { selector: d.dkim_selector, privateKeyPem: decryptSecret(appKey, d.dkim_private_enc) }));
  const boxes = (await db.query(`SELECT m.* FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE m.active AND d.active ORDER BY m.id`)).rows;
  for (const m of boxes) {
    await step(m.address, async () => {
      await server.setQuota(m.address, m.quota_mb);
      if (m.sieve_updated_at) await server.setSieve(m.address, buildSieve(m));
    });
  }
  for (const d of domains) if (d.catch_all) await step(d.domain, () => server.setCatchAll(d.domain, d.catch_all));
  return { domains: domains.length, mailboxes: boxes.length, errors: errors.slice(0, 20) };
}
