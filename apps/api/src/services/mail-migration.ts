/**
 * Moves the mail of a cPanel account here, from one of its backups: every domain, mailbox, folder, message (state and
 * date kept), with the password each person already has. Steps: fetch (cPanel link only), analyse, then import what the
 * team chose. Running it again only adds what is missing, so a second backup taken after the DNS change brings the last
 * messages. One migration at a time, one message at a time, beside mailbox exports and site operations.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { Ctx } from '../app-context.js';
import { audit, decryptSecret, encryptSecret } from '../lib/core.js';
import { analyseCpanelArchive, messageSource, walkCpanelArchive, type Analysis, type Hashes } from '../lib/cpanel-archive.js';
import { CpanelClient, type CpanelAccess } from '../lib/cpanel-api.js';
import type { MailboxSession } from '../lib/mailstore.js';
import { t } from '../lib/i18n.js';
import { hashPassword } from './auth.js';
import { createMailDomain } from './mail-domains.js';
import { existingKeys, importOne, MAIL_LIMITS, mailWorkDir, mapFolder } from './mailjobs.js';

export const MIGRATION_LIMITS = {
  /** Largest backup accepted (the whole account, sites included). */
  archiveBytes: Number(process.env.MAIL_MIGRATION_MAX_MB ?? 51200) * 1048576,
  /** One piece of an upload: under the 100 MB per request that proxies such as Cloudflare accept. */
  chunkBytes: 32 * 1048576,
  /** Disk space always left free. */
  keepFreeBytes: 2 * 1024 ** 3,
  keepDays: 7,
  /** How long a mail server that restarts (update, reboot) is waited for. */
  serverWaitMs: 180_000,
  maxErrors: 200,
};
export interface PlanDomain { domain: string; client_id: number; mailboxes: string[]; forwarders: boolean; catch_all: boolean }

const dir = () => join(mailWorkDir(), 'migrations');
export async function newArchivePath(): Promise<string> {
  await mkdir(dir(), { recursive: true });
  return join(dir(), `${randomBytes(12).toString('hex')}.tar.gz`);
}
export async function freeBytes(): Promise<number> {
  await mkdir(dir(), { recursive: true });
  const s = await statfs(dir());
  return s.bavail * s.bsize;
}

class Cancelled extends Error {}
const sleep = (ms: number) => new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : setImmediate(r)));

let busy = false;
/** Runs the next queued migration, if none is running. Tests await it; the worker does not. */
export async function runMailMigrationsOnce(ctx: Ctx): Promise<number> {
  if (busy) return 0;
  busy = true;
  try {
    await sweepArchives(ctx);
    let m: any;
    try {
      m = (await ctx.db.query(`UPDATE mail_migrations SET status='running', heartbeat_at=now(), error=NULL
                                WHERE id = (SELECT id FROM mail_migrations WHERE status='queued' ORDER BY id LIMIT 1)
                                  AND NOT EXISTS (SELECT 1 FROM mail_migrations WHERE status='running') RETURNING *`)).rows[0];
    } catch { return 0; } // another worker took it (unique index on the running row)
    if (!m) return 0;
    await run(ctx, m);
    return 1;
  } finally { busy = false; }
}
export function kickMailMigrations(ctx: Ctx) { if (!busy) void runMailMigrationsOnce(ctx).catch((e) => console.error('mail migration error', (e as Error).message)); }

/** A migration cut by a stop of the panel starts its step again (what is already copied is skipped). */
export async function requeueStaleMigrations(ctx: Ctx, olderThanSeconds = 300) {
  await ctx.db.query(`UPDATE mail_migrations SET status='queued' WHERE status='running' AND heartbeat_at < now() - ($1 || ' seconds')::interval`, [String(olderThanSeconds)]);
}

