/** Creation of a hosted mail domain, shared by the Mailboxes page and the migration from another host. */
import { generateKeyPairSync } from 'node:crypto';
import type { Ctx } from '../app-context.js';
import { encryptSecret, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

/** DKIM selector of new mail domains (domains added earlier keep theirs, already published in their DNS). */
const DKIM_SELECTOR = 'navirack';

/** Refuses a domain that already has mailboxes here, or used by another customer's site (it would capture their mail). */
export async function assertMailDomainFree(ctx: Ctx, clientId: number, domain: string) {
  if ((await ctx.db.query(`SELECT 1 FROM mail_domains WHERE domain=$1`, [domain])).rows.length) throw new HttpError(409, t('This mail domain already exists'));
  const other = (await ctx.db.query(`SELECT 1 FROM environments e JOIN sites s ON s.id=e.site_id, jsonb_array_elements_text(e.domains) x
                                      WHERE s.client_id <> $1 AND (x = $2 OR x LIKE '%.' || $2)`, [clientId, domain])).rows.length;
  if (other) throw new HttpError(409, t('This domain is used by another customer\'s site'));
}

export async function createMailDomain(ctx: Ctx, clientId: number, domain: string): Promise<{ id: number; domain: string; client_id: number }> {
  await assertMailDomainFree(ctx, clientId, domain);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  await ctx.mailServer.ensureDomain(domain, { selector: DKIM_SELECTOR, privateKeyPem: priv });
  return (await ctx.db.query(`INSERT INTO mail_domains (client_id, domain, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,$2,$3,$4,$5) RETURNING id, domain, client_id`,
    [clientId, domain, DKIM_SELECTOR, pub, encryptSecret(ctx.cfg.appKey, priv)])).rows[0];
}
