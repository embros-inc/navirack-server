/**
 * The switch of a site copied from another Navirack server (docs/adr/0024): visitors go from the old server to the new one.
 *
 * New server, operation move-switch: the old server shows a maintenance page and stops the site; the last changes are copied;
 * the certificates come over; the domains, scheduled tasks, e-mails and notifications held until now start here; the
 * old server then hands its visitors over until the DNS is changed. Anything that fails gives the site back to the old server.
 *
 * Old server: environments.moved says where a site is at (closing, then relay). Its data is never touched, and whoever
 * runs that server can take the site back without the new one.
 */
import { randomBytes, X509Certificate } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { AgentUnreachable } from '../agent.js';
import { audit, decryptSecret, encryptSecret, HttpError } from '../lib/core.js';
import { nextRun } from '../lib/cron.js';
import { assertDomainsFree, domainsOfOthers } from '../lib/domain-claims.js';
import type { DnsProvider, DnsZone } from '../lib/dns.js';
import { isPrivateAddress } from '../lib/egress.js';
import { t } from '../lib/i18n.js';
import { isAway, type Moved, type MovedDns } from '../lib/moved.js';
import { webRulesSchema } from '../lib/webrules.js';
import { certInfo } from '../lib/x509.js';
import { entryTargets } from '../routes/certs.js';
import { checkDomain, DOMAIN, normalizeDomain, publicResolver, type Resolver } from '../routes/domains.js';
import { CLAIM_LOCK } from './claim-lock.js';
import { reportPhase } from './op-progress.js';
import { applyRoutes } from './routes-live.js';
import { appItem, appsOf, appsToldBack, assertAppsReady, backApps, groupRow, assertGoingOn, kickApps, listGoneApps, markBack, reopenAbandonedApps, reopenApp, Waiting, wakeGroup, wholeGroup } from './server-move-apps.js';
import { address, certsShape, closed, relayed } from './server-move-checks.js';
import { alreadyLive, ask, copyTurn, inService, inWords, itemRow, linkOf, ownDomains, queueItem, suspended, Unreachable } from './server-move.js';

/** A site closed for its last copy, of which the new server says nothing more, opens again by itself. */
export const ABANDONED_HOURS = 6;
export const SWITCH_TRIES = 6;
/** Between two looks at the applications a site waits for. */
const WAIT_MIN = 5 / 60;
/** Visitors no longer pass through the old server once the DNS has been right for this long. */
export const DNS_SETTLED_HOURS = 24;
/** The old server renews its certificates a month before they end. */
export const RENEW_DAYS = 25;
/** Turns (up to ten minutes apart) that try to tell the old server to open a site again. */
export const BACK_TRIES = 40;
/** Once it opened here, the old server may be handing visitors over to a copy that is stopped again: nearly two days. */
export const backTries = (s: { asked?: boolean; opened?: boolean }) => (s.asked ? SWITCH_TRIES : s.opened ? BACK_TRIES * 7 : BACK_TRIES);
/** A DNS record that cannot be put back is tried again for this long. */
export const RESTORE_DAYS = 7;

// ---------------------------------------------------------------- old server

const save = (q: Queryable, id: number, moved: Moved | null) => q.query(`UPDATE environments SET moved=$2 WHERE id=$1`, [id, moved && JSON.stringify(moved)]);
/** Changes it only if nobody did meanwhile. */
export const swap = async (q: Queryable, id: number, was: Moved, moved: Moved | null, table: 'environments' | 'service_instances' = 'environments') =>
  (await q.query(`UPDATE ${table} SET moved=$2::jsonb WHERE id=$1 AND moved=$3::jsonb RETURNING id`, [id, moved && JSON.stringify(moved), JSON.stringify(was)])).rows.length > 0;
export const reopened = () => new HttpError(409, t('This site was opened again on the old server'));
/** Work queued that would find the site closed and must not be lost: it is waited for. */
const PENDING = ['safety-restore', 'restore', 'restore-path', 'restore-revert', 'sync', 'import', 'db-import'];

/** A code that holds a site closed cannot be stopped: the new server could no longer say that it gives the site back. */
export async function assertCodeIdle(q: Queryable, codeId: number) {
  if ((await q.query(`SELECT 1 FROM environments WHERE moved->>'state'='closing' AND (moved->>'code')::int=$1 UNION ALL SELECT 1 FROM service_instances WHERE moved->>'state'='closing' AND (moved->>'code')::int=$1`, [codeId])).rows.length) {
    throw new HttpError(409, t('A site is being put in service on the other server: wait until it is over, or take the site back first'));
  }
}

/** Addresses of this server and of those it runs: handing visitors to one of them would go round in circles. */
export async function ownAddresses(ctx: Ctx, targets: string[]): Promise<Set<string>> {
  const rows = (await ctx.db.query(`SELECT public_ip, agent_ip FROM servers`)).rows;
  return new Set([...rows.flatMap((x: any) => [x.public_ip, x.agent_ip]), ctx.dns.target, ...targets].filter(Boolean));
}
const targetsOf = (ctx: Ctx, envId: number) => entryTargets(ctx.db, envId, ctx.dns.target ?? null);
export const publicOf = (targets: string[]) => targets.find((a) => address.safeParse(a).success && !isPrivateAddress(a)) ?? null;
const publicAddress = async (ctx: Ctx, envId: number) => publicOf(await targetsOf(ctx, envId));