let lastSweep = 0;
/** Backups hold a whole hosting account: the file and the secrets go after a week, and files without a row at once. */
export async function sweepArchives(ctx: Ctx, force = false) {
  if (!force && Date.now() - lastSweep < 600_000) return;
  lastSweep = Date.now();
  await requeueStaleMigrations(ctx, 900);
  const old = (await ctx.db.query(`SELECT id, file FROM mail_migrations WHERE (file IS NOT NULL OR secret_enc IS NOT NULL) AND status NOT IN ('queued','running')
                                     AND COALESCE(heartbeat_at, created_at) < now() - ($1 || ' days')::interval`, [String(MIGRATION_LIMITS.keepDays)])).rows;
  for (const r of old) {
    if (r.file) await rm(r.file, { force: true });
    await ctx.db.query(`UPDATE mail_migrations SET file=NULL, secret_enc=NULL, status=CASE WHEN status='uploading' THEN 'cancelled' ELSE status END WHERE id=$1`, [r.id]);
  }
  const known = new Set((await ctx.db.query(`SELECT file FROM mail_migrations WHERE file IS NOT NULL`)).rows.map((r: any) => r.file));
  for (const n of await readdir(dir()).catch(() => [] as string[])) {
    const p = join(dir(), n);
    const st = known.has(p) ? null : await stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 3600_000) await rm(p, { force: true });
  }
}

interface Run {
  ctx: Ctx; m: any; progress: Record<string, any>; errors: { mailbox?: string; message?: string; error: string }[];
  tick(force?: boolean): Promise<void>;
  error(e: { mailbox?: string; message?: string; error: string }): void;
}

async function run(ctx: Ctx, m: any) {
  const errors: Run['errors'] = [];
  const progress: Record<string, any> = m.phase === 'fetch' ? { ...m.progress } : {};
  let last = 0;
  const r: Run = {
    ctx, m, progress, errors,
    async tick(force = false) {
      const now = Date.now();
      if (!force && now - last < 1000) return;
      last = now;
      const row = (await ctx.db.query(`UPDATE mail_migrations SET progress=$2, heartbeat_at=now() WHERE id=$1 RETURNING status`, [m.id, JSON.stringify(progress)])).rows[0];
      if (!row || row.status !== 'running') throw new Cancelled();
    },
    error(e) { progress.errors = (progress.errors ?? 0) + 1; if (errors.length < MIGRATION_LIMITS.maxErrors) errors.push({ ...e, error: e.error.slice(0, 300) }); },
  };
  // A single huge file of the archive (a database, a video) can take minutes to go past: still alive meanwhile.
  const alive = setInterval(() => { void ctx.db.query(`UPDATE mail_migrations SET heartbeat_at=now() WHERE id=$1 AND status='running'`, [m.id]).catch(() => undefined); }, 60_000);
  let secret = '';
  try {
    if (m.phase === 'fetch') {
      const access = JSON.parse(decryptSecret(ctx.cfg.appKey, m.secret_enc)) as CpanelAccess;
      secret = access.secret;
      await fetchBackup(r, access);
      // The access is not needed any more: erased as soon as the backup is here.
      await ctx.db.query(`UPDATE mail_migrations SET phase='analyse', secret_enc=NULL, file=$2, size_bytes=$3 WHERE id=$1`, [m.id, m.file, m.size_bytes]);
      m.phase = 'analyse';
    }
    if (m.phase === 'analyse') {
      progress.step = 'analyse';
      const { analysis, hashes } = await analyseCpanelArchive(m.file, async (messages, read) => { progress.messages = messages; progress.read = read; progress.total = Number(m.size_bytes); await r.tick(); });
      await r.tick(true);
      await ctx.db.query(`UPDATE mail_migrations SET status='ready', analysis=$2, secret_enc=$3, progress='{}', heartbeat_at=now() WHERE id=$1 AND status='running'`,
        [m.id, JSON.stringify(analysis), encryptSecret(ctx.cfg.appKey, JSON.stringify(hashes))]);
      return;
    }
    const report = await importPlan(r);
    await r.tick(true);
    await finish('done', null, report);
  } catch (e) {
    if (e instanceof Cancelled) {
      if (m.phase !== 'import' && m.file) await rm(m.file, { force: true });
      await finish('cancelled', null, null);
    } else {
      let msg = String((e as Error).message || e).slice(0, 500);
      if (secret) msg = msg.split(secret).join('••••');
      // A backup that cannot be read is of no use: sent again, never kept.
      if (m.phase !== 'import' && m.file) await rm(m.file, { force: true });
      await finish('failed', msg, null);
    }
  } finally { clearInterval(alive); }
  async function finish(status: string, error: string | null, report: Record<string, unknown> | null) {
    const dropFile = m.phase !== 'import' && status !== 'done';
    await ctx.db.query(`UPDATE mail_migrations SET status=$2, error=$3, report=COALESCE($4, report), progress=$5, finished_at=now(), heartbeat_at=now(),
                               file=CASE WHEN $6::boolean THEN NULL ELSE file END, secret_enc=CASE WHEN $6::boolean THEN NULL ELSE secret_enc END
                        WHERE id=$1 AND NOT ($2='cancelled' AND status='queued')`, // started again right after the cancel: keep that
      [m.id, status, error, report || errors.length ? JSON.stringify({ ...report, errors }) : null, JSON.stringify(progress), dropFile]);
    await audit(ctx.db, { actorId: m.created_by, action: `mail.migration_${status}`, details: { migration_id: m.id, label: m.label, messages: progress.messages ?? 0, errors: progress.errors ?? 0, ...(error ? { error } : {}) } });
  }
}

