/** Who may open a hosted mail domain, and what becomes of its signing key. */
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { HttpError } from '../lib/core.js';
import { reservedHosts } from '../lib/domain-claims.js';
import { t } from '../lib/i18n.js';
import { directSender, directSettings } from './mail-direct.js';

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