/** What the new server asks of this one for the switch. The site was already checked to be one it may take. */
export async function answerSwitch(ctx: Ctx, code: any, env: any, b: { op: string; closing?: string; token?: string; to?: string; certs?: string[] }, ip: string) {
  const { db } = ctx;
  const moved = env.moved as Moved | null;
  if (isAway(moved) && moved.code !== code.id) throw new HttpError(409, t('This site already went to another server'));
  const log = (action: string, details: Record<string, unknown> = {}) => audit(db, { ip, clientId: env.client_id, environmentId: env.id, action, details: { server: code.peer_name, ...details } });
  if (b.op === 'reopen') {
    if (isAway(moved)) await reopenSite(ctx, env);
    return { ok: true };
  }
  if (isAway(moved) ? moved.reopening || (b.closing && b.closing !== moved.id) : b.closing || b.op !== 'close') throw reopened();

  // Its visitors still come through the server it was on before: two in a row would lose them.
  if (moved?.state === 'here') throw new HttpError(409, t('This site still receives its visitors through its former server: wait until its DNS leads here for a day'));

  if (b.op === 'close') {
    const id = isAway(moved) ? moved.id : randomBytes(8).toString('hex');
    if (!isAway(moved)) {
      await db.tx(async (q) => {
        // The lock of the worker: no operation starts between the check and the mark.
        await q.query(`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`);
        if ((await q.query(`SELECT 1 FROM operations WHERE environment_id=$1 AND (status='running' OR (status='queued' AND kind = ANY($2)))`, [env.id, PENDING])).rows.length) throw new HttpError(503, t('Another task is under way on this site'));
        await save(q, env.id, { state: 'closing', id, code: code.id, server: code.peer_name, was: env.status, at: new Date().toISOString(), ...(moved?.dns ? { dns: moved.dns } : {}) });
      });
      await log('move.site_closed');
    } else if (!await swap(db, env.id, moved, { ...moved, at: new Date().toISOString() })) throw new HttpError(503, t('Another task is under way on this site'));
    const page = await applyRoutes(ctx, env);
    // Stopped, so that nothing is written any more (its database and files stay readable).
    if (env.orchestrator_ref && env.status !== 'stopped') await ctx.orch.stop(env.orchestrator_ref);
    await db.query(`UPDATE environments SET status='stopped' WHERE id=$1`, [env.id]);
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    return { id, page, address: await publicAddress(ctx, env.id) };
  }
  const names = await ownDomains(ctx, env);
  if (b.op === 'certs') {
    const own = (await db.query(`SELECT kind, domains, cert_pem, key_enc FROM environment_certs WHERE environment_id=$1 AND not_after > now() ORDER BY id`, [env.id])).rows
      .map((c: any) => ({ pasted: c.kind === 'manual', cert: c.cert_pem as string, key: decryptSecret(ctx.cfg.appKey, c.key_enc), domains: (c.domains as string[]).filter((d) => names.includes(d)) })).filter((c: any) => c.domains.length);
    const missing = names.filter((d) => !d.endsWith('.localhost') && !d.startsWith('*.') && !own.some((c: any) => c.domains.includes(d)));
    await log('move.certificates_read');
    // The agent keeps those that also open a site staying here.
    const proxy = missing.length ? await ctx.agent.moveCerts(env.slug, names, await domainsOfOthers(db, ctx.cfg.publicUrl, env.id)) : [];
    return { certs: [...own, ...proxy.map((c) => ({ ...c, domains: c.domains.filter((d) => missing.includes(d)) })).filter((c) => c.domains.length)] };
  }
  // relay
  const away = moved as Moved;
  if (!b.to || !b.token || isPrivateAddress(b.to)) throw new HttpError(422, t('Invalid data'));
  if ((await ownAddresses(ctx, await targetsOf(ctx, env.id))).has(b.to)) throw new HttpError(422, t('The two servers have the same public address: visitors cannot be handed over'));
  let next: Moved = { ...away, state: 'relay', to: b.to, token: b.token, certs: b.certs ?? [], at: new Date().toISOString() };
  if (!await swap(db, env.id, away, next)) throw new HttpError(503, t('Another task is under way on this site'));
  const relay = await applyRoutes(ctx, env);
  await pointDns(ctx, { client_id: env.client_id, targets: await targetsOf(ctx, env.id) }, names, b.to, async (dns) => {
    const now: Moved = { ...next, dns: [...(next.dns ?? []), dns] };
    if (!await swap(db, env.id, next, now)) return false;
    next = now;
    return true;
  });
  if (away.state !== 'relay') await log('move.site_relayed', { to: b.to, relay });
  return { relay, dns: next.dns?.map((d) => d.name) ?? [] };
}

/**
 * Gives a site back to this server: the container if it was running, the routes, then the DNS. The mark stays until all
 * is done: stopped halfway, it is taken up again (reopenAbandoned), and nobody is told that the site is open.
 */
export async function reopenSite(ctx: Ctx, env: any, by: Actor | null = null) {
  const moved: Moved = { ...env.moved, reopening: true };
  if (!env.moved.reopening && !await swap(ctx.db, env.id, env.moved, moved)) throw new HttpError(503, t('Another task is under way on this site'));
  if (env.orchestrator_ref && moved.was !== 'stopped' && !await suspended(ctx.db, env.client_id)) {
    await ctx.orch.start(env.orchestrator_ref);
    await ctx.db.query(`UPDATE environments SET status='running' WHERE id=$1`, [env.id]);
  }
  await applyRoutes(ctx, env);
  // A record that could not be put back is tried again later: the site itself is open.
  const dns = await restoreAll(ctx, moved);
  if (!await swap(ctx.db, env.id, moved, dns.length ? { state: 'restoring', dns, to: moved.to, at: new Date().toISOString() } : null)) return;
  await audit(ctx.db, { actorId: by?.id ?? null, ip: by?.ip, clientId: env.client_id, environmentId: env.id, action: 'move.site_reopened', details: { server: moved.server ?? null } });
  ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
}

export const restoreAll = async (ctx: Ctx, moved: Moved) => {
  const failed: MovedDns[] = [];
  for (const d of moved.dns ?? []) await restoreDns(ctx, d, moved.to ?? null).catch((e) => { failed.push(d); console.error('DNS record not restored', d.name, (e as Error).message); });
  return failed;
};

