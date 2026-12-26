/**
 * Moving mail domains between two Navirack servers (docs/adr/0026), beside the sites (server-move.ts).
 *
 * Old server: describes a domain with what it takes to run elsewhere (DKIM key, so that the published record stays
 * right; password hashes, so that nobody changes theirs) and gives folders and messages. Nothing there is ever changed.
 * New server: a domain chosen is a move_mails row. It is created here, then each mailbox is copied by a mail job. As mail
 * still arrives on the old server until the MX record is changed, the row is then followed: every hour, only what is new
 * is brought, until the MX has led here for two days.
 */
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { promises as dnsp } from 'node:dns';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, decryptSecret, encryptSecret, HttpError, sha256 } from '../lib/core.js';
import { messageIdOf, messageKey, type MailboxSession, type MessageMeta } from '../lib/mailstore.js';
import { antispamSchema, autoresponderSchema, buildSieve, filtersSchema } from '../lib/sieve.js';
import { t } from '../lib/i18n.js';
import { hashPassword } from './auth.js';
import { isFull, MailboxLink, whileAlive } from './mail-backup.js';
import { assertMailDomainFree } from './mail-domains.js';
import { Cancelled, type JobCtx, MAIL_LIMITS, mapFolder, readAll } from './mailjobs.js';
import { ask, askBytes, linkOf, Unreachable } from './server-move.js';
import { describeCustomer, linksOf, putCustomer, putPeople } from './server-move-customers.js';
import { customerShape, MAIL_BATCH, mailPasswordHash } from './server-move-checks.js';

export const MAIL_MOVE = {
  /** Messages of one answer: a bigger message travels alone. */
  batchBytes: 8 * 1048576, batchCount: MAIL_BATCH as number, page: 1000,
  followMin: 60, settledHours: 48, maxTries: 48,
  /** An idle connection to a mailbox of the old server is closed after this. */
  idleMs: 60_000,
  resolver: dnsp as MxResolver,
};

const mailHost = () => process.env.MAIL_HOSTNAME ?? null;

// ---------------------------------------------------------------- old server: answers

/** The mail domains of the inventory: the customers' own mailboxes, never those of a private customer. */
export async function mailInventory(ctx: Ctx) {
  const rows = (await ctx.db.query(
    `SELECT d.id, d.domain, d.client_id, (SELECT count(*)::int FROM mailboxes m WHERE m.domain_id=d.id) AS mailboxes,
            (SELECT COALESCE(array_agg(m.address), '{}') FROM mailboxes m WHERE m.domain_id=d.id) AS addresses
       FROM mail_domains d JOIN clients c ON c.id=d.client_id WHERE NOT c.private AND c.status <> 'terminated' ORDER BY d.domain`)).rows;
  // The size is a comfort: a mail server that does not answer must not hide the domains.
  const used = rows.length ? await ctx.mailServer.usage(rows.flatMap((r: any) => r.addresses)).catch(() => null) : null;
  return rows.map(({ addresses, ...r }: any) => ({ ...r, used_mb: used && addresses.reduce((n: number, a: string) => n + (used[a] ?? 0), 0) }));
}

interface Opened { session: Promise<MailboxSession>; last: Promise<unknown>; timer?: NodeJS.Timeout }
const noted = new Set<string>();
const opened = new Map<string, Opened>();
/** One connection per mailbox, kept a moment for the next request; the requests of a mailbox follow each other on it. */
async function onMailbox<T>(ctx: Ctx, address: string, work: (s: MailboxSession) => Promise<T>): Promise<T> {
  let o = opened.get(address);
  if (!o) {
    o = { session: ctx.mailServer.openMailbox(address), last: Promise.resolve() };
    o.session.catch(() => undefined);
    opened.set(address, o);
  }
  const mine = o;
  const drop = () => { clearTimeout(mine.timer); if (opened.get(address) === mine) opened.delete(address); void mine.session.then((s) => s.close()).catch(() => undefined); };
  clearTimeout(mine.timer);
  const run = mine.last.catch(() => undefined).then(async () => work(await mine.session));
  mine.last = run;
  try { return await run; } catch (e) { drop(); throw e; } finally {
    if (opened.get(address) === mine && mine.last === run) { clearTimeout(mine.timer); mine.timer = setTimeout(drop, MAIL_MOVE.idleMs); mine.timer.unref(); }
  }
}

/** Closes the connections kept for the next request. */
export function closeIdleMailboxes() { for (const [k, o] of opened) { clearTimeout(o.timer); opened.delete(k); void o.session.then((s) => s.close()).catch(() => undefined); } }

/** Answers a request about mail: a document, or messages as bytes (a header, then the messages one after the other). */
export async function answerMail(ctx: Ctx, code: any, b: { op: string; mail?: number; folder?: string; after?: number; uids?: number[] }, ip: string): Promise<{ doc: unknown } | { bytes: Buffer }> {
  const { db } = ctx;
  if (b.op === 'mail') {
    const d = (await db.query(`SELECT d.*, c.private FROM mail_domains d JOIN clients c ON c.id=d.client_id WHERE d.id=$1`, [b.mail ?? 0])).rows[0];
    if (!d || d.private) throw new HttpError(404, t('This mail domain is no longer on the old server'));
    if (!noted.has(`${code.id}:d${d.id}`)) {
      noted.add(`${code.id}:d${d.id}`);
      await audit(db, { ip, clientId: d.client_id, action: 'move.mail_read', details: { domain: d.domain, code: code.id } });
    }
    return { doc: await describeMail(ctx, d) };
  }
  const m = (await db.query(`SELECT m.id, m.address, m.active, d.client_id, c.private FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id JOIN clients c ON c.id=d.client_id WHERE m.id=$1`, [b.mail ?? 0])).rows[0];
  if (!m || m.private) throw new HttpError(404, t('This mailbox is no longer on the old server'));
  if (b.op === 'mailFolders') {
    if (!m.active && await ctx.mailServer.hasAccount?.(m.address) === false) return { doc: [] };
    return { doc: await onMailbox(ctx, m.address, async (s) => {
      const out = [];
      for (const f of await s.listFolders()) out.push({ path: f.path, delimiter: f.delimiter, specialUse: f.specialUse ?? null, ...await s.folderStatus(f.path) });
      return out;
    }) };
  }
  const folder = b.folder ?? 'INBOX';
  if (b.op === 'mailList') {
    return { doc: await onMailbox(ctx, m.address, async (s) => {
      const messages: MessageMeta[] = [];
      for await (const x of s.listMessages(folder, b.after ?? 0)) { messages.push(x); if (messages.length > MAIL_MOVE.page) break; }
      return { messages: messages.slice(0, MAIL_MOVE.page), more: messages.length > MAIL_MOVE.page };
    }) };
  }
  if (!b.uids) throw new HttpError(422, t('Invalid data'));
  // Said once for each mailbox, not at every request.
  if (!noted.has(`${code.id}:${m.id}`)) {
    noted.add(`${code.id}:${m.id}`);
    await audit(db, { ip, clientId: m.client_id, action: 'move.mail_read', details: { address: m.address, code: code.id } });
  }
  const read = (uid: number) => onMailbox(ctx, m.address, async (s) => readAll(await s.fetchRaw(folder, uid), MAIL_LIMITS.messageBytes));
  const head: { uid: number; size?: number; error?: string; gone?: boolean }[] = [], raws: Buffer[] = [];
  let total = 0;
  for (const uid of b.uids) {
    // The rest is asked again: an answer stays small whatever sizes were expected.
    if (total >= MAIL_MOVE.batchBytes) break;
    let raw: Buffer;
    try { raw = await read(uid).catch(() => read(uid)); } catch (e) {
      // Twice, on two connections. The mailbox still opens: this message is the one at fault, not the mail server.
      const there = await onMailbox(ctx, m.address, async (s) => { for await (const x of s.listMessages(folder, uid - 1)) return x.uid === uid; return false; });
      head.push(there ? { uid, error: String((e as Error).message).slice(0, 300) } : { uid, gone: true });
      continue;
    }
    head.push({ uid, size: raw.length }); raws.push(raw); total += raw.length;
  }
  const h = Buffer.from(JSON.stringify(head)), n = Buffer.alloc(4);
  n.writeUInt32BE(h.length);
  return { bytes: Buffer.concat([n, h, ...raws]) };
}

