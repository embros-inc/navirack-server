/**
 * Hosted mailboxes: mail domains (DKIM key, DNS records and checks, catch-all), mailboxes (password, quota,
 * on/off), aliases and distribution lists. Managed by staff and by the owner of the client account.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { generateKeyPairSync } from 'node:crypto';
import { promises as dnsp } from 'node:dns';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, isStaff } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { assertStrongPassword, hashPassword } from '../services/auth.js';
import { mergeSpf } from './mail.js';
import { t } from '../lib/i18n.js';

/** DKIM selector of new mail domains (domains added earlier keep theirs, already published in their DNS). */
const DKIM_SELECTOR = 'navirack';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
const LOCAL = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
export const mailHost = () => process.env.MAIL_HOSTNAME ?? 'mail.example.invalid';

export type MailResolver = { resolveMx(h: string): Promise<{ exchange: string; priority: number }[]>; resolveTxt(h: string): Promise<string[][]> };

/** Records the customer publishes at the domain's DNS provider. */
export function mailRecords(domain: string, selector: string, publicKeyB64: string, existingSpf?: string) {
  const host = mailHost();
  const spfExtra = process.env.MAIL_SPF_INCLUDE ? ` ${process.env.MAIL_SPF_INCLUDE}` : '';
  return [
    { type: 'MX', name: '@', value: `10 ${host}`, purpose: t('Incoming e-mail') },
    { type: 'TXT', name: '@', value: mergeSpf(existingSpf, `mx${spfExtra}`), purpose: t('SPF: servers allowed to send') },
    { type: 'TXT', name: `${selector}._domainkey`, value: `v=DKIM1; k=rsa; p=${publicKeyB64}`, purpose: t('DKIM: message signature') },
    { type: 'TXT', name: '_dmarc', value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${domain}`, purpose: t('DMARC: policy on failure') },
    { type: 'CNAME', name: 'autoconfig', value: host, purpose: 'Configuration automatique (Thunderbird…)' },
    { type: 'CNAME', name: 'autodiscover', value: host, purpose: 'Configuration automatique (Outlook…)' },
    { type: 'SRV', name: '_submissions._tcp', value: `0 1 465 ${host}`, purpose: t('Sending (mail apps)') },
    { type: 'SRV', name: '_imaps._tcp', value: `0 1 993 ${host}`, purpose: 'Lecture IMAP' },
  ];
}

export async function checkMailDomain(domain: string, selector: string, publicKeyB64: string, resolver: MailResolver = dnsp) {
  const txt = async (h: string) => { try { return (await resolver.resolveTxt(h)).map((r) => r.join('')); } catch { return []; } };
  let mx: { exchange: string; priority: number }[] = [];
  try { mx = await resolver.resolveMx(domain); } catch { /* none */ }
  const spfs = (await txt(domain)).filter((r) => r.toLowerCase().startsWith('v=spf1'));
  const dkim = (await txt(`${selector}._domainkey.${domain}`)).join('');
  const dmarc = (await txt(`_dmarc.${domain}`)).find((r) => r.toLowerCase().startsWith('v=dmarc1'));
  const host = mailHost().toLowerCase();
  return {
    mx: { ok: mx.some((m) => m.exchange.toLowerCase().replace(/\.$/, '') === host), found: mx.map((m) => `${m.priority} ${m.exchange}`) },
    spf: { ok: spfs.length === 1 && /\bmx\b/.test(spfs[0]), found: spfs, duplicate: spfs.length > 1 },
    dkim: { ok: dkim.replace(/\s/g, '').includes(publicKeyB64.slice(0, 60)), found: dkim ? t('present') : null },
    dmarc: { ok: !!dmarc, found: dmarc ?? null },
    spfExisting: spfs[0],
  };
}

export function registerMailboxes(app: FastifyInstance, ctx: Ctx, opts: { resolver?: MailResolver } = {}) {
  const { db } = ctx;
  const ms = () => ctx.mailServer;
  const log = (a: Actor, clientId: number, action: string, details: Record<string, unknown>, ip: string) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip, clientId, action: `mail.${action}`, details });

  const canManage = async (a: Actor, clientId: number) => {
    if (isStaff(a)) { await assertNotPrivateForStaff(db, a, clientId); return; }
    if (a.clientId !== clientId) throw notFound();
    if (a.clientRole !== 'owner' && !a.mailAccess) throw forbidden();
  };
  async function domainFor(a: Actor, domainId: number) {
    const d = (await db.query(`SELECT d.*, c.status AS client_status FROM mail_domains d JOIN clients c ON c.id=d.client_id WHERE d.id=$1`, [domainId])).rows[0];
    if (!d) throw notFound('Domaine');
    await canManage(a, d.client_id);
    return d;
  }
  const planOfClient = async (clientId: number) => (await db.query(`SELECT p.* FROM plans p JOIN clients c ON c.plan_id=p.id WHERE c.id=$1`, [clientId])).rows[0];
  const addressTaken = async (address: string) =>
    (await db.query(`SELECT 1 FROM mailboxes WHERE address=$1 UNION ALL SELECT 1 FROM mail_aliases WHERE address=$1`, [address])).rows.length > 0;

  // ---------------------------------------------------------------- domains
  app.get('/api/mail/domains', async (req) => {
    const a = me(req);
    const q = req.query as { client_id?: string };
    const clientId = isStaff(a) ? (q.client_id ? Number(q.client_id) : null) : a.clientId;
    if (!isStaff(a) && a.clientRole !== 'owner' && !a.mailAccess) throw forbidden();
    return (await db.query(
      `SELECT d.id, d.domain, d.active, d.client_id, c.name AS client, d.created_at,
              (SELECT count(*)::int FROM mailboxes m WHERE m.domain_id=d.id) AS mailboxes,
              (SELECT count(*)::int FROM mail_aliases x WHERE x.domain_id=d.id) AS aliases
         FROM mail_domains d JOIN clients c ON c.id=d.client_id
        WHERE ($1::int IS NULL OR d.client_id=$1) AND NOT ($2::boolean AND c.private) ORDER BY d.domain`, [clientId, isStaff(a)])).rows;
  });

  app.post('/api/mail/domains', async (req) => {
    const a = me(req);
    const b = z.object({ client_id: z.number().int().optional(), domain: z.string().max(253) }).parse(req.body);
    const clientId = isStaff(a) ? b.client_id : a.clientId;
    if (!clientId) throw new HttpError(422, 'Client requis');
    await canManage(a, clientId);
    const domain = b.domain.trim().toLowerCase().replace(/\.$/, '');
    if (!DOMAIN.test(domain)) throw new HttpError(422, 'Domaine invalide');
    if ((await db.query(`SELECT 1 FROM mail_domains WHERE domain=$1`, [domain])).rows.length) throw new HttpError(409, t('This mail domain already exists'));
    // A domain used by another client's site cannot get mailboxes here (it would capture their mail).
    const other = (await db.query(`SELECT 1 FROM environments e JOIN sites s ON s.id=e.site_id, jsonb_array_elements_text(e.domains) x
                                    WHERE s.client_id <> $1 AND (x = $2 OR x LIKE '%.' || $2)`, [clientId, domain])).rows.length;
    if (other) throw new HttpError(409, t('This domain is used by another customer\'s site'));
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await ms().ensureDomain(domain, { selector: DKIM_SELECTOR, privateKeyPem: priv });
    const d = (await db.query(`INSERT INTO mail_domains (client_id, domain, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,$2,$3,$4,$5) RETURNING id, domain, client_id`,
      [clientId, domain, DKIM_SELECTOR, pub, encryptSecret(ctx.cfg.appKey, priv)])).rows[0];
    await log(a, clientId, 'domain_added', { domain }, req.ip);
    return d;
  });

  app.get('/api/mail/domains/:id', async (req) => {
    const a = me(req);
    const d = await domainFor(a, id.parse((req.params as { id: string }).id));
    const mailboxes = (await db.query(`SELECT id, address, display_name, quota_mb, active, created_at FROM mailboxes WHERE domain_id=$1 ORDER BY address`, [d.id])).rows;
    const usage = mailboxes.length ? await ms().usage(mailboxes.map((m: any) => m.address)).catch(() => ({} as Record<string, number>)) : {};
    for (const m of mailboxes) m.used_mb = usage[m.address] ?? null;
    const aliases = (await db.query(
      `SELECT x.id, x.address, x.mailbox_ids, (SELECT array_agg(m.address ORDER BY m.address) FROM mailboxes m WHERE m.id = ANY(x.mailbox_ids)) AS targets
         FROM mail_aliases x WHERE x.domain_id=$1 ORDER BY x.address`, [d.id])).rows;
    const dns = await checkMailDomain(d.domain, d.dkim_selector, d.dkim_public, opts.resolver);
    const plan = await planOfClient(d.client_id);
    const used = Number((await db.query(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains x ON x.id=m.domain_id WHERE x.client_id=$1`, [d.client_id])).rows[0].n);
    return {
      id: d.id, domain: d.domain, client_id: d.client_id, active: d.active, catch_all: d.catch_all,
      mailboxes, aliases, dns, records: mailRecords(d.domain, d.dkim_selector, d.dkim_public, dns.spfExisting),
      limits: { mailboxes: plan.mailboxes_max, used, quota_mb: plan.mailbox_quota_mb },
      server: { host: mailHost(), configured: !!process.env.MAIL_HOSTNAME, driver: ctx.mailServer.name, imap: 993, smtp: 465, webmail: process.env.MAIL_WEBMAIL_URL ?? null },
    };
  });

  app.delete('/api/mail/domains/:id', async (req) => {
    const a = me(req);
    const d = await domainFor(a, id.parse((req.params as { id: string }).id));
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== d.domain) throw new HttpError(422, t('Type “{domain}” to confirm', { domain: d.domain }));
    const boxes = (await db.query(`SELECT address FROM mailboxes WHERE domain_id=$1`, [d.id])).rows.map((r: any) => r.address);
    await db.query(`DELETE FROM mail_domains WHERE id=$1`, [d.id]);
    for (const addr of boxes) await ms().purgeAccount(addr);
    await ms().removeDomain(d.domain);
    await log(a, d.client_id, 'domain_removed', { domain: d.domain, mailboxes: boxes.length }, req.ip);
    return { ok: true, deletedMailboxes: boxes.length };
  });

  app.put('/api/mail/domains/:id/catch-all', async (req) => {
    const a = me(req);
    const d = await domainFor(a, id.parse((req.params as { id: string }).id));
    const b = z.object({ mailbox_id: z.number().int().nullable() }).parse(req.body);
    let address: string | null = null;
    if (b.mailbox_id) {
      address = (await db.query(`SELECT address FROM mailboxes WHERE id=$1 AND domain_id=$2`, [b.mailbox_id, d.id])).rows[0]?.address ?? null;
      if (!address) throw new HttpError(422, t('Unknown mailbox on this domain'));
    }
    await ms().setCatchAll(d.domain, address);
    await db.query(`UPDATE mail_domains SET catch_all=$2 WHERE id=$1`, [d.id, address]);
    await log(a, d.client_id, 'catch_all', { domain: d.domain, to: address }, req.ip);
    return { ok: true };
  });

  // ---------------------------------------------------------------- mailboxes
  const mailboxBody = z.object({
    local: z.string().trim().toLowerCase().regex(LOCAL, t('Invalid part before @ (letters, digits, . _ + -)')),
    display_name: z.string().trim().max(120).default(''),
    password: z.string().max(200),
    quota_mb: z.number().int().min(100),
  });

  app.post('/api/mail/domains/:id/mailboxes', async (req) => {
    const a = me(req);
    const d = await domainFor(a, id.parse((req.params as { id: string }).id));
    if (d.client_status !== 'active') throw new HttpError(423, 'Client suspendu');
    const b = mailboxBody.parse(req.body);
    const plan = await planOfClient(d.client_id);
    const used = Number((await db.query(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains x ON x.id=m.domain_id WHERE x.client_id=$1`, [d.client_id])).rows[0].n);
    if (used >= plan.mailboxes_max) throw new HttpError(422, t('The plan allows {mailboxes_max} mailboxes; they are all in use.', { mailboxes_max: plan.mailboxes_max }));
    if (b.quota_mb > plan.mailbox_quota_mb) throw new HttpError(422, t('Maximum mailbox size in this plan: {mailbox_quota_mb} MB', { mailbox_quota_mb: plan.mailbox_quota_mb }), { quota_mb: `≤ ${plan.mailbox_quota_mb}` });
    assertStrongPassword(b.password);
    const address = `${b.local}@${d.domain}`;
    if (await addressTaken(address)) throw new HttpError(409, t('{address} already exists', { address }));
    const m = (await db.query(`INSERT INTO mailboxes (domain_id, address, display_name, password_hash, quota_mb) VALUES ($1,$2,$3,$4,$5) RETURNING id, address, display_name, quota_mb, active`,
      [d.id, address, b.display_name, await hashPassword(b.password), b.quota_mb])).rows[0];
    await ms().setQuota(address, b.quota_mb);
    await log(a, d.client_id, 'mailbox_created', { address, quota_mb: b.quota_mb }, req.ip);
    return m;
  });

  async function mailboxFor(a: Actor, mailboxId: number) {
    const m = (await db.query(`SELECT m.*, d.client_id, d.domain FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE m.id=$1`, [mailboxId])).rows[0];
    if (!m) throw notFound(t('Mailbox'));
    await canManage(a, m.client_id);
    return m;
  }

  app.patch('/api/mailboxes/:id', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as { id: string }).id));
    const b = z.object({ display_name: z.string().trim().max(120).optional(), quota_mb: z.number().int().min(100).optional(), active: z.boolean().optional(), password: z.string().max(200).optional() }).parse(req.body);
    if (b.quota_mb) {
      const plan = await planOfClient(m.client_id);
      if (b.quota_mb > plan.mailbox_quota_mb) throw new HttpError(422, t('Maximum mailbox size in this plan: {mailbox_quota_mb} MB', { mailbox_quota_mb: plan.mailbox_quota_mb }));
      await ms().setQuota(m.address, b.quota_mb);
    }
    let hash: string | null = null;
    if (b.password) { assertStrongPassword(b.password); hash = await hashPassword(b.password); }
    const r = (await db.query(`UPDATE mailboxes SET display_name=COALESCE($2,display_name), quota_mb=COALESCE($3,quota_mb), active=COALESCE($4,active), password_hash=COALESCE($5,password_hash)
                                WHERE id=$1 RETURNING id, address, display_name, quota_mb, active`, [m.id, b.display_name ?? null, b.quota_mb ?? null, b.active ?? null, hash])).rows[0];
    // Without it, a suspended mailbox or a former password would still open the mailbox for a while.
    if (b.password || b.active !== undefined) await ms().accountsChanged();
    await log(a, m.client_id, b.password ? 'mailbox_password' : 'mailbox_updated', { address: m.address, ...(b.quota_mb ? { quota_mb: b.quota_mb } : {}), ...(b.active !== undefined ? { active: b.active } : {}) }, req.ip);
    return r;
  });

  app.delete('/api/mailboxes/:id', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as { id: string }).id));
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== m.address) throw new HttpError(422, t('Type “{address}” to confirm', { address: m.address }));
    await db.tx(async (q) => {
      await q.query(`UPDATE mail_aliases SET mailbox_ids = array_remove(mailbox_ids, $1) WHERE $1 = ANY(mailbox_ids)`, [m.id]);
      await q.query(`DELETE FROM mail_aliases WHERE cardinality(mailbox_ids) = 0`);
      await q.query(`DELETE FROM mailboxes WHERE id=$1`, [m.id]);
      await q.query(`UPDATE mail_domains SET catch_all=NULL WHERE catch_all=$1`, [m.address]);
    });
    await ms().purgeAccount(m.address);
    await log(a, m.client_id, 'mailbox_deleted', { address: m.address }, req.ip);
    return { ok: true };
  });

  // ---------------------------------------------------------------- aliases and lists
  app.post('/api/mail/domains/:id/aliases', async (req) => {
    const a = me(req);
    const d = await domainFor(a, id.parse((req.params as { id: string }).id));
    const b = z.object({ local: z.string().trim().toLowerCase().regex(LOCAL), mailbox_ids: z.array(z.number().int()).min(1).max(100) }).parse(req.body);
    const ids = [...new Set(b.mailbox_ids)];
    const ok = Number((await db.query(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains x ON x.id=m.domain_id WHERE m.id = ANY($1::int[]) AND x.client_id=$2`, [ids, d.client_id])).rows[0].n);
    if (ok !== ids.length) throw new HttpError(422, t('Invalid recipients (this customer\'s mailboxes only)'));
    const address = `${b.local}@${d.domain}`;
    if (await addressTaken(address)) throw new HttpError(409, t('{address} already exists', { address }));
    const r = (await db.query(`INSERT INTO mail_aliases (domain_id, address, mailbox_ids) VALUES ($1,$2,$3) RETURNING id, address, mailbox_ids`, [d.id, address, ids])).rows[0];
    await ms().accountsChanged();
    await log(a, d.client_id, 'alias_created', { address, targets: ids.length }, req.ip);
    return r;
  });

  app.delete('/api/mail/aliases/:id', async (req) => {
    const a = me(req);
    const x = (await db.query(`SELECT x.*, d.client_id FROM mail_aliases x JOIN mail_domains d ON d.id=x.domain_id WHERE x.id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!x) throw notFound('Alias');
    await canManage(a, x.client_id);
    await db.query(`DELETE FROM mail_aliases WHERE id=$1`, [x.id]);
    await ms().accountsChanged();
    await log(a, x.client_id, 'alias_deleted', { address: x.address }, req.ip);
    return { ok: true };
  });
}