const envWithClient = async (q: Queryable, id: number) => (await q.query(`SELECT e.*, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [id])).rows[0];

/** Sites of this server that went elsewhere, for its administrator. Those of a private customer: no name, but a way back. */
export async function listGone(ctx: Ctx) {
  const rows = (await ctx.db.query(`SELECT e.id, e.name AS environment, s.name, e.domains, c.private, e.moved->>'state' AS state, e.moved->>'server' AS server, e.moved->>'to' AS "to", e.moved->>'at' AS at
                                      FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE e.moved->>'state' IN ('closing','relay') ORDER BY s.name, e.id`)).rows;
  return [...rows.map(({ private: hidden, ...x }: any) => (hidden ? { ...x, name: t('Site of a private customer'), environment: 'production', domains: [] } : x)), ...await listGoneApps(ctx)];
}

export async function takeBack(ctx: Ctx, a: Actor, envId: number) {
  const env = await envWithClient(ctx.db, envId);
  if (!env || !isAway(env.moved)) throw new HttpError(409, t('This site is already on this server'));
  await reopenTogether(ctx, 'environment_id', envId, a);
  return { ok: true };
}

export async function takeAppBack(ctx: Ctx, a: Actor, id: number) {
  const app = (await ctx.db.query(`SELECT * FROM service_instances WHERE id=$1`, [id])).rows[0];
  if (!app || !isAway(app.moved)) throw new HttpError(409, t('This application is already on this server'));
  await reopenTogether(ctx, 'instance_id', id, a);
  return { ok: true };
}

/** A site or an application, with the applications and sites that left with it: the applications first, the sites need them. */
async function reopenTogether(ctx: Ctx, from: 'environment_id' | 'instance_id', id: number, by: Actor | null) {
  const envs = new Set<number>(from === 'environment_id' ? [id] : []), apps = new Set<number>(from === 'instance_id' ? [id] : []);
  for (let size = -1; size !== envs.size + apps.size;) {
    size = envs.size + apps.size;
    for (const c of (await ctx.db.query(`SELECT c.environment_id, c.instance_id FROM service_connections c JOIN environments e ON e.id=c.environment_id JOIN service_instances i ON i.id=c.instance_id
      WHERE (c.environment_id = ANY($1::int[]) OR c.instance_id = ANY($2::int[])) AND e.moved->>'state' IN ('closing','relay') AND i.moved->>'state' IN ('closing','relay')`, [[...envs], [...apps]])).rows) { envs.add(c.environment_id); apps.add(c.instance_id); }
  }
  // One that cannot be opened does not keep the others closed; what is left is taken up again by reopenAbandoned.
  const failed: unknown[] = [], each = async (ids: Set<number>, open: (n: number) => Promise<unknown>) => { for (const n of ids) await open(n).catch((e) => { failed.push(e); }); };
  await each(apps, async (n) => {
    const app = (await ctx.db.query(`SELECT * FROM service_instances WHERE id=$1`, [n])).rows[0];
    if (app && isAway(app.moved)) await reopenApp(ctx, app, by);
  });
  await each(envs, async (n) => {
    const env = await envWithClient(ctx.db, n);
    if (env && isAway(env.moved)) await reopenSite(ctx, env, by);
  });
  if (failed.length) throw failed[0];
}

export async function reopenAbandoned(ctx: Ctx, now = new Date()): Promise<number> {
  const LEFT = `(moved->>'reopening'='true' OR (moved->>'state'='closing' AND (moved->>'at')::timestamptz < $1::timestamptz - make_interval(hours => $2)))`;
  const rows = (await ctx.db.query(`SELECT id FROM environments WHERE ${LEFT}`, [now.toISOString(), ABANDONED_HOURS])).rows;
  for (const { id, moved } of (await ctx.db.query(`SELECT id, moved FROM environments WHERE moved->>'state'='restoring'`)).rows as { id: number; moved: Moved }[]) {
    const dns = await restoreAll(ctx, moved), over = now.getTime() - new Date(moved.at!).getTime() > RESTORE_DAYS * 86_400_000;
    if (!dns.length || over || dns.length < moved.dns!.length) await swap(ctx.db, id, moved, dns.length && !over ? { ...moved, dns } : null);
  }
  let n = await reopenAbandonedApps(ctx, now, (id) => reopenTogether(ctx, 'instance_id', id, null));
  for (const r of rows) {
    // Read again: the new server may have come back since.
    const env = (await ctx.db.query(`SELECT e.*, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$3 AND ${LEFT}`, [now.toISOString(), ABANDONED_HOURS, r.id])).rows[0];
    if (env) await reopenTogether(ctx, 'environment_id', env.id, null).then(() => { n++; }, (e) => console.error('site not opened again', r.id, e));
  }
  return n;
}

/** DNS zones linked to this server: the records of the site that led here now lead to the new one. */
export async function pointDns(ctx: Ctx, of: { client_id: number | null; targets: string[] }, names: string[], to: string, keep: (d: MovedDns) => Promise<boolean>) {
  const mine = new Set(of.targets);
  const type = to.includes(':') ? 'AAAA' : 'A';
  const zones = (await ctx.db.query(`SELECT z.*, a.credentials_enc FROM dns_zones z JOIN dns_accounts a ON a.id=z.account_id WHERE z.provider='cloudflare' AND (z.client_id=$1 OR z.client_id IS NULL) ORDER BY length(z.name) DESC`, [of.client_id])).rows;
  const listed = new Map<number, Awaited<ReturnType<DnsProvider['listRecords']>>>();
  for (const name of names) {
    const row = zones.find((z: any) => name === z.name || name.endsWith(`.${z.name}`));
    if (!row) continue;
    try {
      const { provider, zone } = zoneOf(ctx, row);
      if (!listed.has(row.id)) listed.set(row.id, await provider.listRecords(zone));
      const cur = listed.get(row.id)!.filter((r) => r.name === name && ['A', 'AAAA', 'CNAME'].includes(r.type));
      // Only a record that leads to this server and nowhere else is ours to change.
      if (cur.length !== 1 || cur[0].type === 'CNAME' || !mine.has(cur[0].content)) continue;
      const r = cur[0], entry: MovedDns = { zone: row.id, name, id: r.id, before: [{ type: r.type, content: r.content, proxied: r.proxied ?? null, ttl: r.ttl ?? null }] };
      // Written down first: a record changed is always one that can be put back.
      if (!await keep(entry)) return;
      await provider.updateRecord(zone, r.id, { type, name, content: to, ttl: r.ttl, priority: null, proxied: r.proxied });
    } catch (e) { console.error('DNS record not changed', name, (e as Error).message); }
  }
}
const zoneOf = (ctx: Ctx, row: any) => ({ provider: ctx.dns.cloudflare(decryptSecret(ctx.cfg.appKey, row.credentials_enc)) as DnsProvider, zone: { ref: row.provider_ref, name: row.name, status: 'active', nameServers: [] } as DnsZone });

async function restoreDns(ctx: Ctx, d: MovedDns, to: string | null) {
  const row = (await ctx.db.query(`SELECT z.*, a.credentials_enc FROM dns_zones z JOIN dns_accounts a ON a.id=z.account_id WHERE z.id=$1`, [d.zone])).rows[0];
  if (!row) return;
  const { provider, zone } = zoneOf(ctx, row), r = d.before[0];
  // Changed by someone since: theirs to decide.
  if (!(await provider.listRecords(zone)).some((x) => x.id === d.id && x.name === d.name && x.content === to)) return;
  await provider.updateRecord(zone, d.id, { type: r.type as 'A', name: d.name, content: r.content, ttl: r.ttl ?? 300, priority: null, proxied: r.proxied });
}

// ---------------------------------------------------------------- new server

/** The domains a copy will answer on, checked like those a person types. */
export function wantedDomains(held: any): string[] {
  const list = [...new Set(((held.domains ?? []) as string[]).map(normalizeDomain))];
  const bad = list.filter((d) => !DOMAIN.test(d));
  if (bad.length) throw new HttpError(422, t('Invalid domain: {value}', { value: bad.join(', ') }));
  return list;
}

const itemOf = async (q: Queryable, moveId: number, itemId: number) => {
  const i = await itemRow(q, itemId);
  if (!i || i.move_id !== moveId) throw new HttpError(404, t('Transfer not found'));
  return i;
};

/**
 * Puts copied sites and applications in service here. A site and the applications it uses only reach each other on one
 * server: all those tied together have to be asked for together, and form a group that succeeds or goes back as one.
 */
export async function startSwitch(ctx: Ctx, a: Actor, moveId: number, itemIds: number[], appIds: number[] = []) {
  const { db } = ctx;
  const items = await Promise.all([...new Set(itemIds)].map((id) => itemOf(db, moveId, id)));
  const apps = await Promise.all([...new Set(appIds)].map((id) => appItem(db, moveId, id)));
  const move = (await db.query(`SELECT * FROM moves WHERE id=$1`, [moveId])).rows[0];
  if (!move || !items.length && !apps.length) throw new HttpError(422, t('Invalid data'));
  linkOf(ctx, move);
  const groups: { items: any[]; apps: any[] }[] = [];
  for (const x of [...items.map((i) => ({ i, a: null as any })), ...apps.map((a) => ({ i: null as any, a }))]) {
    if (groups.some((g) => g.items.includes(x.i) || g.apps.includes(x.a))) continue;
    const all = wholeGroup(move.inventory, x.i ? [x.i.remote_env] : [], x.a ? [x.a.remote_id] : []);
    const g = { items: items.filter((i) => all.sites.includes(i.remote_env)), apps: apps.filter((i) => all.apps.includes(i.remote_id)) };
    if (g.items.length !== all.sites.length || g.apps.length !== all.apps.length) {
      throw new HttpError(409, t('{name} has to be put in service together with the sites and applications tied to it: copy them all, then start again', { name: (x.i ?? x.a).label }));
    }
    groups.push(g);
  }
  for (const i of items) {
    if (i.status !== 'copied' || !i.environment_id) throw new HttpError(409, t('{name}: copy this site first', { name: i.label }));
    // Orders may have come in since: the last copy would erase them.
    if (await inService(db, await envWithClient(db, i.environment_id))
      || (await db.query(`SELECT 1 FROM move_items WHERE environment_id=$1 AND id <> $2 AND status IN ('switching','switched')`, [i.environment_id, i.id])).rows.length) throw new HttpError(409, `${i.label} : ${alreadyLive()}`);
    await assertDomainsFree(db, ctx.cfg.publicUrl, wantedDomains(i.held), { environmentId: i.environment_id });
    if (!await publicAddress(ctx, i.environment_id)) throw new HttpError(409, t('This server does not know its own public address: set it first (Servers page)'));
  }
  await assertAppsReady(ctx, apps);
  for (const g of groups) await startGroup(ctx, a, moveId, g, false);
  return { queued: items.length + apps.length };
}

/** All of a group starts, or nothing of it does. */
async function startGroup(ctx: Ctx, a: Actor, moveId: number, g: { items: any[]; apps: any[] }, back: boolean) {
  const from = back ? 'switched' : 'copied', state = back ? { back: true, asked: true } : {};
  await ctx.db.tx(async (q) => {
    const group = g.apps.length ? (await q.query(`INSERT INTO move_groups (move_id, back, asked) VALUES ($1,$2,$2) RETURNING id`, [moveId, back])).rows[0].id as number : null;
    for (const i of g.items) {
      if (!(await q.query(`UPDATE move_items SET status='switching', error=NULL, tries=0, state=$2, group_id=$3 WHERE id=$1 AND status=$4 RETURNING id`, [i.id, JSON.stringify(state), group, from])).rows.length) throw new HttpError(409, t('Another task is under way on this site'));
      await queueSwitch(q, i, a.id);
      await audit(q, { actorId: a.id, ip: a.ip, environmentId: i.environment_id, action: back ? 'move.back_started' : 'move.switch_started', details: { move: moveId, site: i.label } });
    }
    if (group) await backApps(q, group, g.apps.map((x) => x.id), state, from);
    for (const x of g.apps) await audit(q, { actorId: a.id, ip: a.ip, action: back ? 'move.back_started' : 'move.switch_started', details: { move: moveId, application: x.label } });
  });
  kickApps(ctx);
  setTimeout((await import('./operations.js')).nudgeWorker, 50);
}

/** Gives a site already in service here back to the old server, with those of its group. */
export async function startBack(ctx: Ctx, a: Actor, moveId: number, itemId: number) {
  const i = await itemOf(ctx.db, moveId, itemId);
  if (!i.environment_id || i.status !== 'switched') throw new HttpError(409, t('This site is not in service here'));
  return giveGroupBack(ctx, a, moveId, i.group_id, { items: [i], apps: [] });
}
export async function startAppBack(ctx: Ctx, a: Actor, moveId: number, id: number) {
  const i = await appItem(ctx.db, moveId, id);
  if (!i.instance_id || i.status !== 'switched') throw new HttpError(409, t('This application is not in service here'));
  return giveGroupBack(ctx, a, moveId, i.group_id, { items: [], apps: [i] });
}
async function giveGroupBack(ctx: Ctx, a: Actor, moveId: number, group: number | null, alone: { items: any[]; apps: any[] }) {
  linkOf(ctx, (await ctx.db.query(`SELECT * FROM moves WHERE id=$1`, [moveId])).rows[0]);
  const g = group ? { items: (await ctx.db.query(`SELECT * FROM move_items WHERE group_id=$1 AND status IN ('switching','switched') AND environment_id IS NOT NULL`, [group])).rows, apps: (await appsOf(ctx.db, group)).filter((x) => ['switching', 'switched'].includes(x.status) && x.instance_id) } : alone;
  await startGroup(ctx, a, moveId, g, true);
  return { ok: true };
}

const queueSwitch = (q: Queryable, item: { id: number; environment_id: number }, by: number | null, waitMin = 0) => queueItem(q, item, by, waitMin, 'move-switch');

/**
 * closed: what the old server answered. opened: in service here, only the visitors are still to be handed over.
 * back: giving the site back, asked by a person or because the switch failed (reason); held: the copy is a copy again;
 * told: the old server opened the site.
 */
interface State { closed?: z.infer<typeof closed>; opened?: boolean; back?: boolean; asked?: boolean; reason?: string; held?: boolean; told?: boolean }

/** Not switched, and nothing left to put back. */
class NotSwitched extends Error {}

/** Operation move-switch: one turn. */
export async function runMoveSwitch(ctx: Ctx, env: any, op: any) {
  const { db } = ctx;
  const item = await itemRow(db, op.payload.itemId);
  if (!item || item.status !== 'switching' || item.environment_id !== env.id) return;
  const state = item.state as State;
  const put = (s: Partial<State>) => db.query(`UPDATE move_items SET state = state || $2::jsonb WHERE id=$1`, [item.id, JSON.stringify(Object.assign(state, s))]);
  const later = async (m: string, wait: number) => {
    await db.query(`UPDATE move_items SET tries=tries+1, error=$2 WHERE id=$1`, [item.id, inWords(m).slice(0, 1000)]);
    await queueSwitch(db, item, op.requested_by, wait);
  };
  try {
    const group = await groupRow(db, item.group_id);
    if (group?.back && !state.back) await put({ back: true, asked: group.asked, reason: group.reason ?? undefined });
    if (state.back) return await giveBack(ctx, env, item, state, put, op);
    if (!state.closed && await inService(db, env)) {
      await db.query(`UPDATE move_items SET status='copied', state='{}', error=$2 WHERE id=$1`, [item.id, alreadyLive()]);
      await markBack(ctx, item.group_id, `${item.label} : ${alreadyLive()}`);
      throw new NotSwitched(alreadyLive());
    }
    const more = await switchTurn(ctx, env, item, state, put, op);
    await db.query(`UPDATE move_items SET tries=0 WHERE id=$1`, [item.id]);
    if (more) await queueSwitch(db, item, op.requested_by);
  } catch (e) {
    if (e instanceof NotSwitched) throw e; // everything is settled: only shown as failed
    if (e instanceof Waiting) {
      // One line in the list of tasks, however long it waits.
      await db.query(`DELETE FROM operations WHERE kind='move-switch' AND status='succeeded' AND payload->>'waited'='true' AND (payload->>'itemId')::int=$1`, [item.id]);
      await db.query(`UPDATE operations SET payload = payload || '{"waited":true}' WHERE id=$1`, [op.id]);
      return void await queueSwitch(db, item, op.requested_by, WAIT_MIN);
    }
    const m = String((e as Error).message);
    // Said by the old server, not a passing trouble: asking again would change nothing.
    const refused = e instanceof HttpError;
    if (state.back) {
      // As long as the site could run in two places, it is done again without end. An old server gone for good does not lock the copy for ever.
      const endless = state.told || !state.asked && !state.held;
      if (!refused && (endless || item.tries + 1 < backTries(state))) return void await later(m, Math.min(item.tries + 1, 10));
      // Asked for: still in service here. After a failure: a copy again, and the old server's administrator opens the site there.
      await db.query(`UPDATE move_items SET status=$2, error=$3, tries=0, state='{}' WHERE id=$1`, [item.id, state.asked ? 'switched' : 'copied',
        [state.reason, state.asked && refused ? inWords(m).slice(0, 1000) : t('The old server could not be told to open the site again: do it there (Settings, Change of server)')].filter(Boolean).join(' ')]);
      throw e;
    }
    const away = e instanceof Unreachable || e instanceof AgentUnreachable || /old server (unreachable|busy)|unexpected EOF/.test(m);
    if (away && item.tries + 1 < SWITCH_TRIES) return void await later(m, 1);
    await db.query(`UPDATE move_items SET tries=0 WHERE id=$1`, [item.id]);
    await put({ back: true, reason: inWords(m).slice(0, 1000) });
    await markBack(ctx, item.group_id, `${item.label} : ${inWords(m)}`);
    await queueSwitch(db, item, op.requested_by);
    throw e;
  } finally { ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id }); }
}

/** True when another turn is needed. */
async function switchTurn(ctx: Ctx, env: any, item: any, state: State, put: (s: Partial<State>) => Promise<unknown>, op: any): Promise<boolean> {
  const { db } = ctx;
  const link = linkOf(ctx, item), remote = { env: item.remote_env };
  const to = await publicAddress(ctx, env.id);
  if (!to) throw new Error(t('This server does not know its own public address: set it first (Servers page)'));

  await reportPhase(db, op.id, 'close');
  // Asked again on each turn: the old server then knows that the switch goes on, and this one that the site stayed closed.
  const c = closed.parse(await ask(link, 'close', { ...remote, closing: state.closed?.id }));
  if (!state.closed) { await put({ closed: c }); await wakeGroup(ctx, item.group_id); }
  if (!state.opened) {
    if (!await copyTurn(ctx, env, await itemRow(db, item.id), op, true)) return true;
    // Read again with the settings the site had when it closed.
    item = await itemRow(db, item.id);
    env = { ...env, ...await envWithClient(db, env.id) };
    const names = wantedDomains(item.held);
    await assertDomainsFree(db, ctx.cfg.publicUrl, names, { environmentId: env.id });
    await reportPhase(db, op.id, 'open');
    const { certs } = certsShape.parse(await ask(link, 'certs', { ...remote, closing: c.id }));
    await takeCerts(ctx, env, certs, names);
    await openHere(ctx, env, item, names, c);
    state.opened = true;
    await wakeGroup(ctx, item.group_id);
  }
  env = await envWithClient(db, env.id);
  await publish(ctx, env, !!item.held.stopped || await suspended(db, env.client_id));

  const domains = wantedDomains(item.held);
  await reportPhase(db, op.id, 'relay');
  // The proxy here reads its routes again within two seconds: handed over before that, visitors would find nothing.
  if (ctx.pollMs) await new Promise((ok) => setTimeout(ok, 4000));
  const shown = await leaves(db, env.id, domains), known = shown.map((c) => new X509Certificate(c));
  const bare = shown.length ? domains.filter((d) => !d.endsWith('.localhost') && !known.some((x) => x.checkHost(d))) : [];
  // Without a domain too: this is what tells the old server that the site has left for good, not only for the time of a copy.
  const r = relayed.parse(await ask(link, 'relay', { ...remote, closing: c.id, token: env.moved.token, to, certs: shown }));
  await db.tx(async (q) => {
    await assertGoingOn(q, item.group_id);
    await q.query(`UPDATE move_items SET status='switched', switched_at=now(), state='{}', error=NULL, report = report || $2::jsonb WHERE id=$1`, [item.id, JSON.stringify({ relay: r.relay, dns: r.dns, bare })]);
  });
  await audit(db, { actorId: op.requested_by, clientId: env.client_id, environmentId: env.id, action: 'move.switched', details: { move: item.move_id, server: item.server, domains } });
  return false;
}

/** The certificates visitors are shown here for these domains, without their chain. */
async function leaves(q: Queryable, envId: number, domains: string[]): Promise<string[]> {
  const rows = (await q.query(`SELECT domains, cert_pem FROM environment_certs WHERE environment_id=$1 AND not_after > now() ORDER BY id`, [envId])).rows;
  return rows.filter((c: any) => (c.domains as string[]).some((d) => domains.includes(d))).map((c: any) => new X509Certificate(c.cert_pem).toString());
}

/** Hands the site's own certificates to its proxy (without: domains the old server's no longer answer for). */
async function giveCerts(ctx: Ctx, env: any, without: string[] = []) {
  const rows = (await ctx.db.query(`SELECT kind, cert_pem, key_enc, domains FROM environment_certs WHERE environment_id=$1 AND not_after > now() ORDER BY id`, [env.id])).rows;
  await ctx.agent.engineCert(env.slug, rows.map((c: any) => ({ cert: c.cert_pem, key: decryptSecret(ctx.cfg.appKey, c.key_enc), domains: c.kind === 'moved' ? c.domains.filter((d: string) => !without.includes(d)) : c.domains })).filter((c) => c.domains.length));
}

/** Installs the certificates of the old server, for the domains that have none here. False: this proxy asks for its own. */
async function takeCerts(ctx: Ctx, env: any, certs: z.infer<typeof certsShape>['certs'], domains: string[]): Promise<boolean> {
  const pasted = (await ctx.db.query(`SELECT domains FROM environment_certs WHERE environment_id=$1 AND kind='manual' AND not_after > now()`, [env.id])).rows.flatMap((c: any) => c.domains as string[]);
  const kept: { cert: string; key: string; domains: string[]; pasted?: boolean }[] = [], done = new Set<string>(pasted);
  for (const c of certs) {
    try {
      const x = new X509Certificate(c.cert);
      const names = c.domains.map(normalizeDomain).filter((d) => domains.includes(d) && !done.has(d) && x.checkHost(d));
      if (!names.length || new Date(x.validTo) <= new Date()) continue;
      names.forEach((d) => done.add(d));
      kept.push({ cert: c.cert, key: c.key, domains: names, pasted: c.pasted });
    } catch { /* not a certificate: Let's Encrypt gives a new one once the DNS is changed */ }
  }
  if (!kept.length && !pasted.length) return true;
  // First, so that a certificate the proxy refuses changes nothing here.
  try { await (kept.length ? ctx.agent.engineCert(env.slug, kept.map(({ pasted: _, ...c }) => c)) : giveCerts(ctx, env)); } catch (e) {
    if (/need Navirack's proxy/.test((e as Error).message)) return false;
    throw e;
  }
  await ctx.db.tx(async (q) => {
    await dropDomains(q, env.id, `kind <> 'manual'`, kept.flatMap((c) => c.domains));
    for (const c of kept) {
      const info = certInfo(c.cert), origin = /cloudflare origin/i.test(new X509Certificate(c.cert).issuer);
      await q.query(`INSERT INTO environment_certs (environment_id, kind, domains, cert_pem, key_enc, fingerprint, not_after) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [env.id, origin ? 'cloudflare_origin' : c.pasted ? 'manual' : 'moved', JSON.stringify(c.domains), c.cert, encryptSecret(ctx.cfg.appKey, c.key), info.fingerprint, info.notAfter]);
    }
  });
  if (kept.length) await giveCerts(ctx, env);
  return true;
}