async function describeMail(ctx: Ctx, d: any) {
  const { db } = ctx;
  const boxes = (await db.query(`SELECT * FROM mailboxes WHERE domain_id=$1 ORDER BY id`, [d.id])).rows;
  return {
    ...await describeCustomer(ctx, d.client_id, null),
    domain: { id: d.id, domain: d.domain, selector: d.dkim_selector, private_key: decryptSecret(ctx.cfg.appKey, d.dkim_private_enc), catch_all: d.catch_all },
    mailboxes: boxes.map((m: any) => ({ id: m.id, address: m.address, display_name: m.display_name, password_hash: m.password_hash, quota_mb: m.quota_mb, active: m.active,
      autoresponder: m.autoresponder, filters: m.filters ?? [], antispam: m.antispam })),
    aliases: (await db.query(`SELECT x.address, (SELECT COALESCE(array_agg(m.address ORDER BY m.id), '{}') FROM mailboxes m WHERE m.id = ANY(x.mailbox_ids)) AS targets FROM mail_aliases x WHERE x.domain_id=$1 ORDER BY x.id`, [d.id])).rows,
  };
}

// ---------------------------------------------------------------- new server: what the old one says, checked

const domainName = z.string().max(253).regex(/^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/);
const address = z.string().max(320).regex(/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?@[a-z0-9.-]{4,253}$/);
const mailShape = z.object({
  ...customerShape,
  domain: z.object({ id: z.number().int(), domain: domainName, selector: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/i), private_key: z.string().max(10_000), catch_all: z.string().max(320).nullable() }),
  mailboxes: z.array(z.object({ id: z.number().int(), address, display_name: z.string().max(500), password_hash: z.string().max(500), quota_mb: z.number().int().min(1).max(100_000_000), active: z.boolean(),
    autoresponder: z.any(), filters: z.any(), antispam: z.any() })).max(100_000),
  aliases: z.array(z.object({ address, targets: z.array(z.string().max(320)).max(10_000) })).max(100_000),
});
type MailDoc = z.infer<typeof mailShape>;
type RemoteBox = MailDoc['mailboxes'][number];

const folderList = z.array(z.object({ path: z.string().min(1).max(1000), delimiter: z.string().max(5), specialUse: z.string().max(40).nullable(), messages: z.number().int().nonnegative(), uidNext: z.number().int().nonnegative(), uidValidity: z.string().max(40) })).max(10_000);
const listShape = z.object({ more: z.boolean(), messages: z.array(z.object({ uid: z.number().int().positive(), size: z.number().int().nonnegative(), flags: z.array(z.string().max(200)).max(200), internalDate: z.coerce.date(), messageId: z.string().max(10_000).nullable() })).max(MAIL_MOVE.page) });
const headShape = z.array(z.object({ uid: z.number().int().positive(), size: z.number().int().nonnegative().optional(), error: z.string().max(300).optional(), gone: z.boolean().optional() })).max(MAIL_BATCH);

/** Messages out of an answer: each one is where the header says, or the answer is refused. */
export function unpack(b: Buffer): { uid: number; raw?: Buffer; error?: string; gone?: boolean }[] {
  const bad = () => new Error(t('The old server sent messages this server cannot read'));
  if (b.length < 4 || b.length < 4 + b.readUInt32BE(0)) throw bad();
  let at = 4 + b.readUInt32BE(0);
  const head = headShape.parse(JSON.parse(b.subarray(4, at).toString('utf8')));
  const out = head.map((h) => {
    if (h.size === undefined) return { uid: h.uid, error: h.error ?? '?', gone: h.gone };
    const raw = b.subarray(at, at + h.size);
    if (raw.length !== h.size) throw bad();
    at += h.size;
    return { uid: h.uid, raw };
  });
  if (at !== b.length) throw bad();
  return out;
}

// ---------------------------------------------------------------- new server: choosing, following, stopping

const ACTIVE = `('queued','copying','following','waiting')`;

/** Starts, or starts again, the mail domains chosen. */
export async function startMails(ctx: Ctx, a: Actor, moveId: number, remote: number[]) {
  const m = (await ctx.db.query(`SELECT * FROM moves WHERE id=$1`, [moveId])).rows[0];
  if (!m) throw new HttpError(404, t('Transfer not found'));
  linkOf(ctx, m);
  if (!mailHost()) throw new HttpError(409, t('This server has no mail server: install it first'));
  const chosen = ((m.inventory.mail ?? []) as { id: number; domain: string }[]).filter((d) => remote.includes(d.id));
  if (!chosen.length || chosen.length !== new Set(remote).size) throw new HttpError(422, t('Some of these mail domains are no longer in the list: read it again'));
  const twice = (await ctx.db.query(`SELECT x.domain FROM move_mails x JOIN moves m ON m.id=x.move_id WHERE m.source=$1 AND m.id <> $2 AND x.remote_id = ANY($3) AND x.status IN ${ACTIVE}`, [m.source, moveId, remote])).rows;
  if (twice.length) throw new HttpError(409, t('Already brought by another import of the same server: {names}', { names: twice.map((x: any) => x.domain).join(', ') }));
  let queued = 0;
  await ctx.db.tx(async (q) => {
    for (const d of chosen) {
      queued += (await q.query(`INSERT INTO move_mails (move_id, remote_id, domain, created_by, settled)
        VALUES ($1,$2,$3,$4, COALESCE((SELECT x.settled - 'created' FROM move_mails x JOIN moves o ON o.id=x.move_id WHERE o.source=$5 AND x.remote_id=$2 ORDER BY x.id DESC LIMIT 1), '{}'))
        ON CONFLICT (move_id, remote_id) DO UPDATE SET status='queued', next_at=now(), tries=0, error=NULL, mx_since=NULL, asked=TRUE, starts=move_mails.starts+1, box_tries=0, settled=move_mails.settled - 'created', created_by=EXCLUDED.created_by WHERE move_mails.status NOT IN ('queued','copying') RETURNING id`,
      [moveId, d.id, d.domain, a.id, m.source])).rows.length;
    }
    await audit(q, { actorId: a.id, ip: a.ip, action: 'move.mail_started', details: { move: moveId, domains: chosen.map((d) => d.domain).join(', ') } });
  });
  kickMailMoves(ctx);
  return { queued };
}

