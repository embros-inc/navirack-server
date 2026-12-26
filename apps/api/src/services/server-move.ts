/**
 * Moving sites from one Navirack server to another (docs/adr/0023).
 *
 * The new server takes from the old one, with a code its owner creates there. The two panels exchange sealed messages
 * (lib/seal.ts) on one address, /transfer/v1/call; files and databases go from agent to agent, sealed too
 * (agent/movesource.go, agent/movedest.go). The secret of the code never travels: knowing it is what opens a message.
 *
 * Old server: codes, inventory, settings of a site, and its files and database. Nothing there is ever changed.
 * New server: each site chosen is a move_items row. `move-prepare` creates the customer, the plan, the site and its
 * environment; `move-copy` brings the files and the database, deploys the site and leaves it on its trial address. What
 * would act on the outside world (domains, e-mails, scheduled tasks, notifications) is held until the switch.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { APP_VERSION } from '../db/index.js';
import { AgentUnreachable, type MoveFrom, type MoveStream } from '../agent.js';
import { audit, decryptSecret, encryptSecret, HttpError, randomPassword, sha256 } from '../lib/core.js';
import { domainsInUse } from '../lib/domain-claims.js';
import { newDatabaseHost, SHARED_DATABASE_HOST, STABLE_DATABASE_HOST } from '../lib/database-address.js';
import { egressFetch } from '../lib/egress.js';
import { t } from '../lib/i18n.js';
import { placeEnvironment, setPrimaryPlacement } from '../lib/placement.js';
import { isAway } from '../lib/moved.js';
import { open, seal, SealError } from '../lib/seal.js';
import { branchViews, validateSettings } from '../packs.js';
import { planOf } from '../app-context.js';
import { provisionalAddress } from './deploy-extras.js';
import { answerMail, describeMails, mailInventory } from './server-move-mail.js';
import { answerApp, appInventoryOf, appsOf, appVolume, describeApps, Waiting } from './server-move-apps.js';
import { answerSwitch, assertCodeIdle } from './server-switch.js';
import { followSite, reportPhase } from './op-progress.js';
import { APP_OPS, appInventory, appRequest, checkChannel, checkedColumns, customerShape, envColumns, MAIL_OPS, mailRequest, moveSlug as slug, checkedList, checkJob, movedAccount, movedChannel, movedForge, movedGit, movedJob, movedRegistry, ourDatabaseName, ourDatabaseUser, switchRequest } from './server-move-checks.js';

/** Version of the exchange between the two servers; an older or newer one is refused with a clear message. */
export const MOVE_PROTOCOL = 1;
export const MOVE_HEADER = 'x-navirack-transfer';
/** A code nobody used is dead after a day; one in use, after a month without a call. */
const UNUSED_HOURS = 24, IDLE_DAYS = 30;
/** One turn of a copy, then the other heavy work of the server gets one. */
const SLICE_S = 15 * 60;
/** Turns in a row that could not reach the old server, before the copy is given up. */
const MAX_TRIES = 20;

const identRe = /^[A-Za-z0-9_]{1,64}$/;

// ---------------------------------------------------------------- codes

/** What a code holds: where the old server is, which code it is, and the secret both sides seal with. */
export interface MoveCode { url: string; id: string; key: Buffer }

export const formatCode = (c: MoveCode) => `nvk-move-${Buffer.from(JSON.stringify([MOVE_PROTOCOL, c.url, c.id, c.key.toString('base64url')])).toString('base64url')}`;

export function parseCode(text: string): MoveCode {
  const bad = () => new HttpError(422, t('This is not a transfer code: copy it whole from the old server'));
  const m = /^nvk-move-([A-Za-z0-9_-]{40,4000})$/.exec(text.replace(/\s+/g, ''));
  if (!m) throw bad();
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { throw bad(); }
  const r = z.tuple([z.number(), z.string().url().max(300), z.string().regex(/^[a-f0-9]{16}$/), z.string()]).safeParse(raw);
  if (!r.success) throw bad();
  if (r.data[0] !== MOVE_PROTOCOL) throw new HttpError(422, t('The two servers do not have compatible versions: update both, then create a new code'));
  const u = new URL(r.data[1]);
  const key = Buffer.from(r.data[3], 'base64url');
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || key.length !== 32) throw bad();
  return { url: r.data[1].replace(/\/+$/, ''), id: r.data[2], key };
}

/** Identity of this installation, made once: a new server recognises it whatever its address becomes. */
export async function installationId(q: Queryable): Promise<string> {
  await q.query(`INSERT INTO navirack_meta (key, value) VALUES ('installation-id',$1) ON CONFLICT (key) DO NOTHING`, [randomBytes(16).toString('hex')]);
  return (await q.query(`SELECT value FROM navirack_meta WHERE key='installation-id'`)).rows[0].value;
}

export async function createMoveCode(ctx: Ctx, a: Actor) {
  const c: MoveCode = { url: ctx.cfg.publicUrl.replace(/\/+$/, ''), id: randomBytes(8).toString('hex'), key: randomBytes(32) };
  const row = (await ctx.db.query(`INSERT INTO move_codes (code_id, secret_enc, expires_at, created_by) VALUES ($1,$2, now() + make_interval(hours => $3), $4) RETURNING id, expires_at`,
    [c.id, encryptSecret(ctx.cfg.appKey, c.key.toString('base64')), UNUSED_HOURS, a.id])).rows[0];
  await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.code_created', details: { code: row.id } });
  return { id: row.id as number, code: formatCode(c), expires_at: row.expires_at };
}

const LIVE = `revoked_at IS NULL AND expires_at > now()`;

export async function listMoveCodes(ctx: Ctx) {
  return (await ctx.db.query(`SELECT c.id, c.peer_name, c.peer_at, c.revoked_at, c.expires_at, c.last_used_at, c.last_ip, c.created_at, u.name AS created_by, (${LIVE}) AS live
                                FROM move_codes c LEFT JOIN users u ON u.id=c.created_by ORDER BY c.id DESC LIMIT 20`)).rows;
}

export async function revokeMoveCode(ctx: Ctx, a: Actor, id: number) {
  await assertCodeIdle(ctx.db, id);
  const r = (await ctx.db.query(`UPDATE move_codes SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id`, [id])).rows[0];
  if (r) await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.code_revoked', details: { code: id } });
  return { ok: true };
}

// ---------------------------------------------------------------- old server: answers

const refused = () => new HttpError(403, t('Transfer code refused: unknown, expired, revoked, or used by another server'));

/** The code a request names, when it still counts. Asked before the body is read. */
export async function liveCode(ctx: Ctx, codeId: unknown): Promise<any> {
  const row = typeof codeId === 'string' && /^[a-f0-9]{16}$/.test(codeId)
    ? (await ctx.db.query(`SELECT * FROM move_codes WHERE code_id=$1 AND ${LIVE}`, [codeId])).rows[0] : null;
  if (!row) throw refused();
  return row;
}

const request = z.object({
  op: z.enum(['hello', 'inventory', 'site', 'list', 'files', 'dump', 'dumpRead', 'close', 'certs', 'relay', 'reopen', ...MAIL_OPS, ...APP_OPS]),
  nonce: z.string().regex(/^[a-f0-9]{32}$/), peer: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/),
  env: z.number().int().nonnegative().optional(), name: z.string().max(200).optional(),
  items: z.array(z.object({ p: z.string().max(12_000), o: z.number().int().nonnegative().optional(), n: z.number().int().nonnegative().optional(), s: z.number().int().nonnegative(), m: z.string().regex(/^-?\d{1,19}$/), w: z.boolean().optional() })).max(2000).optional(),
  kind: z.enum(['mariadb', 'postgresql']).optional(), action: z.enum(['', 'drop']).optional(), dump: z.string().regex(/^([a-f0-9]{32})?$/).optional(), offset: z.number().int().nonnegative().optional(), ...switchRequest, ...mailRequest, ...appRequest,
});