/** Certificates of this kind no longer answer for these domains; one left with none goes. */
async function dropDomains(q: Queryable, envId: number, kind: string, gone: string[]) {
  await q.query(`UPDATE environment_certs SET domains = domains - $2::text[] WHERE environment_id=$1 AND ${kind}`, [envId, gone]);
  await q.query(`DELETE FROM environment_certs WHERE environment_id=$1 AND ${kind} AND domains='[]'::jsonb`, [envId]);
}

/** What was held until now starts here. */
async function openHere(ctx: Ctx, env: any, item: any, domains: string[], c: z.infer<typeof closed>) {
  const { db } = ctx, h = item.held;
  if (env.orchestrator_ref) {
    // Started again on the final files: nothing of the previous copy stays in memory.
    await ctx.orch.restart(env.orchestrator_ref);
    for (let i = 0; ; i++) {
      const s = await ctx.orch.status(env.orchestrator_ref);
      if (s === 'running') break;
      if (i >= 30) throw new Error(t('The site did not start again on this server'));
      await new Promise((ok) => setTimeout(ok, 2000));
    }
  }
  const now = new Date(), moved: Moved = { state: 'here', closing: c.id, token: randomBytes(24).toString('base64url'), from: c.address && !isPrivateAddress(c.address) ? [c.address] : [], allow: webRulesSchema.parse(env.web_rules ?? {}).ip_allow };
  await db.tx(async (q) => {
    await q.query(`UPDATE environments SET domains=$2, moved=$3, wp_auto_update=$4, backup_off=$5, sleep_after_min=$6 WHERE id=$1`,
      [env.id, JSON.stringify(domains.length ? domains : env.domains), JSON.stringify(moved),
        ['none', 'minor', 'all'].includes(h.wp_auto_update) ? h.wp_auto_update : 'none', !!h.backup_off, h.sleep_after_min ?? null]);
    for (const j of (await q.query(`SELECT id, schedule FROM cron_jobs WHERE environment_id=$1 AND id = ANY($2::int[])`, [env.id, h.cron ?? []])).rows) {
      await q.query(`UPDATE cron_jobs SET enabled=TRUE, next_run_at=$2 WHERE id=$1`, [j.id, nextRun(j.schedule, now).toISOString()]);
    }
    await q.query(`UPDATE notification_channels SET active=TRUE WHERE environment_id=$1 AND id = ANY($2::int[])`, [env.id, h.channels ?? []]);
    await q.query(`UPDATE mail_accounts SET mode=$2 WHERE environment_id=$1`, [env.id, h.mail_mode ?? 'deliver']);
    await q.query(`UPDATE move_items SET state = state || '{"opened":true}' WHERE id=$1`, [item.id]);
  });
}