/** Stops the copy or the follow-up. What was copied stays. */
export async function stopMail(ctx: Ctx, a: Actor, moveId: number, id: number) {
  const r = (await ctx.db.query(`UPDATE move_mails SET status='cancelled', error=NULL WHERE id=$1 AND move_id=$2 AND status IN ${ACTIVE} RETURNING id, domain`, [id, moveId])).rows[0];
  if (!r) throw new HttpError(409, t('This copy is already over'));
  await ctx.db.query(`UPDATE mail_jobs SET status='cancelled', finished_at=now() WHERE kind='move' AND status IN ('queued','running') AND (options->>'move_mail_id')::int=$1`, [id]);
  await closeHeld(ctx, id, true);
  await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.mail_stopped', details: { move: moveId, domain: r.domain } });
  return { ok: true };
}

/** What the page shows of the mail domains of a move. */
export async function describeMails(ctx: Ctx, move: any) {
  const list = (move.inventory.mail ?? []) as { id: number; domain: string; client_id: number; mailboxes: number; used_mb: number | null }[];
  const items = (await ctx.db.query(`SELECT * FROM move_mails WHERE move_id=$1`, [move.id])).rows;
  const boxes = (await ctx.db.query(`SELECT b.*, m.address, j.status AS job, j.progress, j.error AS job_error FROM move_mailboxes b JOIN move_mails x ON x.id=b.move_mail_id JOIN mailboxes m ON m.id=b.mailbox_id
      LEFT JOIN LATERAL (SELECT status, progress, error FROM mail_jobs j WHERE j.mailbox_id=b.mailbox_id AND j.kind='move' AND (j.options->>'move_mail_id')::int=x.id ORDER BY j.id DESC LIMIT 1) j ON TRUE
     WHERE x.move_id=$1 ORDER BY m.address`, [move.id])).rows;
  const others = new Set((await ctx.db.query(
    `SELECT d.domain FROM mail_domains d WHERE d.domain = ANY($2) AND NOT EXISTS (SELECT 1 FROM move_links l WHERE l.source=$1 AND l.kind='client' AND l.local_id=d.client_id)`, [move.source, list.map((d) => d.domain)])).rows.map((r: any) => r.domain));
  return {
    ready: !!mailHost(), known: Array.isArray(move.inventory.mail),
    domains: list.map((d) => {
      const i = items.find((x: any) => x.remote_id === d.id), mine = boxes.filter((b: any) => b.move_mail_id === i?.id);
      const over = mine.filter((b: any) => ['succeeded', 'failed', 'cancelled'].includes(b.job)).length, now = mine.find((b: any) => b.job === 'running');
      const part = now ? Math.min(1, Number(now.progress?.seen ?? 0) / Math.max(1, Number(now.progress?.expected ?? 0))) : 0;
      return { ...d, blocker: others.has(d.domain) ? t('This domain already belongs to another customer of this server') : null,
        item: i ? { id: i.id, status: i.status, mail_domain_id: i.mail_domain_id, error: i.error, notes: i.notes, refused: i.settled.refused === true, first_copied_at: i.first_copied_at, last_pass_at: i.last_pass_at, mx_since: i.mx_since,
          messages: mine.reduce((n: number, b: any) => n + b.messages, 0), bytes: mine.reduce((n: number, b: any) => n + Number(b.bytes), 0),
          left: mine.filter((b: any) => b.errors.length).map((b: any) => ({ address: b.address, count: b.errors.length, first: b.errors[0].error })),
          stopped: mine.filter((b: any) => b.job === 'failed').map((b: any) => ({ address: b.address, error: b.job_error })),
          progress: i.status === 'copying' && mine.length ? { step: now ? now.address : t('Waiting for its turn'), percent: now ? Math.floor(part * 100) : null, done: over, total: mine.length } : null } : null };
    }),
  };
}

let turn: Promise<unknown> = Promise.resolve();
/** Takes one step for every mail domain that is due. One caller at a time. */
export function runMailMoves(ctx: Ctx, now = new Date(), resolver = MAIL_MOVE.resolver): Promise<number> {
  const mine = turn.catch(() => undefined).then(async () => {
    const rows = (await ctx.db.query(`SELECT x.*, m.source, m.url, m.code_id, m.secret_enc, m.peer_enc, m.name AS server FROM move_mails x JOIN moves m ON m.id=x.move_id
                                       WHERE x.status IN ('queued','following','waiting') AND x.next_at <= $1 ORDER BY x.id`, [now.toISOString()])).rows;
    // A pass whose last job ended without a word: cancelled elsewhere, or the panel was stopped right then.
    for (const x of (await ctx.db.query(`SELECT id FROM move_mails WHERE status='copying'`)).rows) await finishPass(ctx, x.id, now);
    for (const item of rows) await step(ctx, item, now, resolver);
    return rows.length;
  });
  turn = mine;
  return mine;
}
const kickMailMoves = (ctx: Ctx) => setTimeout(() => void runMailMoves(ctx).catch((e) => console.error('mail move error', (e as Error).message)), 50).unref();

/** Where a domain receives its mail. */
export interface MxResolver { resolveMx(h: string): Promise<{ exchange: string }[]>; resolve4(h: string): Promise<string[]> }
/** The two servers may bear the same mail name: the address behind it then says which one receives. */
async function mxHere(ctx: Ctx, domain: string, resolver: MxResolver, before: boolean): Promise<boolean> {
  const host = mailHost()?.toLowerCase();
  // A DNS that does not answer says nothing; a record that does not exist does.
  const none = (e: unknown) => { if (['ENODATA', 'ENOTFOUND'].includes((e as NodeJS.ErrnoException).code ?? '')) return []; throw e; };
  try {
    const mx = await resolver.resolveMx(domain).catch(none);
    if (!host || !mx.length || mx.some((m) => m.exchange.toLowerCase().replace(/\.$/, '') !== host)) return false;
    return !ctx.dns.target || (await resolver.resolve4(host).catch(none) as string[]).includes(ctx.dns.target);
  } catch { return before; }
}