/** Answers one sealed request of the new server: a sealed document, or the sealed bytes of the agent as they come. */
export async function answerMove(ctx: Ctx, code: any, body: Buffer, ip: string): Promise<Buffer | Readable> {
  const key = Buffer.from(decryptSecret(ctx.cfg.appKey, code.secret_enc), 'base64');
  let plain: Buffer;
  try { plain = open(key, `request|${code.code_id}`, body); } catch (e) {
    if (e instanceof SealError) throw refused();
    throw e;
  }
  const b = request.parse(JSON.parse(plain.toString('utf8')));
  // The first server to call takes the code. Its own secret (peer) then tells it from anyone else holding the code.
  const peer = sha256(b.peer);
  if (!code.peer_hash && b.op === 'hello') {
    const r = (await ctx.db.query(`UPDATE move_codes SET peer_hash=$2, peer_name=$3, peer_at=now() WHERE id=$1 AND peer_hash IS NULL RETURNING peer_hash`, [code.id, peer, b.name ?? ip])).rows[0];
    if (!r) throw refused();
    await audit(ctx.db, { ip, action: 'move.code_used', details: { code: code.id, server: b.name ?? null } });
  } else if (!code.peer_hash || !timingSafeEqual(Buffer.from(code.peer_hash), Buffer.from(peer))) throw refused();
  await ctx.db.query(`UPDATE move_codes SET last_used_at=now(), last_ip=$2, expires_at=now() + make_interval(days => $3) WHERE id=$1 AND revoked_at IS NULL`, [code.id, ip, IDLE_DAYS]);
  const context = `answer|${b.nonce}`;
  const doc = (v: unknown) => seal(key, context, Buffer.from(JSON.stringify(v)));
  if (b.op === 'hello') {
    return doc({ protocol: MOVE_PROTOCOL, id: await installationId(ctx.db), version: APP_VERSION, name: new URL(ctx.cfg.publicUrl).hostname });
  }
  if (b.op === 'inventory') return doc(await inventory(ctx));
  if ((MAIL_OPS as readonly string[]).includes(b.op)) {
    const r = await answerMail(ctx, code, b, ip);
    return 'bytes' in r ? seal(key, context, r.bytes) : doc(r.doc);
  }
  if ((APP_OPS as readonly string[]).includes(b.op)) return doc(await answerApp(ctx, code, b, ip));
  if (b.volume && (b.op === 'list' || b.op === 'files')) {
    return ctx.agent.moveStream(await appVolume(ctx, b.svc ?? 0, b.volume), b.op === 'list' ? 'moveList' : 'moveFiles', { key: key.toString('base64'), context, items: b.items, volume: b.volume });
  }
  const env = await movableEnv(ctx, b.env ?? 0, b.op === 'reopen');
  if (b.op === 'site') {
    await audit(ctx.db, { ip, clientId: env.client_id, environmentId: env.id, action: 'move.site_read', details: { code: code.id } });
    return doc(await describeSite(ctx, env));
  }
  if (b.op === 'dump') {
    const kind = b.kind ?? 'mariadb';
    const name = kind === 'mariadb' ? (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [env.id])).rows[0]?.name ?? null : null;
    if (kind === 'mariadb' && !name) throw new HttpError(422, t('This site has no database'));
    return doc(await ctx.agent.moveDump(env.slug, { dbName: name, kind, action: b.action ?? '', dump: b.dump ?? '' }));
  }
  if (b.op === 'close' || b.op === 'certs' || b.op === 'relay' || b.op === 'reopen') return doc(await answerSwitch(ctx, code, env, b, ip));
  const method: MoveStream = b.op === 'list' ? 'moveList' : b.op === 'files' ? 'moveFiles' : 'moveDumpRead';
  return ctx.agent.moveStream(env.slug, method, { key: key.toString('base64'), context, dump: b.dump, offset: b.offset, items: b.items });
}

/** The names a site is known by: the provisional address an environment gets here is not one, the new server gives its own. */
export async function ownDomains(ctx: Ctx, env: { slug: string; client_id: number; domains: string[] }): Promise<string[]> {
  const given = await provisionalAddress(ctx.db, env.slug, env.client_id);
  return env.domains.filter((d) => d !== given && !d.endsWith('.preview.localhost'));
}

/** An environment a new server may take: the sites of private customers are not the team's to move. */
async function movableEnv(ctx: Ctx, envId: number, back = false) {
  const env = (await ctx.db.query(
    `SELECT e.*, s.client_id, s.runtime_pack, s.mode, s.name AS site_name, s.slug AS site_slug, c.private
       FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE e.id=$1`, [envId])).rows[0];
  if (!env || (env.private && !back)) throw new HttpError(404, t('This site is no longer on the old server'));
  return env;
}