/** Its routes and its state, as they are to be: done again as often as the switch is taken up. */
async function publish(ctx: Ctx, env: any, stopped: boolean) {
  if (!await applyRoutes(ctx, env)) {
    const { createDeployment, runDeployment } = await import('./operations.js');
    const full = (await ctx.db.query(`SELECT e.*, s.client_id, s.runtime_pack, s.slug AS site_slug, s.name AS site_name, c.slug AS client_slug, c.orchestrator_ref AS project_ref, p.php_memory_max, p.memory_mb, p.cpu_limit, p.disk_mb, p.backup_retention_days,
                                             sv.orchestrator_ref AS server_ref, sv.destination_ref AS server_destination_ref, sv.build_timeout_min
                                        FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id LEFT JOIN servers sv ON sv.id=e.server_id WHERE e.id=$1`, [env.id])).rows[0];
    const dep = await createDeployment(ctx, env.id, { trigger: 'config', authorId: null, commitMessage: t('Domains changed'), inline: true });
    await runDeployment(ctx, full, dep.id);
    if ((await ctx.db.query(`SELECT status FROM deployments WHERE id=$1`, [dep.id])).rows[0].status !== 'succeeded') throw new Error(t('The site did not start again on this server'));
  }
  if (stopped && env.orchestrator_ref) {
    await ctx.orch.stop(env.orchestrator_ref);
    await ctx.db.query(`UPDATE environments SET status='stopped' WHERE id=$1`, [env.id]);
  }
}

