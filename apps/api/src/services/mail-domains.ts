/** Creation of a hosted mail domain, shared by the Mailboxes page and the migration from another host. */
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { encryptSecret, HttpError } from '../lib/core.js';
import { reservedHosts } from '../lib/domain-claims.js';
import { t } from '../lib/i18n.js';
import { directSender, directSettings, signingKey } from './mail-direct.js';

/** Refuses a domain that already has mailboxes here, or used by another customer's site (it would capture their mail). */
export async function assertMailDomainFree(ctx: Ctx, clientId: number, domain: string) {
  if ((await ctx.db.query(`SELECT 1 FROM mail_domains WHERE domain=$1`, [domain])).rows.length) throw new HttpError(409, t('This mail domain already exists'));
  const other = (await ctx.db.query(`SELECT 1 FROM environments e JOIN sites s ON s.id=e.site_id, jsonb_array_elements_text(e.domains) x
                                      WHERE s.client_id <> $1 AND (x = $2 OR x LIKE '%.' || $2)`, [clientId, domain])).rows.length;
  if (other) throw new HttpError(409, t('This domain is used by another customer\'s site'));
}

/**
 * The panel's own names (its address, the sender of its mail), their subdomains and the domain above them: mailboxes there
 * would let a customer write as the hosting team. Only the team can open them.
 */
export async function assertNotPanelDomain(ctx: Ctx, domain: string) {
  const own = [...reservedHosts(ctx.cfg.publicUrl)];
  const sender = directSender(ctx.cfg, await directSettings(ctx.db));
  if (sender) own.push(sender.domain);
  if (own.some((h) => h === domain || h.endsWith(`.${domain}`) || domain.endsWith(`.${h}`))) throw new HttpError(409, t('This domain belongs to the hosting team: ask them to open its mailboxes'));
}

/** The key of a mail domain that goes away stays the customer's: their site may still sign with it. */
export const keepSigningKey = (q: Queryable, domainId: number) => q.query(
  `INSERT INTO mail_signing_keys (domain, client_id, dkim_selector, dkim_public, dkim_private_enc) SELECT domain, client_id, dkim_selector, dkim_public, dkim_private_enc FROM mail_domains WHERE id=$1
    ON CONFLICT (domain, (COALESCE(client_id, 0))) DO UPDATE SET dkim_selector=EXCLUDED.dkim_selector, dkim_public=EXCLUDED.dkim_public, dkim_private_enc=EXCLUDED.dkim_private_enc`, [domainId]);

export async function createMailDomain(ctx: Ctx, clientId: number, domain: string): Promise<{ id: number; domain: string; client_id: number }> {
  await assertMailDomainFree(ctx, clientId, domain);
  // The key this server may already sign the domain's mail with: its DNS record stays valid.
  const { selector, publicKey, privatePem } = await signingKey(ctx.db, ctx.cfg.appKey, domain, clientId);
  await ctx.mailServer.ensureDomain(domain, { selector, privateKeyPem: privatePem });
  return (await ctx.db.query(`INSERT INTO mail_domains (client_id, domain, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,$2,$3,$4,$5) RETURNING id, domain, client_id`,
    [clientId, domain, selector, publicKey, encryptSecret(ctx.cfg.appKey, privatePem)])).rows[0];
}