/** Stopped by a person, or started again: this step is no longer the one that counts. Held to the end of the transaction. */
async function stillAsked(q: Queryable, item: any) {
  if (!(await q.query(`SELECT 1 FROM move_mails WHERE id=$1 AND starts=$2 AND status IN ${ACTIVE} FOR UPDATE`, [item.id, item.starts])).rows.length) throw new Cancelled(t('cancelled'));
}

async function step(ctx: Ctx, due: any, now: Date, resolver: MxResolver) {
  const { db } = ctx;
  // Read again: the domains before this one took their time.
  const item = (await db.query(`SELECT x.*, m.source, m.url, m.code_id, m.secret_enc, m.peer_enc, m.name AS server FROM move_mails x JOIN moves m ON m.id=x.move_id WHERE x.id=$1 AND x.status=$2 AND x.starts=$3`, [due.id, due.status, due.starts])).rows[0];
  if (!item) return;
  try {
    const here = await mxHere(ctx, item.domain, resolver, !!item.mx_since);
    const since = here ? item.mx_since ?? now.toISOString() : null;
    const parsed = mailShape.safeParse(await ask(linkOf(ctx, item), 'mail', { mail: item.remote_id }));
    if (!parsed.success) throw new HttpError(422, t('The old server described this mail domain in a way this version does not understand ({where})', { where: parsed.error.issues[0].path.join('.') }));
    if (parsed.data.domain.domain !== item.domain) throw new HttpError(422, t('This mail domain is no longer on the old server'));
    // The last look is one that starts once every sender knows the new address: what came before it is then all there.
    const closing = !!since && now.getTime() - new Date(since).getTime() >= MAIL_MOVE.settledHours * 3600_000;
    const { domainId, clientId, notes } = await settle(ctx, item, parsed.data, here, closing);
    await db.tx(async (q) => {
      await stillAsked(q, item);
      await q.query(`UPDATE move_mails SET status='copying', mail_domain_id=$2, mx_since=$3, notes=$4, closing=$5, error=NULL WHERE id=$1`, [item.id, domainId, since, JSON.stringify(notes), closing]);
      // The hourly looks leave one line per mailbox, not one an hour.
      await q.query(`DELETE FROM mail_jobs WHERE kind='move' AND status NOT IN ('queued','running') AND (options->>'move_mail_id')::int=$1`, [item.id]);
      await q.query(`INSERT INTO mail_jobs (mailbox_id, client_id, kind, options, created_by) SELECT mailbox_id, $2, 'move', jsonb_build_object('move_mail_id', $1::int), $3 FROM move_mailboxes WHERE move_mail_id=$1 ORDER BY mailbox_id`,
        [item.id, clientId, item.first_copied_at ? null : item.created_by]);
    });
    await finishPass(ctx, item.id, now);
  } catch (e) {
    if (e instanceof Cancelled) {
      // Stopped while its mailboxes were being created: none stays open. Started again: the next step sees to them.
      if ((await db.query(`SELECT 1 FROM move_mails WHERE id=$1 AND status='cancelled'`, [item.id])).rows.length) await closeHeld(ctx, item.id, true);
      return;
    }
    await setback(ctx, item, e, now);
  }
}

async function setback(ctx: Ctx, item: { id: number; tries: number; status: string; starts: number }, e: unknown, now: Date) {
  const message = String((e as Error).message).slice(0, 1000);
  const again = !(e instanceof HttpError) && item.tries + 1 < MAIL_MOVE.maxTries;
  await ctx.db.query(`UPDATE move_mails SET status=$2, tries=tries+1, error=$3, next_at=$4 WHERE id=$1 AND starts=$6 AND status IN ($5,'copying')`,
    [item.id, again ? 'waiting' : 'failed', message, new Date(now.getTime() + pause(item.tries)).toISOString(), item.status, item.starts]);
  if (!again || (await ctx.db.query(`SELECT 1 FROM move_mails WHERE id=$1 AND status='cancelled'`, [item.id])).rows.length) await closeHeld(ctx, item.id, true);
}
/** Longer after each failure, up to the usual hour. */
const pause = (tries: number) => Math.min(2 ** Math.min(tries, 6), MAIL_MOVE.followMin) * 60_000;

/** A mailbox suspended on the old server was open here for its copy only: suspended again, with its own password. */
async function closeHeld(ctx: Ctx, id: number, all: boolean, only?: number[]) {
  const n = await ctx.db.tx(async (q) => {
    const rows = (await q.query(`SELECT mailbox_id, held_password FROM move_mailboxes WHERE move_mail_id=$1 AND held_password IS NOT NULL AND ($2 OR copied_at IS NOT NULL) AND ($3::int[] IS NULL OR mailbox_id = ANY($3)) FOR UPDATE`, [id, all, only ?? null])).rows;
    for (const b of rows) {
      await q.query(`UPDATE mailboxes SET active=FALSE, password_hash=COALESCE(NULLIF($2,''), password_hash) WHERE id=$1`, [b.mailbox_id, b.held_password]);
      await q.query(`UPDATE move_mailboxes SET held_password=NULL WHERE move_mail_id=$1 AND mailbox_id=$2`, [id, b.mailbox_id]);
    }
    return rows.length;
  });
  if (n) await ctx.mailServer.accountsChanged().catch((e) => console.error('mail move error', (e as Error).message));
}

/** Once every mailbox had its turn: what comes next for the domain. */
async function finishPass(ctx: Ctx, id: number, now = new Date()) {
  const { db } = ctx;
  const jobs = (await db.query(`SELECT j.status, j.error, m.address FROM mail_jobs j JOIN mailboxes m ON m.id=j.mailbox_id WHERE j.kind='move' AND (j.options->>'move_mail_id')::int=$1`, [id])).rows;
  if (jobs.some((j: any) => ['queued', 'running'].includes(j.status))) return;
  const item = (await db.query(`SELECT * FROM move_mails WHERE id=$1 AND status='copying'`, [id])).rows[0];
  if (!item) return;
  const lost = jobs.find((j: any) => j.status !== 'succeeded');
  if (lost && !jobs.some((j: any) => j.status === 'succeeded')) return setback(ctx, item, new Error(`${lost.address}: ${lost.error ?? t('cancelled')}`), now);
  // One mailbox that does not go on is named on the page and tried again; the others do not wait for it for ever.
  const over = item.closing && (!lost || item.box_tries + 1 >= MAIL_MOVE.maxTries);
  await db.query(`UPDATE move_mails SET status=$2, tries=0, box_tries=$5, error=NULL, first_copied_at=COALESCE(first_copied_at, $3), last_pass_at=$3, next_at=$4 WHERE id=$1 AND status='copying'`,
    [id, over ? 'done' : 'following', now.toISOString(), new Date(now.getTime() + (lost ? pause(item.box_tries) : MAIL_MOVE.followMin * 60_000)).toISOString(), lost ? item.box_tries + 1 : 0]);
  await closeHeld(ctx, id, over);
}