/** Asks cPanel for a full backup, waits for it and downloads it. A restart picks up the backup already asked for. */
async function fetchBackup(r: Run, access: CpanelAccess) {
  const { ctx, m, progress } = r;
  const c = new CpanelClient(access, ctx.mailImport?.cpanelFetch);
  const pollMs = ctx.mailImport?.cpanelPollMs ?? 20_000;
  const home = await c.homeDir();
  if (!Array.isArray(progress.before)) {
    progress.before = (await c.listBackups()).map((b) => b.file);
    progress.step = 'backup';
    await r.tick(true);
    await c.startBackup();
    progress.asked_at = Date.now();
    await r.tick(true);
  }
  let file = '', misses = 0;
  while (!file) {
    await r.tick(true);
    const made = await c.listBackups().then((l) => { misses = 0; return l; }, (e) => { if (++misses >= 5) throw e; return []; });
    const mine = made.filter((b) => !progress.before.includes(b.file)).sort((a, b) => b.time - a.time)[0];
    if (mine?.failed) throw new Error(t('cPanel could not make the backup (often a full disk quota): free some space there, or send a backup by hand'));
    if (mine?.complete) { file = mine.file; break; }
    if (Date.now() - Number(progress.asked_at ?? 0) > 6 * 3600_000) throw new Error(t('cPanel has not finished the backup after 6 hours'));
    await sleep(pollMs);
  }
  progress.step = 'download'; progress.backup = file; progress.read = 0;
  await r.tick(true);
  const path = await newArchivePath();
  m.file = path;
  const room = (await freeBytes()) - MIGRATION_LIMITS.keepFreeBytes;
  if (room <= 0) throw new Error(t('Not enough free disk space on this server'));
  m.size_bytes = await c.download(home, file, path, Math.min(room, MIGRATION_LIMITS.archiveBytes), async (n) => { progress.read = n; await r.tick(); });
}