/** A copy on its trial address again, everything held. */
async function holdCopy(ctx: Ctx, env: any, item: any) {
  const { db } = ctx, trial = item.held.trial;
  await db.tx(async (q) => {
    if (env.moved?.state === 'here') {
      // What runs now is what the next switch starts again, with what was added here meanwhile.
      const on = async (table: string, col: string) => (await q.query(`SELECT id FROM ${table} WHERE environment_id=$1 AND ${col}`, [env.id])).rows.map((x: any) => x.id);
      await q.query(`UPDATE move_items SET held = held || $2::jsonb WHERE id=$1`, [item.id, JSON.stringify({ cron: await on('cron_jobs', 'enabled'), channels: await on('notification_channels', 'active') })]);
    }
    await q.query(`UPDATE environments SET domains=$2, moved=NULL, wp_auto_update='none', backup_off=TRUE, sleep_after_min=NULL WHERE id=$1`, [env.id, JSON.stringify([trial])]);
    await q.query(`UPDATE cron_jobs SET enabled=FALSE WHERE environment_id=$1`, [env.id]);
    await q.query(`UPDATE notification_channels SET active=FALSE WHERE environment_id=$1`, [env.id]);
    await q.query(`UPDATE mail_accounts SET mode='capture' WHERE environment_id=$1 AND mode='deliver'`, [env.id]);
    await q.query(`DELETE FROM environment_certs WHERE environment_id=$1 AND kind <> 'manual'`, [env.id]);
  });
  await applyRoutes(ctx, await envWithClient(db, env.id));
  await ctx.agent.engineCert(env.slug, []).catch(() => undefined);
  await ctx.agent.moveSettle(env.slug, { before: {}, after: {}, home: `https://${trial}` }).catch(() => undefined);
}