/** Everything on this server, without a secret: what the new server shows before anything is copied. */
async function inventory(ctx: Ctx) {
  const { db } = ctx;
  const clients = (await db.query(`SELECT id, name, status, private, is_reseller, parent_id FROM clients WHERE status <> 'terminated' ORDER BY name`)).rows;
  const sites = (await db.query(
    `SELECT e.id, e.name AS environment, e.slug, e.domains, e.status, e.runtime_branch, e.runtime_variant, e.build_mode, s.id AS site_id, s.name, s.client_id, s.runtime_pack,
            EXISTS (SELECT 1 FROM wp_components w WHERE w.environment_id=e.id AND w.type='core') AS wordpress,
            (SELECT engine FROM databases d WHERE d.environment_id=e.id) AS database,
            (SELECT COALESCE(jsonb_agg(kind), '[]') FROM coolify_services v WHERE v.environment_id=e.id) AS services,
            (SELECT disk_mb FROM usage_samples u WHERE u.environment_id=e.id ORDER BY at DESC LIMIT 1) AS disk_mb
       FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE NOT c.private AND c.status <> 'terminated' ORDER BY s.name, e.id`)).rows;
  for (const s of sites) s.domains = await ownDomains(ctx, s);
  const count = async (sql: string) => Number((await db.query(sql)).rows[0].n);
  return {
    clients: clients.map((c: any) => ({ id: c.id, name: c.name, status: c.status, private: c.private, reseller: c.is_reseller, parent: c.parent_id })), sites, mail: await mailInventory(ctx), apps: await appInventoryOf(ctx),
    // Shown as not taken by this version: nothing is left out in silence.
    others: { mailboxes: await count(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id JOIN clients c ON c.id=d.client_id WHERE c.private`), services: await count(`SELECT count(*)::int AS n FROM service_instances i JOIN clients c ON c.id=i.client_id WHERE i.status <> 'removed' AND c.private`),
      team: await count(`SELECT count(*)::int AS n FROM users WHERE role <> 'client' AND NOT is_service AND NOT disabled`) },
  };
}

const PLAN_COLUMNS = ['name', 'max_sites', 'cpu_limit', 'memory_mb', 'disk_mb', 'php_memory_max', 'backup_retention_days', 'allow_sleep', 'mail_per_hour', 'mail_per_day', 'mailboxes_max', 'mailbox_quota_mb', 'disabled_features', 'backups_per_day_max', 'services_max', 'services_cpu', 'services_memory_mb', 'services_disk_mb'] as const;
/** Settings of an environment that go along as they are. The rest is made on the new server, or held until the switch. */
const ENV_COLUMNS = ['runtime_branch', 'runtime_variant', 'version_policy', 'pinned_patch', 'git_repo', 'git_branch', 'settings', 'webhook_secret', 'backup_hour', 'backup_hours', 'backup_keep_last',
  'web_rules', 'build_mode', 'dockerfile_path', 'app_port', 'uptime_interval_min', 'uptime_fail_threshold', 'wp_auto_update_hour', 'scan_mode', 'scan_hours', 'source_image', 'inline_dockerfile', 'forge_repo',
  'release_command', 'post_deploy_command'] as const;
const pick = (row: any, cols: readonly string[]) => Object.fromEntries(cols.map((c) => [c, row[c] ?? null]));

/** A customer with their plan and people (what each may do on the site named, if any). */
export async function describeCustomer(ctx: Ctx, clientId: number, siteId: number | null) {
  const all = async (sql: string, p: unknown[]) => (await ctx.db.query(sql, p)).rows;
  const client = (await all(`SELECT * FROM clients WHERE id=$1`, [clientId]))[0];
  const plan = (await all(`SELECT * FROM plans WHERE id=$1`, [client.plan_id]))[0];
  return {
    plan: { id: plan.id, ...pick(plan, PLAN_COLUMNS) },
    client: { id: client.id, name: client.name, slug: client.slug, status: client.status, disabled_features: client.disabled_features, mail_backup_hours: client.mail_backup_hours, mail_backup_off: client.mail_backup_off },
    users: await all(`SELECT u.id, u.email, u.name, u.password_hash, u.client_role, u.totp_secret, u.totp_confirmed, u.disabled, u.member_preset, u.all_sites, u.all_sites_permissions, u.mail_access,
                             EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id=u.id) AS passkeys,
                             (SELECT permissions FROM site_permissions p WHERE p.user_id=u.id AND p.site_id=$2) AS permissions
                        FROM users u WHERE u.client_id=$1 AND u.role='client' AND NOT u.is_service ORDER BY u.id`, [client.id, siteId]),
  };
}

/** A site with all it needs to run elsewhere, secrets included: only ever sent sealed. */
async function describeSite(ctx: Ctx, env: any) {
  const { db } = ctx;
  const plain = (s: string | null) => (s ? decryptSecret(ctx.cfg.appKey, s) : null);
  const all = async (sql: string, p: unknown[] = [env.id]) => (await db.query(sql, p)).rows;
  const git = env.git_credential_id ? (await all(`SELECT * FROM git_credentials WHERE id=$1`, [env.git_credential_id]))[0] : null;
  const reg = env.registry_credential_id ? (await all(`SELECT * FROM registry_credentials WHERE id=$1`, [env.registry_credential_id]))[0] : null;
  const forge = env.forge_connection_id ? (await all(`SELECT * FROM forge_connections WHERE id=$1`, [env.forge_connection_id]))[0] : null;
  const last = (await all(`SELECT git_ref, commit_sha FROM deployments WHERE environment_id=$1 AND status='succeeded' ORDER BY id DESC LIMIT 1`))[0] ?? null;
  return {
    ...await describeCustomer(ctx, env.client_id, env.site_id),
    site: { id: env.site_id, name: env.site_name, slug: env.site_slug, runtime_pack: env.runtime_pack, mode: env.mode },
    env: { id: env.id, name: env.name, slug: env.slug, ...pick(env, ENV_COLUMNS), env_vars: env.env_vars ?? {}, stopped: (isAway(env.moved) ? env.moved.was : env.status) === 'stopped', deployed: last },
    held: { domains: await ownDomains(ctx, env), sleep_after_min: env.sleep_after_min, wp_auto_update: env.wp_auto_update, backup_off: env.backup_off,
      mail_mode: (await all(`SELECT mode FROM mail_accounts WHERE environment_id=$1`))[0]?.mode ?? 'deliver' },
    database: (await all(`SELECT engine, name, username, password_enc FROM databases WHERE environment_id=$1`)).map((d) => ({ engine: d.engine, name: d.name, username: d.username, password: plain(d.password_enc) }))[0] ?? null,
    services: await all(`SELECT kind, env_var FROM coolify_services WHERE environment_id=$1 ORDER BY id`),
    apps: (await all(`SELECT DISTINCT instance_id AS id FROM service_connections WHERE environment_id=$1 ORDER BY 1`)).map((x) => x.id),
    accounts: await all(`SELECT kind, username, label, password_hash, public_keys, root_path, permission, expires_at, allowed_ips, status, is_primary FROM access_accounts WHERE environment_id=$1 ORDER BY id`),
    cron: await all(`SELECT name, schedule, command, enabled, timeout_s FROM cron_jobs WHERE environment_id=$1 ORDER BY id`),
    notifications: (await all(`SELECT kind, label, target, secret_enc, events, active FROM notification_channels WHERE environment_id=$1 ORDER BY id`)).map(({ secret_enc, ...n }) => ({ ...n, secret: plain(secret_enc) })),
    git: git && { id: git.id, own: git.client_id != null, name: git.name, kind: git.kind, host: git.host, port: git.port, username: git.username, secret: plain(git.secret_enc), public_key: git.public_key, known_hosts: git.known_hosts, fingerprints: git.fingerprints, pinned: git.pinned },
    registry: reg && { id: reg.id, own: reg.client_id != null, name: reg.name, host: reg.host, username: reg.username, secret: plain(reg.secret_enc) },
    forge: forge && { id: forge.id, own: forge.client_id != null, provider: forge.provider, url: forge.url, account: forge.account, username: forge.username, token: plain(forge.token_enc) },
  };
}

// ---------------------------------------------------------------- new server: asking

export interface Link { url: string; id: string; key: Buffer; peer: string }

/** The old server could not be reached, or was busy: worth asking again later. */
export class Unreachable extends Error {}

/** One sealed question and its answer, opened. */
export async function ask(link: Link, op: string, args: Record<string, unknown> = {}, limits: { timeoutMs?: number } = {}): Promise<any> {
  return JSON.parse((await askBytes(link, op, args, limits)).toString('utf8'));
}

export async function askBytes(link: Link, op: string, args: Record<string, unknown> = {}, limits: { timeoutMs?: number; maxBytes?: number } = {}): Promise<Buffer> {
  const nonce = randomBytes(16).toString('hex');
  let res: Response;
  try {
    res = await egressFetch(`${link.url}/transfer/v1/call`, { scope: 'team', httpsOnly: false, method: 'POST', timeoutMs: limits.timeoutMs ?? 60_000, maxBytes: limits.maxBytes ?? 64 * 1024 * 1024,
      headers: { 'content-type': 'application/octet-stream', [MOVE_HEADER]: link.id }, body: seal(link.key, `request|${link.id}`, Buffer.from(JSON.stringify({ op, nonce, peer: link.peer, ...args }))) });
  } catch (e) { throw new Unreachable(t('The old server does not answer: {reason}', { reason: (e as Error).message })); }
  const body = Buffer.from(await res.arrayBuffer().catch((e) => { throw new Unreachable(t('The old server does not answer: {reason}', { reason: (e as Error).message })); }));
  if (res.status !== 200) {
    let said = `HTTP ${res.status}`;
    try { said = String(JSON.parse(body.toString('utf8')).error ?? said).slice(0, 500); } catch { /* not one of our answers */ }
    if (res.status === 404 && !/^\{/.test(body.toString('utf8', 0, 1))) said = t('it does not know transfers: update it first');
    const why = t('The old server answered: {said}', { said });
    if (res.status >= 500 || res.status === 429 || res.status === 408) throw new Unreachable(why);
    throw new HttpError(422, why);
  }
  try { return open(link.key, `answer|${nonce}`, body); } catch (e) {
    if (e instanceof SealError) throw new HttpError(422, t('The answer of the old server could not be verified'));
    throw e;
  }
}

const helloShape = z.object({ protocol: z.number(), id: z.string().regex(/^[a-f0-9]{32}$/), version: z.string().max(60), name: z.string().max(260) });
const text = z.string().max(500);
const inventoryShape = z.object({
  clients: z.array(z.object({ id: z.number().int(), name: text, status: text, private: z.boolean(), reseller: z.boolean().catch(false), parent: z.number().int().nullable() })),
  sites: z.array(z.object({ id: z.number().int(), environment: text, slug: text, domains: z.array(text), status: text, runtime_branch: text, runtime_variant: text, build_mode: text.nullable(),
    site_id: z.number().int(), name: text, client_id: z.number().int(), runtime_pack: text, wordpress: z.boolean(), database: text.nullable(), services: z.array(text), disk_mb: z.number().nullable() })),
  mail: z.array(z.object({ id: z.number().int(), domain: text, client_id: z.number().int(), mailboxes: z.number().int(), used_mb: z.number().nullable() })).nullable().default(null), // null: a server that does not know mail transfers
  apps: appInventory.nullable().default(null),
  others: z.object({ mailboxes: z.number(), services: z.number(), team: z.number() }),
});
type Inventory = z.infer<typeof inventoryShape>;

export async function openMove(ctx: Ctx, a: Actor, codeText: string) {
  const code = parseCode(codeText);
  if (code.url === ctx.cfg.publicUrl.replace(/\/+$/, '')) throw new HttpError(422, t('This code comes from this very server: create it on the old one'));
  if ((await ctx.db.query(`SELECT 1 FROM moves WHERE code_id=$1`, [code.id])).rows.length) throw new HttpError(409, t('This code is already in use here'));
  const link: Link = { ...code, peer: randomBytes(32).toString('base64url') };
  const hello = helloShape.parse(await ask(link, 'hello', { name: new URL(ctx.cfg.publicUrl).hostname }).catch(asHttp));
  if (hello.protocol !== MOVE_PROTOCOL) throw new HttpError(422, t('The two servers do not have compatible versions: update both, then create a new code'));
  if (hello.id === await installationId(ctx.db)) throw new HttpError(422, t('This code comes from this very server: create it on the old one'));
  const inv = inventoryShape.parse(await ask(link, 'inventory').catch(asHttp));
  const row = (await ctx.db.query(`INSERT INTO moves (url, code_id, secret_enc, peer_enc, source, name, version, inventory, inventory_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9) RETURNING id`,
    [link.url, link.id, encryptSecret(ctx.cfg.appKey, link.key.toString('base64')), encryptSecret(ctx.cfg.appKey, link.peer), hello.id, hello.name, hello.version, JSON.stringify(inv), a.id])).rows[0];
  await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.opened', details: { move: row.id, server: hello.name } });
  return { id: row.id as number };
}
const asHttp = (e: unknown): never => { throw e instanceof Unreachable ? new HttpError(502, e.message) : e; };

export function linkOf(ctx: Ctx, m: any): Link {
  if (!m.secret_enc || !m.peer_enc) throw new HttpError(409, t('This transfer is closed: create a new code on the old server'));
  return { url: m.url, id: m.code_id, key: Buffer.from(decryptSecret(ctx.cfg.appKey, m.secret_enc), 'base64'), peer: decryptSecret(ctx.cfg.appKey, m.peer_enc) };
}

async function moveRow(q: Queryable, id: number) {
  const m = (await q.query(`SELECT * FROM moves WHERE id=$1`, [id])).rows[0];
  if (!m) throw new HttpError(404, t('Transfer not found'));
  return m;
}

export async function refreshMove(ctx: Ctx, id: number) {
  const m = await moveRow(ctx.db, id);
  const inv = inventoryShape.parse(await ask(linkOf(ctx, m), 'inventory').catch(asHttp));
  await ctx.db.query(`UPDATE moves SET inventory=$2, inventory_at=now() WHERE id=$1`, [id, JSON.stringify(inv)]);
  return { ok: true };
}

/** What the site runs on, as the person reads it. */
const typeOf = (ctx: Ctx, s: Inventory['sites'][number]) => (s.build_mode && s.build_mode !== 'pack' ? 'Docker' : s.wordpress ? `WordPress · PHP ${s.runtime_branch}` : `${ctx.packs.get(s.runtime_pack)?.name ?? s.runtime_pack} ${s.runtime_branch}`);

/** Why a site cannot be taken (null: it can). */
function blockerOf(ctx: Ctx, s: Pick<Inventory['sites'][number], 'runtime_pack' | 'build_mode' | 'runtime_branch' | 'runtime_variant'>): string | null {
  const pack = ctx.packs.get(s.runtime_pack);
  if (!pack) return t('This server does not know the technology “{name}”: update it first', { name: s.runtime_pack });
  if ((s.build_mode ?? 'pack') === 'pack') {
    const b = branchViews(pack).find((x) => x.branch === s.runtime_branch);
    if (!b) return t('{name} {branch} is not available on this server: change the version on the old server first', { name: pack.name, branch: s.runtime_branch });
    if (!pack.variants[s.runtime_variant]) return t('The variant “{variant}” of {name} is not available on this server', { name: pack.name, variant: s.runtime_variant });
  }
  if (ctx.agent.name === 'kubernetes') return t('Transfers are not available on a Kubernetes cluster');
  return null;
}

export const alreadyLive = () => t('Already in service on this server: copying again would erase what changed since');

/** A copy that answers on a name of its own, not only on the trial address it was given: visitors may be there. */
export async function inService(q: Queryable, env: { id: number; slug: string; client_id: number; domains: string[] }): Promise<boolean> {
  const items = (await q.query(`SELECT held->>'trial' AS trial, status FROM move_items WHERE environment_id=$1`, [env.id])).rows as { trial: string | null; status: string }[];
  if (items.some((i) => i.status === 'switched')) return true; // even without a domain of its own
  const trials = items.map((i) => i.trial);
  const given = await provisionalAddress(q, env.slug, env.client_id);
  return env.domains.some((d) => d !== given && !trials.includes(d) && !d.endsWith('.preview.localhost'));
}

/** Sites of the old server already in service here. */
async function liveHere(q: Queryable, source: string, sites: Inventory['sites']): Promise<Set<number>> {
  const rows = (await q.query(`SELECT l.remote_id, e.id, e.slug, e.domains, s.client_id FROM move_links l JOIN environments e ON e.id=l.local_id JOIN sites s ON s.id=e.site_id WHERE l.source=$1 AND l.kind='environment' AND l.remote_id = ANY($2)`,
    [source, sites.map((s) => s.id)])).rows;
  const out = new Set<number>();
  for (const r of rows) if (await inService(q, r)) out.add(r.remote_id);
  return out;
}

export async function describeMove(ctx: Ctx, id: number) {
  const m = await moveRow(ctx.db, id);
  const inv = m.inventory as Inventory;
  const { shownPhase } = await import('./op-progress.js');
  const items = (await ctx.db.query(
    `SELECT i.*, e.status AS env_status, e.domains AS env_domains,
            (SELECT o.payload->'progress' FROM operations o WHERE o.environment_id=i.environment_id AND o.kind IN ('move-copy','move-switch') AND o.status='running' ORDER BY o.id DESC LIMIT 1) AS progress,
            (i.status='switching' AND EXISTS (SELECT 1 FROM move_services x WHERE x.group_id=i.group_id AND x.status='switching' AND NOT x.state ? 'opened' AND NOT i.state ? 'opened' AND NOT i.state ? 'back')) AS waits_apps
       FROM move_items i LEFT JOIN environments e ON e.id=i.environment_id WHERE i.move_id=$1 ORDER BY i.id`, [id])).rows;
  const taken = await domainsInUse(ctx.db, ctx.cfg.publicUrl, inv.sites.flatMap((s) => s.domains));
  const already = new Map((await ctx.db.query(`SELECT l.remote_id, l.local_id FROM move_links l JOIN environments e ON e.id=l.local_id WHERE l.source=$1 AND l.kind='environment'`, [m.source])).rows.map((r: any) => [r.remote_id, r.local_id]));
  const live = await liveHere(ctx.db, m.source, inv.sites);
  return {
    id: m.id, name: m.name, url: m.url, version: m.version, created_at: m.created_at, inventory_at: m.inventory_at, closed_at: m.closed_at, others: inv.others, mail: await describeMails(ctx, m), applications: await describeApps(ctx, m),
    clients: inv.clients.filter((c) => !c.reseller || inv.sites.some((s) => s.client_id === c.id)),
    sites: inv.sites.map((s) => ({ ...s, type: typeOf(ctx, s), blocker: blockerOf(ctx, s) ?? (live.has(s.id) ? alreadyLive() : null), taken_domains: live.has(s.id) ? [] : s.domains.filter((d) => taken.has(d.toLowerCase())), here: already.get(s.id) ?? null })),
    items: items.map((i: any) => ({ id: i.id, remote_env: i.remote_env, label: i.label, environment_id: i.environment_id, status: i.status, error: i.error, report: i.report, domains: i.held.domains ?? [],
      trial: i.env_domains?.[0] ?? null, copied_at: i.copied_at, switched_at: i.switched_at, back: i.state.back === true, progress: shownPhase(i.status === 'switching' ? 'move-switch' : 'move-copy', i.progress ?? (i.waits_apps ? { phase: 'apps' } : null)) })),
  };
}

export async function listMoves(ctx: Ctx) {
  return (await ctx.db.query(`SELECT m.id, m.name, m.url, m.created_at, m.closed_at, (SELECT count(*)::int FROM move_items i WHERE i.move_id=m.id) AS items,
                                     (SELECT count(*)::int FROM move_items i WHERE i.move_id=m.id AND i.status IN ('copied','switched')) AS copied,
                                     (SELECT count(*)::int FROM move_items i WHERE i.move_id=m.id AND i.status='failed') AS failed
                                FROM moves m ORDER BY m.id DESC LIMIT 50`)).rows;
}

/** Copies the sites chosen; one already copied is brought up to date (only the differences). */
export async function startMove(ctx: Ctx, a: Actor, id: number, envs: number[]) {
  const m = await moveRow(ctx.db, id);
  linkOf(ctx, m);
  const inv = m.inventory as Inventory;
  const chosen = inv.sites.filter((s) => envs.includes(s.id));
  if (!chosen.length || chosen.length !== new Set(envs).size) throw new HttpError(422, t('Some of these sites are no longer in the list: read it again'));
  const live = await liveHere(ctx.db, m.source, chosen);
  const blocked = chosen.filter((s) => blockerOf(ctx, s) || live.has(s.id));
  if (blocked.length) throw new HttpError(422, t('These sites cannot be taken: {names}', { names: blocked.map((s) => s.name).join(', ') }));
  const { nudgeWorker } = await import('./operations.js');
  let queued = 0;
  await ctx.db.tx(async (q) => {
    for (const s of chosen) {
      const row = (await q.query(
        `INSERT INTO move_items (move_id, remote_env, label, created_by) VALUES ($1,$2,$3,$4)
         ON CONFLICT (move_id, remote_env) DO UPDATE SET status='queued', error=NULL, tries=0, state='{}', held=CASE WHEN move_items.environment_id IS NULL THEN '{}' ELSE move_items.held END WHERE move_items.status IN ('copied','failed','cancelled') RETURNING id, environment_id`,
        [id, s.id, s.environment === 'production' ? s.name : `${s.name} (${s.environment})`, a.id])).rows[0];
      if (!row) continue; // already under way
      queued++;
      await queueItem(q, row, a.id);
    }
    await audit(q, { actorId: a.id, ip: a.ip, action: 'move.started', details: { move: id, sites: queued } });
  });
  setTimeout(nudgeWorker, 50);
  return { queued };
}

/** Work that would write in a site a transfer is still bringing: the next turn of the copy would undo it, or mix both. */
export async function assertNotMoving(q: Queryable, ...envIds: number[]) {
  if ((await q.query(`SELECT 1 FROM move_items WHERE environment_id = ANY($1::int[]) AND status IN ('queued','running','waiting','switching')`, [envIds])).rows.length) {
    throw new HttpError(409, t('This site is being transferred from another server: wait for the end of the copy, or stop it first'));
  }
}

/** The sites of a private customer are not the team's to change, wherever the copy comes from. */
async function assertTeamMay(q: Queryable, clientId: number) {
  if ((await q.query(`SELECT 1 FROM clients WHERE id=$1 AND private`, [clientId])).rows.length) throw new Error(t('This customer is private on this server: only they can bring sites here'));
}

export const queueItem = (q: Queryable, item: { id: number; environment_id: number | null }, by: number | null, waitMin = 0, kind = item.environment_id ? 'move-copy' : 'move-prepare') =>
  q.query(`INSERT INTO operations (environment_id, kind, payload, requested_by, not_before) VALUES ($1,$2,$3,$4, now() + $5::float8 * interval '1 minute')`,
    [item.environment_id, kind, JSON.stringify({ itemId: item.id }), by, waitMin]);

export async function cancelItem(ctx: Ctx, a: Actor, moveId: number, itemId: number) {
  const r = (await ctx.db.query(`UPDATE move_items SET status='cancelled', error=NULL WHERE id=$1 AND move_id=$2 AND status IN ('queued','running','waiting') RETURNING id, label`, [itemId, moveId])).rows[0];
  if (!r) throw new HttpError(409, t('This copy is already over'));
  await ctx.db.query(`UPDATE operations SET status='cancelled', finished_at=now() WHERE status='queued' AND kind IN ('move-prepare','move-copy') AND (payload->>'itemId')::int=$1`, [itemId]);
  await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.cancelled', details: { move: moveId, site: r.label } });
  return { ok: true };
}

/** Forgets the secret of the code. What was copied stays. */
export async function closeMove(ctx: Ctx, a: Actor, id: number) {
  await moveRow(ctx.db, id);
  if ((await ctx.db.query(`SELECT 1 FROM move_items WHERE move_id=$1 AND status IN ('queued','running','waiting','switching')`, [id])).rows.length) throw new HttpError(409, t('Copies are still under way: wait for them, or stop them first'));
  if ((await ctx.db.query(`SELECT 1 FROM move_mails WHERE move_id=$1 AND status IN ('queued','copying','following','waiting')`, [id])).rows.length) throw new HttpError(409, t('Mailboxes are still being brought from the old server: wait until their DNS leads here, or stop them first'));
  if ((await ctx.db.query(`SELECT 1 FROM move_services WHERE move_id=$1 AND status IN ('queued','copying','waiting','switching')`, [id])).rows.length) throw new HttpError(409, t('Copies are still under way: wait for them, or stop them first'));
  await ctx.db.query(`UPDATE moves SET secret_enc=NULL, peer_enc=NULL, closed_at=COALESCE(closed_at, now()) WHERE id=$1`, [id]);
  await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.closed', details: { move: id } });
  return { ok: true };
}

// ---------------------------------------------------------------- new server: creating

const nullableText = z.string().max(100_000).nullable();
const jsonObject = z.record(z.string(), z.any());

const siteShape = z.object({
  ...customerShape,
  site: z.object({ id: z.number().int(), name: text, slug, runtime_pack: z.string().regex(/^[a-z0-9-]{1,40}$/), mode: text }),
  env: z.looseObject({ id: z.number().int(), name: z.string().regex(/^[a-z][a-z0-9-]{0,19}$/), slug, settings: jsonObject, env_vars: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(100_000)), stopped: z.boolean(),
    runtime_branch: text, runtime_variant: text, build_mode: z.enum(['pack', 'dockerfile', 'image', 'inline']).nullable(),
    deployed: z.object({ git_ref: nullableText, commit_sha: nullableText }).nullable() }),
  held: z.object({ domains: z.array(z.string().max(253)).max(100), sleep_after_min: z.number().int().nullable(), wp_auto_update: text, backup_off: z.boolean(), mail_mode: z.enum(['deliver', 'capture', 'disabled']) }),
  database: z.object({ engine: text, name: z.string().regex(identRe), username: z.string().regex(identRe), password: z.string().min(1).max(200) }).nullable(),
  services: z.array(z.object({ kind: z.enum(['redis', 'postgresql']), env_var: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) })).max(10),
  apps: z.array(z.number().int()).max(100).default([]), // catalogue applications it is connected to, by their numbers there
  // Checked one by one (server-move-checks.ts).
  accounts: z.array(z.any()).max(200), cron: z.array(z.any()).max(500), notifications: z.array(z.any()).max(100),
  git: z.any(), registry: z.any(), forge: z.any(),
});
type SiteDoc = z.infer<typeof siteShape>;

export const itemRow = async (q: Queryable, id: number) => (await q.query(`SELECT i.*, m.source, m.url, m.code_id, m.secret_enc, m.peer_enc, m.name AS server FROM move_items i JOIN moves m ON m.id=i.move_id WHERE i.id=$1`, [id])).rows[0];

/** What the agents say in English about what the person can act on, in the words of the panel. */
export function inWords(m: string): string {
  const room = /not enough free disk space (on this server|to export the database) \((\d+) MB needed, (\d+) MB free\)/.exec(m);
  if (room) {
    return room[1] === 'on this server' ? t('Not enough free disk space on this server: {needed} MB needed, {free} MB free', { needed: room[2], free: room[3] })
      : t('Not enough free disk space on the old server to export the database: {needed} MB needed, {free} MB free', { needed: room[2], free: room[3] });
  }
  if (/old server (unreachable|busy)/.test(m)) return t('The old server cannot be reached');
  if (/keeps losing the export|the database received is not the one sent|export of the database is not complete/.test(m)) return t('The export of the database did not arrive whole: start the copy again');
  return m;
}

/** Records why an item stopped: the old server out of reach is asked again, later and later. */
async function setback(ctx: Ctx, item: any, e: unknown, by: number | null) {
  const message = inWords(String((e as Error).message)).slice(0, 1000);
  if (e instanceof Unreachable && item.tries + 1 < MAX_TRIES) {
    const r = (await ctx.db.query(`UPDATE move_items SET status='waiting', tries=tries+1, error=$2 WHERE id=$1 AND status <> 'cancelled' RETURNING id, environment_id`, [item.id, message])).rows[0];
    if (r) await queueItem(ctx.db, r, by, Math.min(2 ** item.tries, 60));
    return;
  }
  await ctx.db.query(`UPDATE move_items SET status='failed', error=$2 WHERE id=$1 AND status <> 'cancelled'`, [item.id, message]);
  throw e;
}

/** Operation move-prepare: creates here what the site needs, from the description the old server gives of it. */
export async function runMovePrepare(ctx: Ctx, op: any) {
  const item = await itemRow(ctx.db, op.payload.itemId);
  if (!item || item.status === 'cancelled') return;
  await ctx.db.query(`UPDATE move_items SET status='running', error=NULL WHERE id=$1`, [item.id]);
  try {
    const parsed = siteShape.safeParse(await ask(linkOf(ctx, item), 'site', { env: item.remote_env }));
    if (!parsed.success) throw new Error(t('The old server described this site in a way this version does not understand ({where})', { where: parsed.error.issues[0].path.join('.') }));
    const envId = await createFrom(ctx, item, parsed.data, op.requested_by);
    await queueItem(ctx.db, { id: item.id, environment_id: envId }, op.requested_by);
  } catch (e) { await setback(ctx, item, e, op.requested_by); }
}

/** The parts of a description that are checked piece by piece: what this server takes, and what it leaves out. */
async function checkedParts(ctx: Ctx, d: SiteDoc) {
  const pack = ctx.packs.get(d.site.runtime_pack);
  if (!pack) throw new Error(t('This server does not know the technology “{name}”: update it first', { name: d.site.runtime_pack }));
  // Asked again: the list shown first may be older than this description.
  const stop = blockerOf(ctx, { ...d.env, runtime_pack: d.site.runtime_pack });
  if (stop) throw new Error(stop);
  const refused: string[] = [], left: string[] = [], settings: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d.env.settings)) {
    // One setting this version no longer takes must not keep the site from coming.
    try { Object.assign(settings, validateSettings(pack, planOf(d.plan as any), 'superadmin', { [k]: v })); } catch { refused.push(k); }
  }
  const columns = checkedColumns(d.env, ENV_COLUMNS.filter((c) => !['settings', 'runtime_branch', 'runtime_variant', 'build_mode'].includes(c)));
  refused.push(...columns.refused);
  const accounts = await checkedList(d.accounts, movedAccount, (n) => left.push(n));
  const cronJobs = await checkedList(d.cron, movedJob, (n) => left.push(n), checkJob);
  const alerts = await checkedList(d.notifications, movedChannel, (n) => left.push(n), checkChannel);
  return { settings, columns: columns.values as Record<string, any>, accounts, cronJobs, alerts, refused, left };
}
type Parts = Awaited<ReturnType<typeof checkedParts>>;
const leftOut = ({ left, refused }: Pick<Parts, 'left' | 'refused'>) => [
  ...(left.length ? [t('Not valid on this server, to be made again by hand: {names}', { names: left.join(', ') })] : []),
  ...(refused.length ? [t('Settings this server does not take, left at their default: {names}', { names: refused.join(', ') })] : [])];

/** Tells whether these parts changed on the old server since they were last read. */
const seenOf = (d: SiteDoc) => ({ accounts: sha256(JSON.stringify(d.accounts)), cron: sha256(JSON.stringify(d.cron)), notifications: sha256(JSON.stringify(d.notifications)) });

async function putAccounts(q: Queryable, env: { id: number; slug: string }, list: Parts['accounts'], by: number | null, notes: string[]) {
  const { accountUsername } = await import('../routes/api.js');
  if (!list.some((x) => x.is_primary)) {
    await q.query(`INSERT INTO access_accounts (environment_id, kind, username, label, is_primary, created_by) VALUES ($1,'sftp',$2,'Compte principal',TRUE,$3)`, [env.id, accountUsername(env.slug, env.id), by]);
  }
  for (const [i, x] of list.entries()) {
    const username = (await q.query(`SELECT 1 FROM access_accounts WHERE username=$1`, [x.username])).rows.length ? accountUsername(env.slug, env.id, x.is_primary ? '' : `${x.kind}${i + 1}`) : x.username;
    if (username !== x.username) notes.push(t('The file account {former} is now called {now}', { former: x.username, now: username }));
    await q.query(`INSERT INTO access_accounts (environment_id, kind, username, label, password_hash, public_keys, root_path, permission, expires_at, allowed_ips, status, is_primary, created_by)
                   VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,'/'),COALESCE($8,'rw'),$9,$10,$11,$12,$13)`,
      [env.id, x.kind, username, x.label, x.password_hash, JSON.stringify(x.public_keys), x.root_path, x.permission, x.expires_at, JSON.stringify(x.allowed_ips), x.status, x.is_primary, by]);
  }
}

/** Scheduled tasks, all stopped; returns those the switch starts. */
async function putCron(q: Queryable, envId: number, list: Parts['cronJobs'], by: number | null): Promise<number[]> {
  const on: number[] = [];
  for (const c of list) {
    const r = (await q.query(`INSERT INTO cron_jobs (environment_id, name, schedule, command, enabled, timeout_s, created_by) VALUES ($1,$2,$3,$4,FALSE,$5,$6) RETURNING id`, [envId, c.name, c.schedule, c.command, c.timeout_s, by])).rows[0];
    if (c.enabled) on.push(r.id);
  }
  return on;
}

/** Notification channels, all silent; returns those the switch starts. */
async function putChannels(ctx: Ctx, q: Queryable, envId: number, list: Parts['alerts'], by: number | null): Promise<number[]> {
  const on: number[] = [];
  for (const n of list) {
    const r = (await q.query(`INSERT INTO notification_channels (environment_id, kind, label, target, secret_enc, events, active, created_by) VALUES ($1,$2,$3,$4,$5,$6,FALSE,$7) RETURNING id`,
      [envId, n.kind, n.label, n.target, n.secret ? encryptSecret(ctx.cfg.appKey, n.secret) : null, n.events, by])).rows[0];
    if (n.active) on.push(r.id);
  }
  return on;
}

/** What a running container is made of: a change here needs a deployment. */
const DEPLOYED_COLUMNS = ['git_repo', 'git_branch', 'dockerfile_path', 'app_port', 'source_image', 'inline_dockerfile', 'release_command', 'post_deploy_command'];

/**
 * Brings the settings of a copy up to date with the old server, whose site lived on since the first copy: domains,
 * variables, versions, scheduled tasks, notifications, file accounts. held.deploy stays until the site was deployed again with them.
 */
async function updateFrom(ctx: Ctx, env: any, item: any, by: number | null) {
  const parsed = siteShape.safeParse(await ask(linkOf(ctx, item), 'site', { env: item.remote_env }));
  if (!parsed.success) throw new Error(t('The old server described this site in a way this version does not understand ({where})', { where: parsed.error.issues[0].path.join('.') }));
  const d = parsed.data, held = item.held, parts = await checkedParts(ctx, d), notes = leftOut(parts);
  const mine = (await ctx.db.query(`SELECT name, username, password_enc FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  if (!!mine !== !!d.database || d.site.runtime_pack !== env.runtime_pack) throw new Error(t('This site changed too much on the old server since its first copy: delete the copy here, then copy it again'));
  // Names given by this server stay; everything else follows.
  const ours = Object.fromEntries(['DB_HOST', 'DB_NAME', 'DB_USER', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_SECURE', ...(held.services ?? []).map((s: any) => s.env_var)].filter((k) => (mine || !k.startsWith('DB_')) && k in env.env_vars).map((k) => [k, env.env_vars[k]]));
  const vars = { ...d.env.env_vars, ...ours, ...(d.database ? { DB_PASSWORD: d.database.password } : {}) };
  const now: Record<string, unknown> = { settings: parts.settings, env_vars: vars, runtime_branch: d.env.runtime_branch, runtime_variant: d.env.runtime_variant, build_mode: d.env.build_mode ?? 'pack',
    ...Object.fromEntries(Object.keys(envColumns).filter((c) => d.env[c] === null).map((c) => [c, null])), ...parts.columns };
  const deploy = ['settings', 'env_vars', 'runtime_branch', 'runtime_variant', 'build_mode', ...DEPLOYED_COLUMNS].some((c) => c in now && !isDeepStrictEqual(now[c] ?? null, env[c] ?? null))
    || !isDeepStrictEqual(d.env.deployed, held.deployed ?? null) || d.services.some((s) => !(held.services ?? []).some((h: any) => h.kind === s.kind));
  const seen = seenOf(d), before = held.seen ?? {};
  await ctx.db.tx(async (q) => {
    const cols = Object.keys(now), json = new Set(['settings', 'env_vars', 'web_rules']);
    await q.query(`UPDATE environments SET ${cols.map((c, i) => `${c}=$${i + 2}`).join(', ')} WHERE id=$1`, [env.id, ...cols.map((c) => (json.has(c) ? JSON.stringify(now[c]) : now[c]))]);
    if (d.database) await q.query(`UPDATE databases SET password_enc=$2 WHERE environment_id=$1`, [env.id, encryptSecret(ctx.cfg.appKey, d.database.password)]);
    const next: Record<string, unknown> = { ...d.held, stopped: d.env.stopped, services: d.services, apps: d.apps, deployed: d.env.deployed, seen, ...(deploy ? { deploy } : {}) };
    if (seen.cron !== before.cron) { await q.query(`DELETE FROM cron_jobs WHERE environment_id=$1`, [env.id]); next.cron = await putCron(q, env.id, parts.cronJobs, by); }
    if (seen.notifications !== before.notifications) { await q.query(`DELETE FROM notification_channels WHERE environment_id=$1`, [env.id]); next.channels = await putChannels(ctx, q, env.id, parts.alerts, by); }
    if (seen.accounts !== before.accounts) { await q.query(`DELETE FROM access_accounts WHERE environment_id=$1`, [env.id]); await putAccounts(q, env, parts.accounts, by, notes); }
    await q.query(`UPDATE move_items SET held = held || $2::jsonb, report = report || jsonb_build_object('notes', COALESCE(report->'notes','[]'::jsonb) || $3::jsonb) WHERE id=$1`,
      [item.id, JSON.stringify(next), JSON.stringify(notes.filter((n) => !(item.report.notes ?? []).includes(n)))]);
  });
}

/** What was already created here for the objects of an old server, and names still free. */
export function linksOf(q: Queryable, source: string) {
  return {
    known: async (kind: string, remote: number, table: string): Promise<number | null> =>
      (await q.query(`SELECT l.local_id FROM move_links l JOIN ${table} x ON x.id=l.local_id WHERE l.source=$1 AND l.kind=$2 AND l.remote_id=$3`, [source, kind, remote])).rows[0]?.local_id ?? null,
    remember: (kind: string, remote: number, local: number) =>
      q.query(`INSERT INTO move_links (source, kind, remote_id, local_id) VALUES ($1,$2,$3,$4) ON CONFLICT (source, kind, remote_id) DO UPDATE SET local_id=EXCLUDED.local_id`, [source, kind, remote, local]),
    free: async (sql: string, first: string, next: (n: number) => string) => {
      let v = first;
      for (let n = 2; (await q.query(sql, [v])).rows.length; n++) v = next(n);
      return v;
    },
  };
}
interface From { source: string; server: string }

/** The customer of a description with their plan, created here unless an earlier import did. Call it under the lock 'server-move'. */
export async function putCustomer(q: Queryable, item: From, d: Pick<SiteDoc, 'plan' | 'client'>, notes: string[]): Promise<number> {
  const { known, remember, free } = linksOf(q, item.source);
  // Plan: the same one when it is here already (name and limits), else a copy.
  let planId = await known('plan', d.plan.id, 'plans');
  if (!planId) {
    const same = (await q.query(`SELECT * FROM plans WHERE name=$1`, [d.plan.name])).rows[0];
    const cols = PLAN_COLUMNS.filter((c) => c !== 'name' && (d.plan as any)[c] !== null && (d.plan as any)[c] !== undefined);
    if (same && ['max_sites', 'memory_mb', 'disk_mb', 'php_memory_max'].every((c) => String(same[c]) === String((d.plan as any)[c])) && Number(same.cpu_limit) === d.plan.cpu_limit) planId = same.id;
    else {
      const name = await free(`SELECT 1 FROM plans WHERE name=$1`, d.plan.name, (n) => `${d.plan.name} (${item.server}${n > 2 ? ` ${n - 1}` : ''})`);
      planId = (await q.query(`INSERT INTO plans (name, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [name, ...cols.map((c) => (d.plan as any)[c])])).rows[0].id;
    }
    await remember('plan', d.plan.id, planId!);
  }

  let clientId = await known('client', d.client.id, 'clients');
  if (!clientId) {
    const s = await free(`SELECT 1 FROM clients WHERE slug=$1`, d.client.slug, (n) => `${d.client.slug.slice(0, 70)}-${n}`);
    if (s !== d.client.slug) notes.push(t('A customer with the same short name was already here: “{name}” was added beside it', { name: d.client.name }));
    clientId = (await q.query(`INSERT INTO clients (name, slug, plan_id, status, disabled_features, mail_backup_hours, mail_backup_off) VALUES ($1,$2,$3,$4,COALESCE($5::text[],'{}'),$6,$7) RETURNING id`,
      [d.client.name, s, planId, d.client.status, d.client.disabled_features, d.client.mail_backup_hours, d.client.mail_backup_off])).rows[0].id;
    await remember('client', d.client.id, clientId!);
  }
  await assertTeamMay(q, clientId!);
  return clientId!;
}

/** The customer's people, with their passwords. An address that already has an account here is left alone. */
export async function putPeople(q: Queryable, item: From, d: Pick<SiteDoc, 'users'>, clientId: number, siteId: number | null, notes: string[]) {
  const { known, remember } = linksOf(q, item.source);
  for (const u of d.users) {
    let uid = await known('user', u.id, 'users');
    if (!uid) {
      if ((await q.query(`SELECT 1 FROM users WHERE lower(email)=lower($1)`, [u.email])).rows.length) { notes.push(t('{email} already has an account on this server: it was left as it is', { email: u.email })); continue; }
      uid = (await q.query(`INSERT INTO users (email, name, password_hash, role, client_id, client_role, totp_secret, totp_confirmed, disabled, member_preset, all_sites, all_sites_permissions, mail_access)
                            VALUES ($1,$2,$3,'client',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [u.email, u.name, u.password_hash, clientId, u.client_role, u.totp_secret, u.totp_confirmed, u.disabled, u.member_preset, u.all_sites, JSON.stringify(u.all_sites_permissions), u.mail_access])).rows[0].id;
      await remember('user', u.id, uid!);
      if (u.passkeys) notes.push(t('{email} signed in with a passkey: it only works on the former address, a new one has to be added here', { email: u.email }));
    }
    if (siteId && u.permissions?.length) await q.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [uid, siteId, JSON.stringify(u.permissions)]);
  }
}

async function createFrom(ctx: Ctx, item: any, d: SiteDoc, by: number | null): Promise<number> {
  const { settings, columns, accounts, cronJobs, alerts, refused, left } = await checkedParts(ctx, d);
  const { serverLoads } = await import('../routes/servers.js');
  const loads = await serverLoads(ctx);
  const { ensureMailAccount } = await import('../routes/mail.js');
  const one = async <T>(x: unknown, schema: z.ZodType<T>) => (x ? (await checkedList([x], schema, (n) => left.push(n)))[0] ?? null : null);
  const git = await one(d.git, movedGit), registry = await one(d.registry, movedRegistry), forge = await one(d.forge, movedForge);
  const notes = leftOut({ left, refused });
  const held: Record<string, unknown> = { ...d.held, stopped: d.env.stopped, deploy: true, seen: seenOf(d) };
  const envId = await ctx.db.tx(async (q) => {
    // One creation at a time: two sites of the same customer must meet.
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('server-move'))`);
    const { known, remember, free } = linksOf(q, item.source);

    const before = await known('environment', d.env.id, 'environments');
    if (before) {
      // Copied by an earlier import: what it held back, and what it had to rename, still stand.
      await q.query(`UPDATE move_items i SET environment_id=$2, held=COALESCE(p.held, i.held), report=i.report || jsonb_build_object('notes', COALESCE(p.report->'notes', '[]'::jsonb))
                       FROM (SELECT 1) one LEFT JOIN LATERAL (SELECT held, report FROM move_items WHERE environment_id=$2 AND id <> $1 AND held ? 'trial' ORDER BY id DESC LIMIT 1) p ON TRUE WHERE i.id=$1`, [item.id, before]);
      await assertTeamMay(q, (await q.query(`SELECT s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [before])).rows[0].client_id);
      return before;
    }

    const clientId = await putCustomer(q, item, d, notes);
    const client = (await q.query(`SELECT * FROM clients WHERE id=$1`, [clientId])).rows[0];
    const plan = (await q.query(`SELECT * FROM plans WHERE id=$1`, [client.plan_id])).rows[0];

    let siteId = await known('site', d.site.id, 'sites');
    if (!siteId) {
      let s = d.site.slug;
      for (let n = 2; (await q.query(`SELECT 1 FROM sites WHERE client_id=$1 AND slug=$2`, [clientId, s])).rows.length; n++) s = `${d.site.slug.slice(0, 70)}-${n}`;
      siteId = (await q.query(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [clientId, d.site.name, s, d.site.runtime_pack, d.site.mode])).rows[0].id;
      await remember('site', d.site.id, siteId!);
      const count = Number((await q.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [clientId])).rows[0].n);
      if (plan.max_sites != null && count > plan.max_sites) notes.push(t('“{name}” now has {count} sites here, more than the {max} of its plan', { name: client.name, count, max: plan.max_sites }));
    }
    const site = (await q.query(`SELECT * FROM sites WHERE id=$1`, [siteId])).rows[0];

    await putPeople(q, item, d, clientId, siteId!, notes);

    const credential = async (kind: 'git' | 'registry' | 'forge', table: string, c: any, cols: string[]) => {
      if (!c) return null;
      const here = await known(kind, c.id, table);
      if (here) return here;
      const { rows } = await q.query(`INSERT INTO ${table} (client_id, ${cols.join(', ')}, created_by) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}, $${cols.length + 2}) RETURNING id`,
        [c.own ? clientId : null, ...cols.map((k) => (k.endsWith('_enc') ? encryptSecret(ctx.cfg.appKey, String(c.secret ?? c.token ?? '')) : k === 'fingerprints' ? JSON.stringify(c[k] ?? []) : c[k] ?? null)), by]);
      await remember(kind, c.id, rows[0].id);
      return rows[0].id as number;
    };
    const gitId = await credential('git', 'git_credentials', git, ['name', 'kind', 'host', 'port', 'username', 'secret_enc', 'public_key', 'known_hosts', 'fingerprints', 'pinned']);
    const regId = await credential('registry', 'registry_credentials', registry, ['name', 'host', 'username', 'secret_enc']);
    const forgeId = await credential('forge', 'forge_connections', forge, ['provider', 'url', 'account', 'username', 'token_enc']);

    const siteServer = (await q.query(`SELECT server_id FROM environments WHERE site_id=$1 AND server_id IS NOT NULL LIMIT 1`, [siteId])).rows[0]?.server_id
      // Sites that share an application only reach it on one server.
      ?? (d.apps.length ? (await q.query(`SELECT e.server_id FROM move_items i JOIN moves m ON m.id=i.move_id JOIN environments e ON e.id=i.environment_id
           WHERE m.source=$1 AND e.server_id IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(i.held->'apps') a WHERE a::int = ANY($2::int[])) LIMIT 1`, [item.source, d.apps])).rows[0]?.server_id : null) ?? null;
    const placed = placeEnvironment(loads, plan.memory_mb, siteServer);
    if ('error' in placed) throw new Error(placed.error);
    if ((await q.query(`SELECT 1 FROM environments WHERE site_id=$1 AND name=$2`, [siteId, d.env.name])).rows.length) throw new Error(t('Environment already exists'));
    const s = await free(`SELECT 1 FROM environments WHERE slug=$1`, d.env.slug, (n) => `${d.env.slug.slice(0, 55)}-${n}`);

    // Settings kept as they were; what acts on the outside waits for the switch.
    const cols = Object.keys(columns);
    const json = new Set(['web_rules']);
    const { rows } = await q.query(
      `INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant, build_mode, settings, domains, env_vars, status, server_id, git_credential_id, registry_credential_id, forge_connection_id, backup_off, wp_auto_update${cols.map((c) => `, ${c}`).join('')})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'provisioning',$10,$11,$12,$13,TRUE,'none'${cols.map((_, i) => `, $${i + 14}`).join('')}) RETURNING *`,
      [siteId, d.env.name, s, d.env.runtime_branch, d.env.runtime_variant, d.env.build_mode ?? 'pack', JSON.stringify(settings), JSON.stringify([await provisionalAddress(q, s, clientId)]), JSON.stringify(d.env.env_vars), placed.serverId, gitId, regId, forgeId,
        ...cols.map((c) => (json.has(c) ? JSON.stringify(columns[c]) : columns[c]))]);
    const env = rows[0];
    await setPrimaryPlacement(q, env.id, placed.serverId);
    await remember('environment', d.env.id, env.id);
    await q.query(`INSERT INTO config_revisions (environment_id, number, settings, runtime_branch, runtime_variant, author_id, note) VALUES ($1,1,$2,$3,$4,$5,$6)`,
      [env.id, JSON.stringify(settings), d.env.runtime_branch, d.env.runtime_variant, by, t('Taken from {server}', { server: item.server })]);

    if (d.database) {
      // Name, user and password are kept when they are free: a site may have them written in its own files.
      const wanted = d.database;
      const name = await free(`SELECT 1 FROM databases WHERE name=$1`, ourDatabaseName(wanted.name) ? wanted.name : `navirack_${env.id}_site`, (n) => `navirack_${env.id}_site${n}`);
      const user = await free(`SELECT 1 FROM databases WHERE username=$1`, ourDatabaseUser(wanted.username) ? wanted.username : `u${env.id}_site`, (n) => `u${env.id}_site${n}`);
      const host = [SHARED_DATABASE_HOST, STABLE_DATABASE_HOST].includes(d.env.env_vars.DB_HOST) ? d.env.env_vars.DB_HOST : newDatabaseHost();
      await q.query(`INSERT INTO databases (environment_id, engine, name, username, password_enc) VALUES ($1,$2,$3,$4,$5)`, [env.id, wanted.engine, name, user, encryptSecret(ctx.cfg.appKey, wanted.password)]);
      await q.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify({ DB_HOST: host, DB_NAME: name, DB_USER: user, DB_PASSWORD: wanted.password })]);
      held.database = { before: { DB_NAME: wanted.name, DB_USER: wanted.username, DB_HOST: d.env.env_vars.DB_HOST ?? '' }, after: { DB_NAME: name, DB_USER: user, DB_HOST: host } };
      if ((name !== wanted.name || user !== wanted.username || host !== (d.env.env_vars.DB_HOST ?? host)) ) {
        notes.push(t('The database settings changed (address {host}, database {name}, user {user}): wp-config.php and the variables follow, any other file with the former ones must be corrected', { host, name, user }));
      }
    }
    held.services = d.services;
    held.apps = d.apps;
    held.deployed = d.env.deployed;

    await putAccounts(q, env, accounts, by, notes);
    const cron = await putCron(q, env.id, cronJobs, by), channels = await putChannels(ctx, q, env.id, alerts, by);
    Object.assign(held, { cron, channels, trial: env.domains[0] });
    await ensureMailAccount(q, env);
    await q.query(`UPDATE mail_accounts SET mode='capture' WHERE environment_id=$1 AND mode='deliver'`, [env.id]);
    if (d.env.env_vars.SMTP_USER && !/^smtp-\d+-/.test(d.env.env_vars.SMTP_USER)) notes.push(t('This site sent its e-mails through a server of its own ({host}): put its SMTP variables back after the switch', { host: d.env.env_vars.SMTP_HOST ?? '?' }));
    if (d.held.domains.length > 0 && d.env.git_repo) notes.push(t('Automatic deploys: give the new webhook address to the Git host after the switch'));
    await q.query(`UPDATE move_items SET environment_id=$2, held=$3, report = report || $4::jsonb WHERE id=$1`, [item.id, env.id, JSON.stringify(held), JSON.stringify({ notes })]);
    await audit(q, { actorId: by, clientId: clientId!, environmentId: env.id, action: 'move.site_created', details: { move: item.move_id, server: item.server, site: site.name } });
    return env.id as number;
  });
  return envId;
}