/** Called at the end of each mail job of a move. */
export const afterMailJob = (ctx: Ctx, job: any) => finishPass(ctx, Number(job.options.move_mail_id));

// ---------------------------------------------------------------- new server: domain, mailboxes, aliases

/** What was last written here for the domain: a later look tells by it what people changed since. */
interface Settled { created?: boolean; aliases?: Record<string, number[]>; catch_all?: string | null; once?: string[]; refused?: boolean }
interface Settings { display_name: string; password_hash: string; quota_mb: number; active: boolean; autoresponder: unknown; filters: unknown; antispam: unknown; rules: boolean }

/** What this server takes of a mailbox; `left` names what it does not. */
function boxSettings(m: RemoteBox, left: (what: string) => void): Settings {
  const ok = (schema: z.ZodType, v: unknown, fallback: unknown): any => {
    if (v === null || v === undefined) return fallback;
    const r = schema.safeParse(v);
    if (!r.success) left(t('{address}: its automatic reply, filters or spam rules could not be taken', { address: m.address }));
    return r.success ? r.data : fallback;
  };
  const hash = mailPasswordHash.safeParse(m.password_hash);
  if (!hash.success) left(t('{address}: its password could not be taken, set a new one', { address: m.address }));
  const s = { autoresponder: ok(autoresponderSchema, m.autoresponder, null), filters: ok(filtersSchema, m.filters, []), antispam: ok(antispamSchema, m.antispam, null) };
  return { display_name: m.display_name.slice(0, 120), password_hash: hash.success ? hash.data : '', quota_mb: m.quota_mb, active: m.active, ...s, rules: buildSieve(s) !== null };
}

/**
 * Creates what is missing here and, as long as the old server is the one in use, brings what changed there. Once mail
 * arrives here, the settings here are the ones people change: they are left alone.
 */
async function settle(ctx: Ctx, item: any, d: MailDoc, here: boolean, last: boolean): Promise<{ domainId: number; clientId: number; notes: string[] }> {
  const { db } = ctx, domain = d.domain.domain, notes: string[] = [], by = item.created_by as number | null;
  const note = (n: string) => { if (!notes.includes(n)) notes.push(n); };
  const asked = item.asked as boolean, settled = item.settled as Settled;
  const inside = d.mailboxes.filter((m) => m.address.endsWith(`@${domain}`));

  // Everything that can refuse the domain comes before anything is created.
  const known = await linksOf(db, item.source).known('client', d.client.id, 'clients');
  if (known && (await db.query(`SELECT 1 FROM clients WHERE id=$1 AND private`, [known])).rows.length) throw new HttpError(403, t('This customer is private on this server: only they can bring their mail here'));
  let row = (await db.query(`SELECT * FROM mail_domains WHERE domain=$1`, [domain])).rows[0];
  if (row && row.client_id !== known) throw new HttpError(409, t('{domain} already belongs to another customer', { domain }));
  let key: { pub: string; pem: string } | null = null;
  if (!row) {
    if (settled.created) throw new HttpError(409, t('This mail domain was deleted from this server'));
    await assertMailDomainFree(ctx, known ?? 0, domain);
    // The public half is worked out here: a key that is not one is refused.
    try {
      const k = createPrivateKey(d.domain.private_key);
      if (k.asymmetricKeyType !== 'rsa') throw new Error('rsa');
      key = { pem: k.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: createPublicKey(k).export({ type: 'spki', format: 'der' }).toString('base64') };
    } catch { throw new HttpError(422, t('The signature key of {domain} could not be read', { domain })); }
  }

  const clientId = known && !asked ? known : await db.tx(async (q) => {
    await stillAsked(q, item);
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('server-move'))`);
    const once: string[] = [];
    const c = await putCustomer(q, item, d, once);
    await putPeople(q, item, d, c, null, once);
    settled.once = once;
    return c;
  });
  notes.push(...settled.once ?? []);
  const refused = (what: string, e: unknown) => {
    settled.refused = true;
    const reason = String((e as Error).message).slice(0, 200);
    note(last ? t('{address}: the mail server did not take its settings ({reason}); check them on the page of the domain', { address: what, reason })
      : t('{address}: the mail server did not take its settings ({reason}); tried again at the next check', { address: what, reason }));
  };
  delete settled.refused;
  if (!row) {
    await db.tx((q) => stillAsked(q, item));
    await ctx.mailServer.ensureDomain(domain, { selector: d.domain.selector, privateKeyPem: key!.pem });
    row = (await db.query(`INSERT INTO mail_domains (client_id, domain, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [clientId, domain, d.domain.selector, key!.pub, encryptSecret(ctx.cfg.appKey, key!.pem)])).rows[0];
    await audit(db, { actorId: by, clientId, action: 'move.mail_domain', details: { domain, server: item.server, mailboxes: inside.length } });
  }

  if (!settled.created) {
    settled.created = true;
    await db.query(`UPDATE move_mails SET settled=settled || '{"created":true}' WHERE id=$1`, [item.id]);
  }

  // A mailbox deleted on the old server has nothing more to give: what was copied stays.
  const left = (await db.query(`SELECT mailbox_id FROM move_mailboxes WHERE move_mail_id=$1 AND NOT (remote_id = ANY($2))`, [item.id, inside.map((m) => m.id)])).rows;
  if (left.length) await closeHeld(ctx, item.id, true, left.map((b: any) => b.mailbox_id));
  const gone = (await db.query(`DELETE FROM move_mailboxes b USING mailboxes m WHERE m.id=b.mailbox_id AND b.move_mail_id=$1 AND NOT (b.remote_id = ANY($2)) RETURNING m.address`, [item.id, inside.map((m) => m.id)])).rows;
  for (const g of gone) (settled.once ??= []).push(t('{address} is no longer on the old server: what was copied of it stays here', { address: g.address }));
  notes.push(...gone.length ? settled.once!.slice(-gone.length) : []);

  const changed: { id: number; address: string; rules: boolean }[] = [];
  for (const m of inside) {
    const s = boxSettings(m, note);
    const seen = sha256(JSON.stringify(s));
    const r = await db.tx(async (q) => { await stillAsked(q, item); return putMailbox(q, item, row.id, m, s, seen, { here, asked }, note); });
    if (r) changed.push({ id: r, address: m.address, rules: s.rules });
  }
  if (changed.length) await ctx.mailServer.accountsChanged();
  for (const c of changed) {
    const m = (await db.query(`SELECT quota_mb, autoresponder, filters, antispam, sieve_updated_at FROM mailboxes WHERE id=$1`, [c.id])).rows[0];
    if (!m) continue;
    try {
      await ctx.mailServer.setQuota(c.address, m.quota_mb);
      if (c.rules || m.sieve_updated_at) {
        await ctx.mailServer.setSieve(c.address, buildSieve(m));
        await db.query(`UPDATE mailboxes SET sieve_updated_at=now() WHERE id=$1`, [c.id]);
      }
    } catch (e) {
      // Refused for this mailbox only: the others, and the messages, do not wait for it.
      if (!(await ctx.mailServer.ping()).ok) throw e;
      refused(c.address, e);
      continue;
    }
    // Only now: what the mail server refused is sent to it again by the next look.
    await db.query(`UPDATE move_mailboxes SET unsent=FALSE WHERE move_mail_id=$1 AND mailbox_id=$2`, [item.id, c.id]);
  }
  if (await putAliases(db, settled, row.id, clientId, d.aliases.filter((a) => a.address.endsWith(`@${domain}`)), { here, asked }, note)) await ctx.mailServer.accountsChanged();
  // The catch-all: as there, as long as nobody chose another one here.
  const was = settled.catch_all;
  if ((was === undefined ? !row.catch_all : !here && row.catch_all === was) && d.domain.catch_all !== row.catch_all) {
    const to = d.domain.catch_all && (await db.query(`SELECT address FROM mailboxes WHERE address=$1 AND domain_id=$2`, [d.domain.catch_all, row.id])).rows[0]?.address;
    if (to || !d.domain.catch_all) {
      try {
        await ctx.mailServer.setCatchAll(domain, to || null);
        await db.query(`UPDATE mail_domains SET catch_all=$2 WHERE id=$1`, [row.id, to || null]);
        settled.catch_all = to || null;
      } catch (e) {
        if (!(await ctx.mailServer.ping()).ok) throw e;
        refused(domain, e);
      }
    }
  } else if (was === undefined && row.catch_all === d.domain.catch_all) settled.catch_all = row.catch_all;
  await db.query(`UPDATE move_mails SET settled=$2, asked=FALSE WHERE id=$1 AND starts=$3`, [item.id, JSON.stringify(settled), item.starts]);
  return { domainId: row.id, clientId, notes };
}