/**
 * Back to the old server. Asked for by a person: it opens first, the site is never without a server. After a failure: the
 * copy is held first, so that the site never runs in two places, even when the old server cannot be told for hours.
 */
async function giveBack(ctx: Ctx, env: any, item: any, state: State, put: (s: Partial<State>) => Promise<unknown>, op: any) {
  const { db } = ctx;
  await reportPhase(db, op.id, 'back');
  const tell = async () => { if (!state.told) { appsToldBack(await appsOf(db, item.group_id), !!state.asked); await ask(linkOf(ctx, item), 'reopen', { env: item.remote_env }); await put({ told: true }); } };
  if (state.asked) await tell();
  if (!state.held) { await holdCopy(ctx, env, item); await put({ held: true }); }
  await tell();
  await db.query(`UPDATE move_items SET status='copied', switched_at=NULL, state='{}', tries=0, error=$2 WHERE id=$1`, [item.id, state.reason ? t('The switch stopped and the old server serves the site again: {reason}', { reason: state.reason }) : null]);
  await audit(db, { actorId: op.requested_by, clientId: env.client_id, environmentId: env.id, action: 'move.given_back', details: { move: item.move_id, server: item.server, reason: state.reason ?? null } });
}

/** Where the DNS of a site in service here leads. A record that sends part of the visitors elsewhere is not right. */
export const dnsOf = async (ctx: Ctx, envId: number, domains: string[], resolver?: Resolver) => dnsTowards(await targetsOf(ctx, envId), domains, resolver);
export async function dnsTowards(targets: string[], domains: string[], resolver: Resolver = publicResolver()) {
  return Promise.all(domains.filter((d) => !d.endsWith('.localhost')).map(async (domain) => {
    const c = await checkDomain(domain, targets, resolver);
    const v6 = c.status === 'ok' || c.status === 'unresolved' ? await resolver.resolve6?.(domain).catch(() => []) ?? [] : [];
    const stray = [...(c.stray ?? []), ...v6.filter((ip) => !targets.includes(ip))];
    return { ...c, target: targets[0] ?? null, ...(stray.length ? { status: 'mismatch' as const, found: stray, onlyV6: c.status === 'ok' && !c.stray?.length } : v6.length ? { status: 'ok' as const, found: v6 } : {}) };
  }));
}