async function importPlan(r: Run) {
  const { ctx, m, progress } = r;
  const analysis = m.analysis as Analysis;
  const plan = m.plan as { domains: PlanDomain[] };
  if (!m.file || !(await stat(m.file).catch(() => null))) throw new Error(t('The archive is no longer on this server: send it again'));
  const hashes = m.secret_enc ? JSON.parse(decryptSecret(ctx.cfg.appKey, m.secret_enc)) as Hashes : {};
  Object.assign(progress, { step: 'import', messages: 0, bytes: 0, skipped: 0, errors: 0, read: 0, total: Number(m.size_bytes) });

  // 1. Domains, mailboxes, forwarders. What exists already is left as it is (password and size included).
  const targets = new Map<string, { address: string; created: boolean; password: 'kept' | 'to_set' | 'unchanged'; messages: number; skipped: number; expected: number; errors: number }>();
  const forwarders: { address: string; targets: string[]; done: boolean; reason?: string }[] = [];
  const domains: { domain: string; id: number; client_id: number; created: boolean }[] = [];
  for (const d of plan.domains) {
    const found = analysis.domains.find((x) => x.domain === d.domain);
    if (!found) continue;
    let dom = (await ctx.db.query(`SELECT id, client_id FROM mail_domains WHERE domain=$1`, [d.domain])).rows[0];
    if (dom && dom.client_id !== d.client_id) throw new Error(t('{domain} already belongs to another customer', { domain: d.domain }));
    const created = !dom;
    if (!dom) dom = await createMailDomain(ctx, d.client_id, d.domain);
    domains.push({ domain: d.domain, id: dom.id, client_id: d.client_id, created });
    const limit = (await ctx.db.query(`SELECT p.mailbox_quota_mb FROM plans p JOIN clients c ON c.plan_id=p.id WHERE c.id=$1`, [d.client_id])).rows[0].mailbox_quota_mb as number;
    const quotas: [string, number][] = [];
    for (const user of d.mailboxes) {
      const box = found.mailboxes.find((x) => x.user === user);
      if (!box) continue;
      const address = `${user}@${d.domain}`;
      const exists = (await ctx.db.query(`SELECT id FROM mailboxes WHERE address=$1`, [address])).rows[0];
      const hash = hashes[address];
      if (!exists) {
        await ctx.db.query(`DELETE FROM mail_aliases WHERE address=$1`, [address]);
        const quota = mailboxQuota(box.quota_mb, box.bytes, limit);
        await ctx.db.query(`INSERT INTO mailboxes (domain_id, address, password_hash, quota_mb) VALUES ($1,$2,$3,$4)`, [dom.id, address, hash ?? await hashPassword(randomBytes(24).toString('base64url')), quota]);
        quotas.push([address, quota]);
      }
      targets.set(address, { address, created: !exists, password: exists ? 'unchanged' : hash ? 'kept' : 'to_set', messages: 0, skipped: 0, expected: box.messages, errors: 0 });
    }
    if (d.forwarders) for (const f of found.forwarders) {
      const address = `${f.local}@${d.domain}`;
      if (!f.possible) { forwarders.push({ address, targets: f.targets, done: false, reason: f.reason }); continue; }
      const ids = (await ctx.db.query(`SELECT id FROM mailboxes WHERE domain_id=$1 AND address = ANY($2::text[]) ORDER BY id`, [dom.id, f.targets])).rows.map((x: any) => x.id);
      if (ids.length !== new Set(f.targets).size) { forwarders.push({ address, targets: f.targets, done: false, reason: t('one of its mailboxes is not here') }); continue; }
      if (!(await ctx.db.query(`SELECT 1 FROM mailboxes WHERE address=$1`, [address])).rows.length) {
        await ctx.db.query(`INSERT INTO mail_aliases (domain_id, address, mailbox_ids) VALUES ($1,$2,$3) ON CONFLICT (address) DO NOTHING`, [dom.id, address, ids]);
      }
      forwarders.push({ address, targets: f.targets, done: true });
    }
    // The mail server forgets what it knew of these addresses, then gets what it does not read from the panel's views.
    await ctx.mailServer.accountsChanged();
    for (const [address, quota] of quotas) await ctx.mailServer.setQuota(address, quota).catch((e) => r.error({ mailbox: address, error: t('size limit not applied: {error}', { error: (e as Error).message }) }));
    if (d.catch_all && found.catch_all && created) {
      const address = `${found.catch_all}@${d.domain}`;
      if ((await ctx.db.query(`SELECT 1 FROM mailboxes WHERE address=$1`, [address])).rows.length) {
        await ctx.mailServer.setCatchAll(d.domain, address).then(() => ctx.db.query(`UPDATE mail_domains SET catch_all=$2 WHERE id=$1`, [dom.id, address]))
          .catch((e) => r.error({ mailbox: address, error: t('catch-all address not applied: {error}', { error: (e as Error).message }) }));
      }
    }
    await audit(ctx.db, { actorId: m.created_by, clientId: d.client_id, action: 'mail.migration_domain', details: { domain: d.domain, mailboxes: d.mailboxes.length, migration_id: m.id } });
    await r.tick();
  }
  progress.expected = [...targets.values()].reduce((n, x) => n + x.expected, 0);

  // 2. Messages, in the order of the archive: one mailbox open at a time.
  let open: { address: string; session: MailboxSession; folders: Awaited<ReturnType<MailboxSession['listFolders']>>; keys: Map<string, Set<string>> } | null = null;
  let failing = 0;
  const close = async () => { const o = open; open = null; await o?.session.close().catch(() => undefined); };
  try {
    await walkCpanelArchive(m.file, async ({ entry, name, size, date, read }) => {
      if (entry.kind !== 'message') return;
      const address = `${entry.user}@${entry.domain}`;
      const target = targets.get(address);
      if (!target) return;
      const what = `${entry.folder.path} · ${name.split('/').pop()}`;
      if (size > MAIL_LIMITS.messageBytes) { target.errors++; r.error({ mailbox: address, message: what, error: t('message too large, skipped') }); return; }
      const raw = await messageSource(await read(MAIL_LIMITS.messageBytes), MAIL_LIMITS.messageBytes).catch((e) => { target.errors++; r.error({ mailbox: address, message: what, error: (e as Error).message }); return null; });
      if (!raw?.length) return;
      progress.mailbox = address;
      // The connection may drop during a long copy: a second try on a new one, then the message is reported.
      for (let attempt = 1; ; attempt++) {
        try {
          if (open?.address !== address) {
            await close();
            const session = await ctx.mailServer.openMailbox(address);
            open = { address, session, folders: [], keys: new Map() };
            open.folders = await session.listFolders();
          }
          const o = open!;
          const to = mapFolder(entry.folder, o.folders);
          let keys = o.keys.get(to);
          if (!keys) {
            if (!o.folders.some((f) => f.path === to)) { await o.session.ensureFolder(to); o.folders.push({ path: to, delimiter: o.folders[0]?.delimiter ?? '/' }); }
            keys = await existingKeys(o.session, to);
            o.keys.set(to, keys);
          }
          if (await importOne(r, o.session, to, keys, raw, entry.flags, date)) target.messages++; else target.skipped++;
          failing = 0;
          break;
        } catch (e) {
          await close();
          await mailServerBack(r, address);
          if (attempt < 3) { await sleep(MAIL_LIMITS.pauseMs * 200); continue; }
          target.errors++;
          r.error({ mailbox: address, message: what, error: (e as Error).message });
          // Twenty in a row: the mail server is down or refuses everything, no use going through the whole archive.
          if (++failing >= 20) throw new Error(t('The mail server refuses the messages: {error}', { error: (e as Error).message }));
          break;
        }
      }
      await sleep(MAIL_LIMITS.pauseMs);
    }, (n) => { progress.read += n; }, () => r.tick());
  } finally { await close(); }
  return { domains, mailboxes: [...targets.values()], forwarders, messages: progress.messages, skipped: progress.skipped, bytes: progress.bytes };
}

/**
 * Returns once the mailbox can be opened: at once after a passing fault, later when the mail server is restarting. Its
 * health check is not enough, Stalwart says it is ready before it accepts IMAP connections. Gives up on the import when
 * it stays away.
 */
async function mailServerBack(r: Run, address: string) {
  for (const until = Date.now() + MIGRATION_LIMITS.serverWaitMs; ;) {
    let error: string;
    try {
      const state = await r.ctx.mailServer.ping();
      if (state.ok) { await (await r.ctx.mailServer.openMailbox(address)).close(); return; }
      error = state.detail ?? '?';
    } catch (e) { error = (e as Error).message; }
    if (Date.now() > until) throw new Error(t('The mail server no longer answers ({error}): start the import again once it is back, what is copied will be skipped', { error }));
    await r.tick();
    await sleep(Math.min(2000, MIGRATION_LIMITS.serverWaitMs / 10));
  }
}

/** Size given to a moved mailbox: its limit at cPanel, at least a fifth more than what it holds, within the plan. */
export function mailboxQuota(cpanelMb: number | null, bytes: number, planMb: number): number {
  const need = Math.ceil((bytes / 1048576) * 1.2);
  return Math.min(planMb, Math.max(100, need, cpanelMb ?? planMb));
}