/** One mailbox; returns its id when the mail server has something to learn about it. */
async function putMailbox(q: Queryable, item: any, domainId: number, m: RemoteBox, s: Settings, seen: string, at: { here: boolean; asked: boolean }, note: (n: string) => void): Promise<number | null> {
  const { remember } = linksOf(q, item.source);
  const link = (await q.query(`SELECT local_id FROM move_links WHERE source=$1 AND kind='mailbox' AND remote_id=$2`, [item.source, m.id])).rows[0]?.local_id ?? null;
  const box = (await q.query(`SELECT id, active FROM mailboxes WHERE address=$1`, [m.address])).rows[0];
  const follow = (id: number, sha: string | null, unsent: boolean) => q.query(
    `INSERT INTO move_mailboxes (move_mail_id, mailbox_id, remote_id, seen, unsent, folders)
     VALUES ($1,$2,$3,$4,$7, COALESCE((SELECT b.folders FROM move_mailboxes b JOIN move_mails x ON x.id=b.move_mail_id JOIN moves o ON o.id=x.move_id WHERE o.source=$5 AND b.mailbox_id=$2 AND b.remote_id=$3 ORDER BY b.looked_at DESC NULLS LAST, x.id DESC LIMIT 1), '{}'))
     ON CONFLICT (move_mail_id, mailbox_id) DO UPDATE SET seen=EXCLUDED.seen, unsent=EXCLUDED.unsent, remote_id=EXCLUDED.remote_id, folders=CASE WHEN $6 THEN EXCLUDED.folders ELSE move_mailboxes.folders END`, [item.id, id, m.id, sha, item.source, at.asked, unsent]);
  const hold = (id: number) => q.query(`UPDATE move_mailboxes SET held_password=$3 WHERE move_mail_id=$1 AND mailbox_id=$2`, [item.id, id, s.password_hash]);
  // Suspended there: open here only for its first copy, with a password nobody knows.
  const open = !box && !s.active;
  const hash = open || !s.password_hash ? await noPassword() : s.password_hash;
  const values = [s.display_name, hash, s.quota_mb, open || s.active, s.autoresponder ? JSON.stringify(s.autoresponder) : null, JSON.stringify(s.filters), s.antispam ? JSON.stringify(s.antispam) : null];
  if (!box) {
    if (link && !at.asked) return null; // deleted here since: that is somebody's choice
    if ((await q.query(`SELECT 1 FROM mail_aliases WHERE address=$1`, [m.address])).rows.length) { note(t('{address} is already an alias here: its mailbox was not created', { address: m.address })); return null; }
    const id = (await q.query(`INSERT INTO mailboxes (domain_id, address, display_name, password_hash, quota_mb, active, autoresponder, filters, antispam) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [domainId, m.address, ...values])).rows[0].id;
    await remember('mailbox', m.id, id);
    await follow(id, seen, true);
    if (open) await hold(id);
    return id;
  }
  if (link !== box.id) {
    note(t('{address} was already on this server: its messages are added, its password and settings stay as they are', { address: m.address }));
    await follow(box.id, null, false);
    return null;
  }
  const before = (await q.query(`SELECT seen, unsent, held_password FROM move_mailboxes WHERE move_mail_id=$1 AND mailbox_id=$2`, [item.id, box.id])).rows[0];
  // Settings the mail server has not taken yet are sent again as they are here: people may have changed them since.
  const pending = before?.unsent === true, write = !at.here && before?.seen !== seen;
  // Suspended before it was ever copied, by a copy stopped or given up: open again for the copy.
  if (at.asked && !s.active && !box.active && !(await q.query(`SELECT 1 FROM move_mailboxes WHERE mailbox_id=$1 AND copied_at IS NOT NULL LIMIT 1`, [box.id])).rows.length) {
    await follow(box.id, before?.seen ?? null, true);
    await q.query(`UPDATE mailboxes SET active=TRUE, password_hash=$2 WHERE id=$1`, [box.id, await noPassword()]);
    await hold(box.id);
    return box.id;
  }
  if (before && before.held_password !== null) {
    // What changed there meanwhile is written once it is closed.
    await follow(box.id, before.seen, pending || s.active);
    if (!s.active) { await hold(box.id); return pending ? box.id : null; }
    // Opened again there meanwhile: open here too, with its own password.
    await q.query(`UPDATE move_mailboxes SET held_password=NULL WHERE move_mail_id=$1 AND mailbox_id=$2`, [item.id, box.id]);
    await q.query(`UPDATE mailboxes SET password_hash=$2 WHERE id=$1`, [box.id, hash]);
    return box.id;
  }
  await follow(box.id, seen, pending || write);
  if (write) await q.query(`UPDATE mailboxes SET display_name=$2, password_hash=CASE WHEN $9 THEN $3 ELSE password_hash END, quota_mb=$4, active=$5, autoresponder=$6, filters=$7, antispam=$8 WHERE id=$1`, [box.id, ...values, !!s.password_hash]);
  return pending || write ? box.id : null;
}
/** The hash of a password nobody knows. */
const noPassword = () => hashPassword(randomBytes(24).toString('base64url'));

/**
 * Aliases and lists. Their mailboxes may be on another domain of the customer, brought later: they are looked up again
 * each time. One that people changed or deleted here is theirs; once mail arrives here, only what lacked is added.
 */
async function putAliases(q: Queryable, settled: Settled, domainId: number, clientId: number, list: MailDoc['aliases'], at: { here: boolean; asked: boolean }, note: (n: string) => void): Promise<boolean> {
  const mine = settled.aliases ??= {};
  let changed = false;
  for (const a of list) {
    const ids: number[] = (await q.query(`SELECT m.id FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE d.client_id=$1 AND m.address = ANY($2::text[]) ORDER BY m.id`, [clientId, a.targets])).rows.map((r: any) => r.id);
    if (ids.length < new Set(a.targets).size) note(t('{address} delivers to mailboxes that are not here yet: bring their domain too', { address: a.address }));
    if (!ids.length || (await q.query(`SELECT 1 FROM mailboxes WHERE address=$1`, [a.address])).rows.length) continue;
    const row = (await q.query(`SELECT id, mailbox_ids FROM mail_aliases WHERE address=$1`, [a.address])).rows[0], was = mine[a.address];
    if (!row) {
      if (was && !at.asked) continue; // deleted here since
      await q.query(`INSERT INTO mail_aliases (domain_id, address, mailbox_ids) VALUES ($1,$2,$3)`, [domainId, a.address, ids]);
    } else {
      const same = (x: number[], y: number[]) => x.length === y.length && x.every((v) => y.includes(v));
      if (same(row.mailbox_ids, ids)) { mine[a.address] ??= ids; continue; }
      if (!was) { note(t('{address} was already on this server: it still delivers where it did', { address: a.address })); continue; }
      if (!same(row.mailbox_ids, was) || (at.here && !was.every((v) => ids.includes(v)))) continue;
      await q.query(`UPDATE mail_aliases SET mailbox_ids=$2 WHERE id=$1`, [row.id, ids]);
    }
    mine[a.address] = ids;
    changed = true;
  }
  if (!at.here) for (const [address, ids] of Object.entries(mine)) {
    if (list.some((a) => a.address === address)) continue;
    delete mine[address];
    changed = (await q.query(`DELETE FROM mail_aliases WHERE address=$1 AND domain_id=$2 AND mailbox_ids <@ $3::int[] AND mailbox_ids @> $3::int[] RETURNING id`, [address, domainId, ids])).rows.length > 0 || changed;
  }
  return changed;
}

// ---------------------------------------------------------------- new server: messages

/** Folders of a mailing list, that Stalwart shows in the mailbox of each of its members. */
const SHARED = 'Shared Folders/';
interface FolderState { v: string; uid: number; open?: boolean; retry?: MessageMeta[]; tooBig?: number[] }

/** The messages of a folder here, counted: two that look the same are two messages. */
async function countKeys(s: MailboxSession, folder: string): Promise<Map<string, number>> {
  const n = new Map<string, number>();
  for await (const m of s.listMessages(folder)) { const k = messageKey(m); n.set(k, (n.get(k) ?? 0) + 1); }
  return n;
}
/** Messages that could not be copied, asked again at each look. Past this many, something else is wrong. */
const MAX_RETRY = 200;

/** Mail job `move`: brings to one mailbox what the old one has received since the last look (everything, the first time). */
export async function runMailMove(jc: JobCtx) {
  const { ctx, job, mailbox, progress } = jc;
  const { db } = ctx;
  const row = (await db.query(`SELECT b.*, x.status, m.url, m.code_id, m.secret_enc, m.peer_enc FROM move_mailboxes b JOIN move_mails x ON x.id=b.move_mail_id JOIN moves m ON m.id=x.move_id WHERE b.move_mail_id=$1 AND b.mailbox_id=$2`,
    [job.options.move_mail_id, mailbox.id])).rows[0];
  if (!row || row.status === 'cancelled') throw new Cancelled(t('cancelled'));
  const old = linkOf(ctx, row), folders = row.folders as Record<string, FolderState>;
  let messages = 0, bytes = 0;
  const save = async () => {
    await db.query(`UPDATE move_mailboxes SET folders=$3, messages=messages+$4, bytes=bytes+$5, looked_at=now() WHERE move_mail_id=$1 AND mailbox_id=$2`, [row.move_mail_id, mailbox.id, JSON.stringify(folders), messages, bytes]);
    messages = 0; bytes = 0;
  };
  const link = new MailboxLink(jc, mailbox.address);
  const listed = async (folder: string, after: number) => {
    const page = listShape.parse(await whileAlive(jc, askAgain(jc, () => ask(old, 'mailList', { mail: row.remote_id, folder, after }))));
    return { more: page.more, metas: page.messages.filter((m) => m.uid > after).sort((a, b) => a.uid - b.uid) };
  };
  try {
    const list = folderList.parse(await whileAlive(jc, askAgain(jc, () => ask(old, 'mailFolders', { mail: row.remote_id }))));
    const target = await link.run((s) => s.listFolders());
    const waiting = list.filter((f) => { const st = folders[f.path]; return !(st && st.v === f.uidValidity && !st.open && !st.retry?.length && st.uid + 1 >= f.uidNext); });
    progress.folders_total = waiting.length;
    progress.expected = waiting.reduce((n, f) => n + (folders[f.path]?.v === f.uidValidity ? Math.min(f.messages, Math.max(0, f.uidNext - 1 - folders[f.path].uid)) : f.messages), 0);
    progress.seen = 0;
    for (const f of waiting) {
      const shared = f.path.startsWith(SHARED);
      // A list that is not here (yet): its messages come with a later look at one of its members.
      if (shared && !target.some((x) => x.path === f.path)) {
        if (f.messages) jc.error({ folder: f.path, error: t('this mailing list is not on this server') });
        continue;
      }
      const to = shared ? f.path : mapFolder({ path: f.path, delimiter: f.delimiter, specialUse: f.specialUse ?? undefined }, target);
      if (!target.some((x) => x.path === to)) { await link.run((s) => s.ensureFolder(to)); target.push({ path: to, delimiter: target[0]?.delimiter ?? '/' }); }
      progress.folder = f.path;
      const before = folders[f.path];
      // A folder copied up to a known point needs no look at what is here, which people have moved and deleted since.
      // Those of a list do: another member may have brought the same message.
      const known = !shared && before && before.v === f.uidValidity && !before.open;
      const here = known ? new Map<string, number>() : await link.run((s) => countKeys(s, to)), left = new Map(here);
      /** Takes one of the messages already here for this one. */
      const already = (k: string) => { const n = left.get(k) ?? 0; if (n) left.set(k, n - 1); return n > 0; };
      const st: FolderState = folders[f.path] = before?.v === f.uidValidity ? before : { v: f.uidValidity, uid: 0 };
      st.open = true;
      await save();
      // Going on after a cut: what this copy brought is not to be taken for a message that still has to come.
      for (let at = 0; !known && at < st.uid;) {
        const page = await listed(f.path, at);
        const past = page.metas.filter((m) => m.uid <= st.uid), not = new Set([...(st.retry ?? []).map((m) => m.uid), ...(st.tooBig ?? [])]);
        for (const m of past) if (!not.has(m.uid)) already(messageKey(m));
        if (!page.more || past.length < page.metas.length || !past.length) break;
        at = past[past.length - 1].uid;
      }
      const bring = async (batch: MessageMeta[]): Promise<MessageMeta[]> => {
        const meta = new Map(batch.map((m) => [m.uid, m])), failed: MessageMeta[] = [];
        while (meta.size) {
          const got = unpack(await whileAlive(jc, askAgain(jc, () => askBytes(old, 'mailRead', { mail: row.remote_id, folder: f.path, uids: [...meta.keys()] }, { timeoutMs: 10 * 60_000, maxBytes: MAIL_LIMITS.messageBytes + 2 * MAIL_MOVE.batchBytes }))));
          if (!got.length) throw new Error(t('The old server sent messages this server cannot read'));
          for (const g of got) {
            const m = meta.get(g.uid);
            if (!m) throw new Error(t('The old server sent messages this server cannot read'));
            meta.delete(g.uid);
            if (g.gone) continue; // deleted there since it was listed
            if (!g.raw) { failed.push(m); jc.error({ folder: f.path, message: `uid ${g.uid}`, error: g.error! }); continue; }
            const raw = g.raw, key = messageKey({ messageId: messageIdOf(raw), size: raw.length, internalDate: m.internalDate });
            try {
              if (m.messageId === null && already(key)) progress.skipped = Number(progress.skipped) + 1;
              else {
                await link.run(async (s, again) => {
                  // The connection dropped: the message may have gone through all the same.
                  if (again && ((await countKeys(s, to)).get(key) ?? 0) > (here.get(key) ?? 0)) return;
                  await s.append(to, raw, m.flags, m.internalDate);
                });
                here.set(key, (here.get(key) ?? 0) + 1);
                messages++; bytes += raw.length;
                progress.messages = Number(progress.messages) + 1;
                progress.bytes = Number(progress.bytes) + raw.length;
              }
            } catch (e) {
              if (e instanceof Cancelled) throw e;
              if (isFull(e)) throw new Error(t('the mailbox is full on this server: raise its size, the copy then goes on'));
              if (!(await ctx.mailServer.ping()).ok) throw e;
              failed.push(m);
              jc.error({ folder: f.path, message: `uid ${g.uid}`, error: (e as Error).message });
            }
            progress.seen = Number(progress.seen) + 1;
            await jc.tick();
            await new Promise((ok) => setTimeout(ok, MAIL_LIMITS.pauseMs));
          }
        }
        return failed;
      };
      const all = async (metas: MessageMeta[], done: (failed: MessageMeta[], last: MessageMeta) => Promise<void>) => {
        let batch: MessageMeta[] = [], size = 0;
        const flush = async (last: MessageMeta) => { const failed = batch.length ? await bring(batch) : []; batch = []; size = 0; await done(failed, last); };
        for (const [i, m] of metas.entries()) {
          if (m.size > MAIL_LIMITS.messageBytes) st.tooBig = [...(st.tooBig ?? []), m.uid];
          else if (!m.messageId || !already(messageKey(m))) { batch.push(m); size += m.size; }
          else { progress.skipped = Number(progress.skipped) + 1; progress.seen = Number(progress.seen) + 1; }
          if (size >= MAIL_MOVE.batchBytes || batch.length >= MAIL_MOVE.batchCount || i === metas.length - 1) await flush(m);
        }
      };
      if (st.retry?.length) {
        const again = st.retry.map((m) => ({ ...m, internalDate: new Date(m.internalDate) })), failed: MessageMeta[] = [];
        await all(again, async (x) => { failed.push(...x); });
        st.retry = failed;
        await save();
      }
      // What arrives during the copy waits for the next look.
      for (let more = true; more && st.uid + 1 < f.uidNext;) {
        const page = await listed(f.path, st.uid), metas = page.metas;
        await all(metas, async (failed, last) => {
          st.uid = last.uid;
          if (failed.length) st.retry = [...(st.retry ?? []), ...failed];
          if ((st.retry?.length ?? 0) > MAX_RETRY) { await save(); throw new Error(t('more than {n} messages could not be copied', { n: MAX_RETRY })); }
          await save();
        });
        more = page.more && metas.length > 0;
      }
      delete st.open;
      await save();
      progress.folders_done = Number(progress.folders_done) + 1;
      await jc.tick(true);
    }
  } finally {
    await link.close();
    // Said at every look: these messages will not come by themselves.
    const big = Object.entries(folders).flatMap(([folder, st]) => (st.tooBig ?? []).map((uid) => ({ folder, message: `uid ${uid}`, error: t('message too large, skipped') }))).slice(0, 200);
    await db.query(`UPDATE move_mailboxes SET errors=$3 WHERE move_mail_id=$1 AND mailbox_id=$2`, [row.move_mail_id, mailbox.id, JSON.stringify([...jc.errors, ...big])]);
  }
  await db.query(`UPDATE move_mailboxes SET copied_at=COALESCE(copied_at, now()) WHERE move_mail_id=$1 AND mailbox_id=$2`, [row.move_mail_id, mailbox.id]);
  return { messages: progress.messages, skipped: progress.skipped, bytes: progress.bytes };
}

/** A short cut of the network must not start the mailbox again: a few tries, then the domain waits its next turn. */
async function askAgain<T>(jc: JobCtx, work: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try { return await work(); } catch (e) {
      if (!(e instanceof Unreachable) || n >= 4) throw e;
      await jc.tick(true);
      await new Promise((r) => setTimeout(r, ASK_AGAIN.ms * n));
    }
  }
}
export const ASK_AGAIN = { ms: 3000 };