/**
 * Once the DNS of a domain has led here for a day, the certificate brought from the old server leaves the place to Let's
 * Encrypt; once all do, the old server's address is a visitor like any other again. Until then the old server alone can
 * renew them: the new ones are fetched there and named to its proxy, which accepts no other.
 */
export async function settleSwitched(ctx: Ctx, now = new Date(), resolver?: Resolver): Promise<number> {
  const rows = (await ctx.db.query(`SELECT e.*, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.moved->>'state'='here'`)).rows;
  let n = 0;
  for (const env of rows) {
    try {
      const checks = await dnsOf(ctx, env.id, env.domains, resolver), moved = env.moved as Moved;
      const right = Object.fromEntries(checks.filter((c) => c.status === 'ok').map((c) => [c.domain, moved.right?.[c.domain] ?? now.toISOString()]));
      const settled = (d: string) => !!right[d] && now.getTime() - new Date(right[d]).getTime() >= DNS_SETTLED_HOURS * 3600_000;
      const until = await movedUntil(ctx.db, env.id), days = (d: string) => (until.get(d)! - now.getTime()) / 86_400_000;
      if ([...until.keys()].some((d) => !settled(d) && days(d) <= RENEW_DAYS)) {
        const renewed = await renewFromOld(ctx, env, until).catch((e) => { console.error('certificate not renewed from the old server', env.slug, (e as Error).message); return false; });
        if (renewed) continue; // looked at again next time
      }
      // Behind Cloudflare, or with an IPv6 address unknown here, nobody can tell where the domain leads: Let's Encrypt is tried before the certificate ends.
      const maybe = new Set(checks.filter((c) => c.status === 'ok' || c.status === 'cloudflare' || ('onlyV6' in c && c.onlyV6)).map((c) => c.domain));
      const gone = [...until.keys()].filter((d) => settled(d) || days(d) <= 0 || (days(d) < 10 && maybe.has(d)));
      const over = checks.every((c) => settled(c.domain));
      // The proxy first: were it to refuse, all this is done again next time.
      if (gone.length) await giveCerts(ctx, env, gone);
      if (!await swap(ctx.db, env.id, moved, over ? null : { ...moved, right })) continue;
      if (gone.length) await ctx.db.tx((q) => dropDomains(q, env.id, `kind='moved'`, gone));
      if (!over && !gone.length) continue;
      await applyRoutes(ctx, env);
      n++;
    } catch (e) { console.error('switched site not settled', env.slug, e); }
  }
  return n;
}

/** Until when the certificates brought from the old server are valid, by domain. */
async function movedUntil(q: Queryable, envId: number): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const c of (await q.query(`SELECT domains, not_after FROM environment_certs WHERE environment_id=$1 AND kind='moved'`, [envId])).rows) {
    for (const d of c.domains as string[]) out.set(d, Math.max(out.get(d) ?? 0, new Date(c.not_after).getTime()));
  }
  return out;
}

/** True when the old server had newer certificates, now used on both sides. */
async function renewFromOld(ctx: Ctx, env: any, until: Map<string, number>): Promise<boolean> {
  const row = (await ctx.db.query(`SELECT id FROM move_items WHERE environment_id=$1 AND status='switched' ORDER BY id DESC LIMIT 1`, [env.id])).rows[0];
  const item = row && await itemRow(ctx.db, row.id), to = await publicAddress(ctx, env.id);
  if (!item || !to) return false;
  const link = linkOf(ctx, item), remote = { env: item.remote_env, closing: env.moved.closing };
  const { certs } = certsShape.parse(await ask(link, 'certs', remote));
  const newer = certs.map((c) => ({ ...c, domains: c.domains.map(normalizeDomain).filter((d) => until.has(d) && new Date(new X509Certificate(c.cert).validTo).getTime() > until.get(d)!) })).filter((c) => c.domains.length);
  if (!newer.length) return false;
  await takeCerts(ctx, env, newer, env.domains);
  await ask(link, 'relay', { ...remote, token: env.moved.token, to, certs: await leaves(ctx.db, env.id, env.domains) });
  return true;
}