// ---------------------------------------------------------------- new server: copying

/** Operation move-copy: one turn of the copy. Not finished, it queues the next one: the other work of the server gets its turn. */
export async function runMoveCopy(ctx: Ctx, env: any, op: any) {
  const item = await itemRow(ctx.db, op.payload.itemId);
  if (!item || item.status === 'cancelled') return;
  if (item.environment_id !== env.id) throw new Error(t('Transfer not found'));
  await ctx.db.query(`UPDATE move_items SET status='running', error=NULL WHERE id=$1`, [item.id]);
  try {
    if (await inService(ctx.db, env)) throw new Error(alreadyLive());
    await assertTeamMay(ctx.db, env.client_id);
    if (await copyTurn(ctx, env, item, op)) return;
    const again = (await ctx.db.query(`UPDATE move_items SET tries=0 WHERE id=$1 AND status='running' RETURNING id, environment_id`, [item.id])).rows[0];
    if (again) await queueItem(ctx.db, again, op.requested_by);
  } catch (e) {
    const lost = e instanceof Unreachable || e instanceof AgentUnreachable || /old server (unreachable|busy)|unexpected EOF/.test(String((e as Error).message));
    await setback(ctx, item, lost && !(e instanceof Unreachable) ? new Unreachable((e as Error).message) : e, op.requested_by);
  } finally {
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
  }
}

export const suspended = async (q: Queryable, clientId: number) => (await q.query(`SELECT 1 FROM clients WHERE id=$1 AND status <> 'active'`, [clientId])).rows.length > 0;

/** True once the site is copied and answers (or the copy was stopped). ownNames: the last copy, the site then answers on its own domains. */
export async function copyTurn(ctx: Ctx, env: any, item: any, op: any, ownNames?: boolean): Promise<boolean> {
  const { db } = ctx;
  const link = linkOf(ctx, item);
  const from: MoveFrom = { key: link.key.toString('base64'), url: link.url, id: link.id, peer: link.peer, remote: item.remote_env, sliceS: SLICE_S };
  const state: { described?: boolean; files?: boolean; databases?: Record<string, boolean>; dump?: string } = { databases: {}, ...item.state };
  const until = Date.now() + SLICE_S * 1000;
  const save = (report: Record<string, unknown> = {}) => db.query(`UPDATE move_items SET state=$2, report = report || $3::jsonb WHERE id=$1`, [item.id, JSON.stringify(state), JSON.stringify(report)]);
  const stopped = async () => (await db.query(`SELECT status FROM move_items WHERE id=$1`, [item.id])).rows[0]?.status === 'cancelled';
  if (!state.described) {
    // The site lived on since its first copy: its settings are read again before its files.
    await updateFrom(ctx, env, item, op.requested_by);
    state.described = true;
    await save();
    item = await itemRow(db, item.id);
  }
  env = { ...env, ...(await db.query(`SELECT * FROM environments WHERE id=$1`, [env.id])).rows[0] };
  const held = item.held as { deploy?: boolean; database?: { before: Record<string, string>; after: Record<string, string> }; services?: { kind: 'redis' | 'postgresql'; env_var: string }[]; apps?: number[]; deployed?: { git_ref: string | null; commit_sha: string | null } | null };

  if (!state.files) {
    await ctx.agent.moveVolume(env.slug);
    const r = await followSite(ctx, op.id, env.slug, ctx.agent.movePull(env.slug, from));
    if (r.done) state.files = true;
    await save({ files: r.files, bytes: r.bytes, skipped: r.skipped, changed: r.changed, unreadable: r.unreadable });
    if (!r.done) return stopped();
  }
  if (await stopped()) return true;

  const d = (await db.query(`SELECT name, username, password_enc FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
  const wanted: { kind: string; db: { name: string; user: string; password: string } | null }[] = [];
  if (d) wanted.push({ kind: 'mariadb', db: { name: d.name, user: d.username, password: decryptSecret(ctx.cfg.appKey, d.password_enc) } });
  for (const s of held.services ?? []) {
    await addService(ctx, env, s, op.requested_by);
    if (s.kind === 'postgresql') wanted.push({ kind: 'postgresql', db: null });
  }
  for (const w of wanted) {
    if (state.databases![w.kind]) continue;
    const r = await followSite(ctx, op.id, env.slug, ctx.agent.moveDatabase(env.slug, w.kind, w.db, { ...from, dump: state.dump }));
    state.dump = r.done ? undefined : r.dump;
    if (r.done) state.databases![w.kind] = true;
    await save(r.done ? { [`${w.kind}_bytes`]: r.bytes } : {});
    if (await stopped()) return true;
    if (!r.done || Date.now() > until) return false;
  }

  if (ownNames && held.apps?.length) await waitForApps(ctx, item, held.apps, op);
  await reportPhase(db, op.id, 'settle');
  const pw: Record<string, string> = d ? { DB_PASSWORD: wanted[0].db!.password } : {};
  const domain = env.domains[0] as string;
  await ctx.agent.moveSettle(env.slug, { before: { ...held.database?.before, ...pw }, after: { ...held.database?.after, ...pw }, home: domain && !ownNames ? `https://${domain}` : '' });

  if (held.deploy || !env.orchestrator_ref || (await ctx.orch.status(env.orchestrator_ref)) === 'unknown') {
    await reportPhase(db, op.id, 'deploy');
    const { createDeployment, runDeployment } = await import('./operations.js');
    const fresh = (await db.query(`SELECT env_vars FROM environments WHERE id=$1`, [env.id])).rows[0];
    const dep = await createDeployment(ctx, env.id, { trigger: 'manual', authorId: op.requested_by, gitRef: held.deployed?.commit_sha ?? held.deployed?.git_ref ?? null, commitSha: held.deployed?.commit_sha ?? null,
      commitMessage: t('Taken from {server}', { server: item.server }), inline: true });
    await runDeployment(ctx, { ...env, env_vars: fresh.env_vars, status: 'provisioning' }, dep.id);
    if ((await db.query(`SELECT status FROM deployments WHERE id=$1`, [dep.id])).rows[0].status !== 'succeeded') {
      if (ownNames !== undefined || !held.apps?.length) throw new Error(t('Everything was copied, but the site could not start (deploy #{number}): correct the cause, then start the copy again', { number: dep.number }));
      // Its applications only start with the switch: it is deployed again then (held.deploy stays).
      await db.query(`UPDATE move_items SET report = report || '{"no_trial":true}' WHERE id=$1`, [item.id]);
    } else await db.query(`UPDATE move_items SET held = held - 'deploy', report = report - 'no_trial' WHERE id=$1`, [item.id]);
    // The sites of a suspended customer stay off here too.
    if (ownNames === undefined && await suspended(db, env.client_id)) {
      const ref = (await db.query(`SELECT orchestrator_ref FROM environments WHERE id=$1`, [env.id])).rows[0].orchestrator_ref;
      await ctx.orch.stop(ref);
      await db.query(`UPDATE environments SET status='stopped' WHERE id=$1`, [env.id]);
    }
  }
  if (ownNames !== undefined) return true; // the switch goes on (server-switch.ts)
  await db.query(`UPDATE move_items SET status='copied', copied_at=now(), state='{}', error=NULL, tries=0 WHERE id=$1 AND status='running'`, [item.id]);
  await audit(db, { actorId: op.requested_by, clientId: env.client_id, environmentId: env.id, action: 'move.copied', details: { move: item.move_id, server: item.server } });
  return true;
}

/** At the switch, a site starts once the applications it uses run here. */
async function waitForApps(ctx: Ctx, item: any, wanted: number[], op: any) {
  const apps = await appsOf(ctx.db, item.group_id);
  if (wanted.some((n) => !apps.some((a) => a.remote_id === n))) throw new HttpError(409, t('This site now uses another application on the old server: read the list again, copy it, then start the switch again'));
  if (apps.every((a) => a.state.opened || a.status === 'switched')) return;
  await reportPhase(ctx.db, op.id, 'apps');
  throw new Waiting();
}

/** A Redis or PostgreSQL of the site, made here with a password of its own, under the same variable. */
async function addService(ctx: Ctx, env: any, s: { kind: 'redis' | 'postgresql'; env_var: string }, by: number | null) {
  if ((await ctx.db.query(`SELECT 1 FROM coolify_services WHERE environment_id=$1 AND kind=$2`, [env.id, s.kind])).rows.length) return;
  if (!ctx.orch.createDatabase) throw new Error(t('This server cannot add {kind} to a site', { kind: s.kind }));
  const { SERVICE_KINDS } = await import('../routes/services.js');
  const password = randomPassword(24);
  const r = await ctx.orch.createDatabase({ kind: s.kind, projectRef: env.project_ref, serverRef: null, destinationRef: null, name: `navirack-${env.slug}-${s.kind}`.slice(0, 60), password, memoryMb: SERVICE_KINDS[s.kind].memoryMb, environmentSlug: env.slug });
  await ctx.db.tx(async (q) => {
    await q.query(`INSERT INTO coolify_services (environment_id, kind, orchestrator_ref, env_var, created_by) VALUES ($1,$2,$3,$4,$5)`, [env.id, s.kind, r.ref, s.env_var, by]);
    await q.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [env.id, JSON.stringify({ [s.env_var]: SERVICE_KINDS[s.kind].url(r.host, password) })]);
  });
}

/** A copy whose site was deleted here meanwhile does not bring it back. */
export const forgetDeleted = (q: Queryable) =>
  q.query(`UPDATE move_items SET status='cancelled', error=NULL WHERE environment_id IS NULL AND held ? 'trial' AND status IN ('queued','running','waiting','switching','switched')`);

/** After a restart of the panel: the copies it was at go on, the files already here are kept. */
export async function resumeMoves(ctx: Ctx): Promise<void> {
  // Cut short, not failed: they start again just below.
  await ctx.db.query(`UPDATE operations o SET status='cancelled', error=NULL WHERE o.status='failed' AND o.kind IN ('move-prepare','move-copy','move-switch') AND o.finished_at > now() - interval '1 minute'
                        AND EXISTS (SELECT 1 FROM move_items i WHERE i.id=(o.payload->>'itemId')::int AND i.status IN ('running','switching'))`);
  await forgetDeleted(ctx.db);
  const rows = (await ctx.db.query(
    `SELECT i.id, i.environment_id, i.created_by, i.status FROM move_items i WHERE i.status IN ('queued','running','waiting','switching')
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.status IN ('queued','running') AND o.kind IN ('move-prepare','move-copy','move-switch') AND (o.payload->>'itemId')::int=i.id)`)).rows;
  for (const r of rows) {
    if (r.status === 'switching') { await queueItem(ctx.db, r, r.created_by, 0, 'move-switch'); continue; }
    await ctx.db.query(`UPDATE move_items SET status='queued' WHERE id=$1`, [r.id]);
    await queueItem(ctx.db, r, r.created_by);
  }
}
