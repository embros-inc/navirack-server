/**
 * Moving catalogue applications (service_instances) between two Navirack servers (docs/adr/0027), beside the sites
 * (server-move.ts, server-switch.ts).
 *
 * Copy: the old application keeps running. Here, its record is created locked (moved.state='copy'), its volumes are filled
 * and its images downloaded, but nothing starts: an application acts on the outside world (automations, e-mails), and the
 * files of a database that runs are only good for a first copy.
 * Switch: an application and the sites connected to it only reach each other on one server, so they go together, as a
 * group (move_groups): every site is closed there, then the application stops and its volumes are copied one last time, it
 * starts here, then the sites do. One failure gives the whole group back.
 */
import { randomBytes, X509Certificate } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { AgentUnreachable } from '../agent.js';
import { audit, decryptSecret, encryptSecret, HttpError } from '../lib/core.js';
import { assertDomainsFree, domainsInUse, domainsOfOthers } from '../lib/domain-claims.js';
import { isPrivateAddress } from '../lib/egress.js';
import { t } from '../lib/i18n.js';
import { isAway, type Moved } from '../lib/moved.js';
import { memoryOf, resolveVariables, type ServiceTemplate } from '../lib/service-catalog.js';
import { addressOf } from '../routes/certs.js';
import { normalizeDomain, type Resolver } from '../routes/domains.js';
import { aliasReserved, applyService, serviceSpec, slugify } from '../routes/service-instances.js';
import { CLAIM_LOCK } from './claim-lock.js';
import { appShape, certsShape, closed, relayed } from './server-move-checks.js';
import type { Middlewares } from '../lib/webrules.js';
import { alreadyLive, ask, inWords, linkOf, queueItem, suspended, Unreachable } from './server-move.js';
import { describeCustomer, linksOf, putCustomer, putPeople } from './server-move-customers.js';
import { ABANDONED_HOURS, backTries, DNS_SETTLED_HOURS, dnsTowards, ownAddresses, pointDns, publicOf, RENEW_DAYS, reopened, RESTORE_DAYS, restoreAll, swap, SWITCH_TRIES } from './server-switch.js';

/** One turn of a volume: a copy stopped by a person is noticed after it at the latest. */
const SLICE_S = 120;
const MAX_TRIES = 20;
/** Between two looks at the other members of the group. */
const LOOK_MS = 4000;
/** For an application to say that it is ready, once started. */
const READY_MS = 5 * 60_000;
/** For the old server to start an application again before it answers. */
const START_MS = 90_000;
const COPYING = `('queued','copying','waiting')`, ACTIVE = `('queued','copying','waiting','switching')`;

/** Not an error: another member of the group has to do its part first. */
export class Waiting extends Error {}

const save = (q: Queryable, id: number, was: Moved, moved: Moved | null) => swap(q, id, was, moved, 'service_instances');
const row = async (q: Queryable, id: number) => (await q.query(`SELECT * FROM service_instances WHERE id=$1 AND status <> 'removed'`, [id])).rows[0];
async function targetsOf(ctx: Ctx, serverId: number): Promise<string[]> {
  const s = (await ctx.db.query(`SELECT public_ip, is_local, agent_ip FROM servers WHERE id=$1`, [serverId])).rows[0];
  const a = s && addressOf(s, ctx.dns.target ?? null);
  return a ? [a] : [];
}

// ---------------------------------------------------------------- old server

/** The applications of the inventory. Those of private customers are left out, those they share with a private customer are marked. */
export async function appInventoryOf(ctx: Ctx) {
  const rows = (await ctx.db.query(
    `SELECT i.id, i.name, i.source, i.template_id, i.client_id, i.scope, i.domain, i.status, i.disk_mb, i.template,
            (SELECT COALESCE(jsonb_agg(sc.environment_id ORDER BY sc.environment_id), '[]') FROM service_connections sc WHERE sc.instance_id=i.id) AS sites,
            EXISTS (SELECT 1 FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites s ON s.id=e.site_id JOIN clients x ON x.id=s.client_id WHERE sc.instance_id=i.id AND x.private) AS hidden_site
       FROM service_instances i LEFT JOIN clients c ON c.id=i.client_id WHERE i.status <> 'removed' AND (c.id IS NULL OR (NOT c.private AND c.status <> 'terminated')) ORDER BY i.name, i.id`)).rows;
  return rows.map(({ template, ...r }: any) => ({ ...r, memory_mb: memoryOf(template as ServiceTemplate) }));
}

async function movableApp(ctx: Ctx, id: number, back: boolean) {
  const app = (await ctx.db.query(`SELECT i.*, c.private FROM service_instances i LEFT JOIN clients c ON c.id=i.client_id WHERE i.id=$1 AND i.status <> 'removed'`, [id])).rows[0];
  if (!app || (app.private && !back)) throw new HttpError(404, t('This application is no longer on the old server'));
  // Its volumes hold the data of all its sites. The list the new server read may be older than this connection.
  if (!back && !isAway(app.moved) && (await ctx.db.query(`SELECT 1 FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE sc.instance_id=$1 AND c.private LIMIT 1`, [id])).rows.length) throw new HttpError(409, t('A site of a private customer uses it: only this customer can disconnect it, on the old server'));
  return app;
}

/** The slug behind a request for the files of a volume. */
export async function appVolume(ctx: Ctx, id: number, volume: string) {
  const app = await movableApp(ctx, id, false);
  if (!(await ctx.agent.engineSvcVolumes(app.slug)).includes(volume)) throw new HttpError(404, t('This application is no longer on the old server'));
  return app.slug as string;
}

const connectionsOf = async (q: Queryable, id: number) => (await q.query(
  `SELECT sc.environment_id AS env, sc.alias, sc.env_keys, sc.env_sums, e.moved, s.name FROM service_connections sc JOIN environments e ON e.id=sc.environment_id JOIN sites s ON s.id=e.site_id WHERE sc.instance_id=$1 ORDER BY sc.id`, [id])).rows;

/** Maintenance page or relay for its domain, as its mark says; neither once it is back. */
async function applyAppRoutes(ctx: Ctx, app: { slug: string; domain: string | null }, moved: Moved | null): Promise<boolean> {
  if (!app.domain) return false;
  const m: Middlewares = { labels: {}, chain: [] };
  if (moved && !moved.reopening) {
    if (moved.state === 'closing' || (moved.state === 'relay' && !moved.to)) m.maintenance = { title: '', message: t('This site is moving to a new server. It will be back in a few minutes.'), allow: [], lang: 'fr' };
    else if (moved.state === 'relay') m.relay = { to: moved.to!, certs: moved.certs ?? [], token: moved.token ?? '' };
  }
  return (await ctx.agent.engineSvcRoutes(app.slug, [app.domain], m)).applied;
}

export async function answerApp(ctx: Ctx, code: any, b: { op: string; svc?: number; closing?: string; asked?: boolean; token?: string; to?: string; certs?: string[] }, ip: string): Promise<unknown> {
  const { db } = ctx, app = await movableApp(ctx, b.svc ?? 0, b.op === 'appReopen'), moved = app.moved as Moved | null;
  const log = (action: string, details: Record<string, unknown> = {}) => audit(db, { ip, clientId: app.client_id ?? undefined, action, details: { server: code.peer_name, slug: app.slug, ...details } });
  if (moved?.state === 'copy') throw new HttpError(409, t('This application is itself a copy that is not in service yet'));
  if (isAway(moved) && moved.code !== code.id) throw new HttpError(409, t('This application already went to another server'));
  if (b.op === 'app') {
    await log('move.app_read');
    return {
      customer: app.client_id ? await describeCustomer(ctx, app.client_id, null) : null, volumes: await ctx.agent.engineSvcVolumes(app.slug),
      app: { id: app.id, name: app.name, source: app.source, template_id: app.template_id, template: app.template, values: JSON.parse(decryptSecret(ctx.cfg.appKey, app.values_enc)), domain: app.domain, scope: app.scope,
        environment_id: app.environment_id, shared_clients: app.shared_clients, stopped: (isAway(moved) ? moved.was : app.status) === 'stopped' && !app.suspended },
      connections: (await connectionsOf(db, app.id)).map((c: any) => ({ env: c.env, alias: c.alias, env_keys: c.env_keys, env_sums: c.env_sums })),
    };
  }
  if (b.op === 'appReopen') {
    // Given back by a person: it is at work on the new server, and stays there if it does not start here.
    if (isAway(moved) && b.asked && !moved.reopening) await assertStarts(ctx, app, moved);
    if (isAway(moved)) await reopenApp(ctx, app);
    const now = await row(db, app.id);
    return { ok: true, failed: now?.status === 'failed' && (moved?.was ?? 'running') !== 'failed' ? now.last_error ?? '?' : null };
  }
  if (isAway(moved) ? moved.reopening || (b.closing && b.closing !== moved.id) : b.closing || b.op !== 'appClose') throw reopened();
  if (moved?.state === 'here') throw new HttpError(409, t('This site still receives its visitors through its former server: wait until its DNS leads here for a day'));

  if (b.op === 'appClose') {
    const id = isAway(moved) ? moved.id! : randomBytes(8).toString('hex');
    let now: Moved;
    if (isAway(moved)) {
      now = { ...moved, at: new Date().toISOString() };
      if (!await save(db, app.id, moved, now)) throw new HttpError(503, t('Another task is under way on this application'));
    } else {
      now = { state: 'closing', id, code: code.id, server: code.peer_name, was: app.status, at: new Date().toISOString(), ...(moved?.dns ? { dns: moved.dns } : {}) };
      await db.tx(async (q) => {
        await q.query(`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`);
        // A site left behind would lose its database: all of them are closed first, for the same server.
        const left = (await connectionsOf(q, app.id)).filter((c: any) => !(isAway(c.moved) && c.moved.code === code.id && !c.moved.reopening));
        if (left.length) throw new HttpError(409, t('{site} uses this application and is not part of this switch: read the list again on the new server', { site: left[0].name }));
        const r = await q.query(`UPDATE service_instances SET moved=$2 WHERE id=$1 AND status <> 'deploying' AND moved IS NOT DISTINCT FROM $3::jsonb RETURNING id`, [app.id, JSON.stringify(now), moved && JSON.stringify(moved)]);
        if (!r.rows.length) throw new HttpError(503, t('Another task is under way on this application'));
      });
      await log('move.app_closed');
    }
    const page = now.state === 'closing' ? await applyAppRoutes(ctx, app, now) : true;
    if (app.status !== 'stopped') {
      await ctx.agent.engineSvcAction(app.slug, 'stop');
      await db.query(`UPDATE service_instances SET status='stopped', updated_at=now() WHERE id=$1`, [app.id]);
    }
    return { id, page, address: publicOf(await targetsOf(ctx, app.server_id)) };
  }
  if (b.op === 'appCerts') {
    await log('move.certificates_read');
    const certs = app.domain && !app.domain.endsWith('.localhost') ? await ctx.agent.moveCerts(app.slug, [app.domain], await domainsOfOthers(db, ctx.cfg.publicUrl, 0)) : [];
    return { certs };
  }
  // appRelay
  const away = moved as Moved, targets = await targetsOf(ctx, app.server_id);
  if (!b.to || !b.token || isPrivateAddress(b.to)) throw new HttpError(422, t('Invalid data'));
  if ((await ownAddresses(ctx, targets)).has(b.to)) throw new HttpError(422, t('The two servers have the same public address: visitors cannot be handed over'));
  let next: Moved = { ...away, state: 'relay', to: b.to, token: b.token, certs: b.certs ?? [], at: new Date().toISOString() };
  if (!await save(db, app.id, away, next)) throw new HttpError(503, t('Another task is under way on this application'));
  const relay = await applyAppRoutes(ctx, app, next);
  await pointDns(ctx, { client_id: app.client_id, targets }, app.domain ? [app.domain] : [], b.to, async (dns) => {
    const now: Moved = { ...next, dns: [...(next.dns ?? []), dns] };
    if (!await save(db, app.id, next, now)) return false;
    next = now;
    return true;
  });
  if (away.state !== 'relay') await log('move.app_relayed', { to: b.to, relay });
  return { relay, dns: next.dns?.map((d) => d.name) ?? [] };
}

/** Its containers that are missing, or not running. */
async function lacking(ctx: Ctx, app: any, running: boolean): Promise<string | undefined> {
  const now = new Map((await ctx.agent.engineSvcStatus(app.slug)).map((c) => [c.name, c.state]));
  return (app.template as ServiceTemplate).containers.map((c) => c.name).find((n) => (running ? now.get(n) !== 'running' : !now.has(n)));
}

/** Its containers as they are, or created again when one is gone (server rebuilt from a backup). False: still being installed. */
async function bring(ctx: Ctx, app: any): Promise<boolean> {
  if (!await lacking(ctx, app, false)) { await ctx.agent.engineSvcAction(app.slug, 'start'); return true; }
  const jobId = await applyService(ctx, app, app.template, JSON.parse(decryptSecret(ctx.cfg.appKey, app.values_enc)), true);
  for (const end = Date.now() + START_MS; Date.now() < end;) {
    const job = await ctx.agent.engineSvcJob(app.slug, jobId);
    if (job.status === 'succeeded') return true;
    if (job.status === 'failed' || job.status === 'cancelled') throw new Error(jobError(job.logs));
    await new Promise((ok) => setTimeout(ok, ctx.pollMs ? 2000 : 1));
  }
  return false;
}

const trying = new Set<string>();

/** Tried while the new server still serves everything. When it does not start, it is stopped again and nothing has changed. */
async function assertStarts(ctx: Ctx, app: any, moved: Moved) {
  if (moved.was === 'stopped' || moved.was === 'failed' || app.client_id && await suspended(ctx.db, app.client_id)) return;
  const key = keyOf(ctx, app.id);
  if (trying.has(key)) throw new HttpError(503, t('Another task is under way on this application'));
  trying.add(key);
  try {
    if (!await bring(ctx, app)) throw new Error(t('it is still being installed'));
    if (ctx.pollMs) await new Promise((ok) => setTimeout(ok, 3000));
    const down = await lacking(ctx, app, true);
    if (down) throw new Error(t('{name} does not keep running', { name: down }));
  } catch (e) {
    if (e instanceof AgentUnreachable) throw e;
    // Unless someone of this server opened it again meanwhile.
    if ((await ctx.db.query(`UPDATE service_instances SET status='stopped', updated_at=now() WHERE id=$1 AND moved=$2::jsonb RETURNING id`, [app.id, JSON.stringify(moved)])).rows.length) {
      await ctx.agent.engineSvcAction(app.slug, 'stop').catch((x) => console.error('application not stopped again', app.slug, x));
    }
    throw new HttpError(409, t('{name} does not start any more on this server: {reason}', { name: app.name, reason: inWords(String((e as Error).message)).slice(0, 300) }));
  } finally { trying.delete(key); }
}

/** Starts it as it was. One that cannot start is said to have failed: its sites open all the same, and its page is there to repair it. */
async function startAgain(ctx: Ctx, app: any, was: 'running' | 'failed') {
  try {
    if (was === 'failed') await ctx.agent.engineSvcAction(app.slug, 'start');
    else if (!await bring(ctx, app)) return; // servicesTick follows its installation
    await ctx.db.query(`UPDATE service_instances SET status=$2, suspended=FALSE, updated_at=now() WHERE id=$1`, [app.id, was]);
  } catch (e) {
    if (e instanceof AgentUnreachable) throw e;
    console.error('application not started again', app.slug, e);
    await ctx.db.query(`UPDATE service_instances SET status='failed', suspended=FALSE, last_error=$2, updated_at=now() WHERE id=$1`, [app.id, inWords(String((e as Error).message)).slice(0, 1000)]);
  }
}

/** Gives an application back to this server, like reopenSite: the mark stays until all is done. */
export async function reopenApp(ctx: Ctx, app: any, by: Actor | null = null) {
  const moved: Moved = { ...app.moved, reopening: true };
  if (!app.moved.reopening && !await save(ctx.db, app.id, app.moved, moved)) throw new HttpError(503, t('Another task is under way on this application'));
  if (moved.was !== 'stopped') {
    const off = app.client_id && await suspended(ctx.db, app.client_id);
    // Of a customer suspended meanwhile: it starts with them (servicesTick).
    if (off) await ctx.db.query(`UPDATE service_instances SET status='stopped', suspended=TRUE, updated_at=now() WHERE id=$1`, [app.id]);
    else await startAgain(ctx, app, moved.was === 'failed' ? 'failed' : 'running');
  }
  await applyAppRoutes(ctx, app, null);
  const dns = await restoreAll(ctx, moved);
  if (!await save(ctx.db, app.id, moved, dns.length ? { state: 'restoring', dns, to: moved.to, at: new Date().toISOString() } : null)) return;
  await audit(ctx.db, { actorId: by?.id ?? null, ip: by?.ip, clientId: app.client_id ?? undefined, action: 'move.app_reopened', details: { slug: app.slug, server: moved.server ?? null } });
}

/** For the administrator of the old server, beside the sites that went elsewhere. */
export async function listGoneApps(ctx: Ctx) {
  return (await ctx.db.query(`SELECT i.id, i.name, CASE WHEN i.domain IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(i.domain) END AS domains, i.moved->>'state' AS state, i.moved->>'server' AS server, i.moved->>'to' AS "to", i.moved->>'at' AS at, COALESCE(c.private, FALSE) AS private
                                FROM service_instances i LEFT JOIN clients c ON c.id=i.client_id WHERE i.moved->>'state' IN ('closing','relay') ORDER BY i.name, i.id`)).rows
    .map(({ private: hidden, ...x }: any) => ({ ...x, app: true, environment: 'production', ...(hidden ? { name: t('Application of a private customer'), domains: [] } : {}) }));
}

/** Like reopenAbandoned for the sites, and before it. */
export async function reopenAbandonedApps(ctx: Ctx, now: Date, open: (id: number) => Promise<void>): Promise<number> {
  const LEFT = `(moved->>'reopening'='true' OR (moved->>'state'='closing' AND (moved->>'at')::timestamptz < $1::timestamptz - make_interval(hours => $2)))`;
  for (const { id, moved } of (await ctx.db.query(`SELECT id, moved FROM service_instances WHERE moved->>'state'='restoring'`)).rows as { id: number; moved: Moved }[]) {
    const dns = await restoreAll(ctx, moved), over = now.getTime() - new Date(moved.at!).getTime() > RESTORE_DAYS * 86_400_000;
    if (!dns.length || over || dns.length < moved.dns!.length) await save(ctx.db, id, moved, dns.length && !over ? { ...moved, dns } : null);
  }
  // Started for a way back that did not happen, while this server could not be asked to stop it: only one of the two may be at work.
  for (const app of (await ctx.db.query(`SELECT id, slug FROM service_instances WHERE moved->>'state'='relay' AND moved->>'reopening' IS NULL`)).rows) {
    const key = keyOf(ctx, app.id);
    if (trying.has(key)) continue;
    trying.add(key); // a way back that starts now waits for the end of this look
    try {
      const away = async () => (await ctx.db.query(`SELECT 1 FROM service_instances WHERE id=$1 AND moved->>'state'='relay' AND moved->>'reopening' IS NULL`, [app.id])).rows.length > 0;
      if ((await ctx.agent.engineSvcStatus(app.slug)).some((c) => c.state === 'running') && await away()) await ctx.agent.engineSvcAction(app.slug, 'stop');
    } catch (e) { console.error('application not looked at', app.slug, (e as Error).message); } finally { trying.delete(key); }
  }
  let n = 0;
  for (const app of (await ctx.db.query(`SELECT id, slug FROM service_instances WHERE ${LEFT}`, [now.toISOString(), ABANDONED_HOURS])).rows) {
    await open(app.id).then(() => { n++; }, (e) => console.error('application not opened again', app.slug, e));
  }
  return n;
}

// ---------------------------------------------------------------- new server: groups

type Inventory = { sites: { id: number; name: string; environment: string }[]; apps?: { id: number; name: string; sites: number[]; domain: string | null; client_id: number | null; hidden_site: boolean; scope: string }[] | null };
const siteLabel = (s: { name: string; environment: string }) => (s.environment === 'production' ? s.name : `${s.name} (${s.environment})`);

/** What has to go along with these, by numbers of the old server: the applications of a site, their other sites, and so on. */
export function wholeGroup(inv: Inventory, sites: number[], apps: number[]): { sites: number[]; apps: number[] } {
  const s = new Set(sites), a = new Set(apps);
  for (let size = -1; size !== s.size + a.size;) {
    size = s.size + a.size;
    for (const x of inv.apps ?? []) if (a.has(x.id) || x.sites.some((e) => s.has(e))) { a.add(x.id); x.sites.forEach((e) => s.add(e)); }
  }
  return { sites: [...s], apps: [...a] };
}

export const groupRow = async (q: Queryable, id: number | null) => (id ? (await q.query(`SELECT * FROM move_groups WHERE id=$1`, [id])).rows[0] ?? null : null);
/** The applications that go with a site being switched. */
export const appsOf = async (q: Queryable, groupId: number | null) => (groupId ? (await q.query(`SELECT * FROM move_services WHERE group_id=$1`, [groupId])).rows : []) as any[];

/** One member could not go on: the others go back too, those already in service here included. */
export async function markBack(ctx: Ctx, groupId: number | null, reason: string) {
  if (!groupId) return;
  const items = await ctx.db.tx(async (q) => {
    if (!(await q.query(`UPDATE move_groups SET back=TRUE, reason=$2 WHERE id=$1 AND NOT back RETURNING id`, [groupId, reason.slice(0, 1000)])).rows.length) return [];
    await q.query(`UPDATE move_services SET status='switching', state='{"opened":true}', tries=0 WHERE group_id=$1 AND status='switched'`, [groupId]);
    await q.query(`UPDATE move_services SET next_at=now() WHERE group_id=$1 AND status='switching'`, [groupId]);
    const back = (await q.query(`UPDATE move_items SET status='switching', state='{"opened":true}', tries=0 WHERE group_id=$1 AND status='switched' RETURNING id, environment_id, created_by`, [groupId])).rows;
    for (const i of back) await queueItem(q, i, i.created_by, 0, 'move-switch');
    return back;
  });
  kickApps(ctx);
  if (items.length) setTimeout((await import('./operations.js')).nudgeWorker, 50);
}

/** A member has done its part: those that waited for it go on at once, their visitors are waiting too. */
export async function wakeGroup(ctx: Ctx, groupId: number | null) {
  if (!groupId) return;
  await ctx.db.query(`UPDATE move_services SET next_at=now() WHERE group_id=$1 AND status='switching' AND next_at > now()`, [groupId]);
  await ctx.db.query(`UPDATE operations SET not_before=NULL WHERE kind='move-switch' AND status='queued' AND (payload->>'itemId')::int IN (SELECT id FROM move_items WHERE group_id=$1)`, [groupId]);
  kickApps(ctx);
  if (ctx.pollMs) setTimeout((await import('./operations.js')).nudgeWorker, 50);
}

/** Before a member is said to be in service, in the same transaction: the group may be on its way back since. */
export async function assertGoingOn(q: Queryable, groupId: number | null) {
  if (groupId && (await q.query(`SELECT back FROM move_groups WHERE id=$1 FOR SHARE`, [groupId])).rows[0]?.back) throw new Waiting();
}

/** On the way back, a site opens again on the old server once its applications did. */
export function appsToldBack(apps: any[], asked: boolean): void {
  const stuck = asked && apps.find((a) => a.status === 'switched');
  if (stuck) throw new HttpError(409, t('{name} could not be given back: {reason}', { name: stuck.label, reason: stuck.error ?? '?' }));
  if (apps.some((a) => a.status === 'switching' && !a.state.told)) throw new Waiting();
}

/** Applications that a person puts in service (or gives back) with the sites of the same group, in the transaction that starts them. */
export async function backApps(q: Queryable, groupId: number, ids: number[], state: object, from: string) {
  for (const id of ids) {
    if (!(await q.query(`UPDATE move_services SET status='switching', error=NULL, tries=0, state=$3, group_id=$2, next_at=now(), progress=NULL WHERE id=$1 AND status=$4 RETURNING id`, [id, groupId, JSON.stringify(state), from])).rows.length) throw new HttpError(409, t('Another task is under way on this application'));
  }
}

// ---------------------------------------------------------------- new server: choosing, and the page

const ITEM = `SELECT x.*, m.source, m.url, m.code_id, m.secret_enc, m.peer_enc, m.name AS server FROM move_services x JOIN moves m ON m.id=x.move_id`;
export const appItem = async (q: Queryable, moveId: number, id: number) => {
  const i = (await q.query(`${ITEM} WHERE x.id=$1 AND x.move_id=$2`, [id, moveId])).rows[0];
  if (!i) throw new HttpError(404, t('Transfer not found'));
  return i;
};
const engineReady = (ctx: Ctx) => (ctx.orch.name === 'native' || ctx.orch.name === 'fake') && ctx.agent.name !== 'kubernetes';

/** What this server holds of each application of the old one: its number here, and whether it is in service. */
async function appsHere(q: Queryable, source: string): Promise<Map<number, { id: number; live: boolean }>> {
  const rows = (await q.query(`SELECT l.remote_id, i.id, i.moved FROM move_links l JOIN service_instances i ON i.id=l.local_id AND i.status <> 'removed' WHERE l.source=$1 AND l.kind='service'`, [source])).rows;
  return new Map(rows.map((r: any) => [r.remote_id, { id: r.id, live: r.moved?.state !== 'copy' }]));
}

/** The sites of an application that are neither here nor on their way. */
async function sitesMissing(q: Queryable, move: any, inv: Inventory): Promise<(app: { sites: number[] }) => string[]> {
  const have = new Set((await q.query(`SELECT l.remote_id FROM move_links l JOIN environments e ON e.id=l.local_id WHERE l.source=$1 AND l.kind='environment' UNION SELECT remote_env FROM move_items WHERE move_id=$2 AND status IN ('queued','running','waiting')`, [move.source, move.id])).rows.map((r: any) => r.remote_id));
  return (app) => app.sites.filter((s) => !have.has(s)).map((s) => { const x = inv.sites.find((y) => y.id === s); return x ? siteLabel(x) : t('a site that is not in the list'); });
}

const blockerOf = (ctx: Ctx, app: { hidden_site: boolean }, here: { live: boolean } | undefined) => (!engineReady(ctx) ? t('Services need the Navirack engine (not available with this orchestrator)')
  : here?.live ? alreadyLive() : app.hidden_site ? t('A site of a private customer uses it: only this customer can disconnect it, on the old server') : null);

/** The step a copy or a switch is at, as it is shown. */
export function appStep(p: { phase: string; percent?: number | null; done?: number; total?: number } | null) {
  const steps: Record<string, string> = { compare: t('Comparing the files of the two servers'), files: t('Copying the data'), images: t('Downloading the application'), sites: t('Waiting for its sites'), start: t('Starting the application'), relay: t('Visitors handed over by the old server'), back: t('Giving the application back to the old server') };
  return p && steps[p.phase] ? { step: steps[p.phase], percent: p.percent ?? null, done: p.done ?? null, total: p.total ?? null } : null;
}

export async function describeApps(ctx: Ctx, move: any) {
  const { db } = ctx, inv = move.inventory as Inventory, list = (inv.apps ?? []) as any[];
  const items = (await db.query(`SELECT * FROM move_services WHERE move_id=$1`, [move.id])).rows;
  const here = await appsHere(db, move.source), missing = await sitesMissing(db, move, inv), taken = await domainsInUse(db, ctx.cfg.publicUrl, list.map((a) => a.domain).filter(Boolean));
  return {
    known: Array.isArray(inv.apps),
    apps: list.map((a) => {
      const i = items.find((x: any) => x.remote_id === a.id), h = here.get(a.id);
      const deleted = i && !i.instance_id && ['copied', 'switched'].includes(i.status);
      return { ...a, blocker: blockerOf(ctx, a, h), missing_sites: missing(a), domain_taken: !h?.live && !!a.domain && taken.has(a.domain.toLowerCase()), here: h?.id ?? null,
        item: i && !deleted ? { id: i.id, status: i.status, error: i.error, instance_id: i.instance_id, copied_at: i.copied_at, switched_at: i.switched_at, back: i.state.back === true, domain: a.domain,
          report: i.report, progress: appStep(i.progress) } : null };
    }),
  };
}

/** Copies the applications chosen; one already copied is brought up to date. */
export async function startApps(ctx: Ctx, a: Actor, moveId: number, remote: number[]) {
  const m = (await ctx.db.query(`SELECT * FROM moves WHERE id=$1`, [moveId])).rows[0];
  if (!m) throw new HttpError(404, t('Transfer not found'));
  linkOf(ctx, m);
  const inv = m.inventory as Inventory, chosen = (inv.apps ?? []).filter((x) => remote.includes(x.id));
  if (!chosen.length || chosen.length !== new Set(remote).size) throw new HttpError(422, t('Some of these applications are no longer in the list: read it again'));
  const here = await appsHere(ctx.db, m.source), missing = await sitesMissing(ctx.db, m, inv);
  for (const x of chosen) {
    const no = blockerOf(ctx, x, here.get(x.id)), sites = missing(x);
    if (no) throw new HttpError(422, `${x.name} : ${no}`);
    if (sites.length) throw new HttpError(422, t('{name}: copy first the sites that use it ({sites})', { name: x.name, sites: sites.join(', ') }));
  }
  let queued = 0;
  await ctx.db.tx(async (q) => {
    for (const x of chosen) {
      queued += (await q.query(`INSERT INTO move_services (move_id, remote_id, label, created_by) VALUES ($1,$2,$3,$4)
        ON CONFLICT (move_id, remote_id) DO UPDATE SET status='queued', error=NULL, tries=0, state='{}', next_at=now(), progress=NULL, label=EXCLUDED.label, created_by=EXCLUDED.created_by WHERE move_services.status IN ('copied','failed','cancelled') OR move_services.instance_id IS NULL AND move_services.status='switched' RETURNING id`,
      [moveId, x.id, x.name, a.id])).rows.length;
    }
    await audit(q, { actorId: a.id, ip: a.ip, action: 'move.apps_started', details: { move: moveId, applications: chosen.map((x) => x.name).join(', ') } });
  });
  kickApps(ctx);
  return { queued };
}

export async function cancelApp(ctx: Ctx, a: Actor, moveId: number, id: number) {
  const r = (await ctx.db.query(`UPDATE move_services SET status='cancelled', error=NULL, progress=NULL WHERE id=$1 AND move_id=$2 AND status IN ${COPYING} RETURNING label`, [id, moveId])).rows[0];
  if (!r) throw new HttpError(409, t('This copy is already over'));
  await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'move.app_cancelled', details: { move: moveId, application: r.label } });
  return { ok: true };
}

/** Applications of a move that a switch or a way back would find free to start. */
export async function assertAppsReady(ctx: Ctx, items: any[]) {
  for (const i of items) {
    const app = i.instance_id && await row(ctx.db, i.instance_id);
    if (i.status !== 'copied' || app?.moved?.state !== 'copy') throw new HttpError(409, t('{name}: copy this application first', { name: i.label }));
    const domain = (((await ctx.db.query(`SELECT inventory FROM moves WHERE id=$1`, [i.move_id])).rows[0].inventory as Inventory).apps ?? []).find((x) => x.id === i.remote_id)?.domain;
    if (domain) await assertDomainsFree(ctx.db, ctx.cfg.publicUrl, [domain], { serviceId: app.id });
    if (!publicOf(await targetsOf(ctx, app.server_id))) throw new HttpError(409, t('This server does not know its own public address: set it first (Servers page)'));
  }
}

export async function appDns(ctx: Ctx, moveId: number, id: number, resolver?: Resolver) {
  const i = await appItem(ctx.db, moveId, id), app = i.instance_id && i.status === 'switched' ? await row(ctx.db, i.instance_id) : null;
  if (!app) throw new HttpError(404, t('Transfer not found'));
  return app.domain ? dnsTowards(await targetsOf(ctx, app.server_id), [app.domain], resolver) : [];
}

// ---------------------------------------------------------------- new server: the work

/** pulled: volumes this copy is done with. The others: see State in server-switch.ts. */
interface State { pulled?: string[]; closed?: z.infer<typeof closed>; ready?: boolean; opened?: boolean; back?: boolean; asked?: boolean; reason?: string; held?: boolean; told?: boolean }

const running = new Set<string>();
const keys = new WeakMap<object, number>();
let seq = 0;
/** One panel, one set of works: the tests run several panels in one process. */
const keyOf = (ctx: Ctx, id: number) => { if (!keys.has(ctx.db)) keys.set(ctx.db, ++seq); return `${keys.get(ctx.db)}:${id}`; };

/** Takes one step for every application that is due: switches side by side, copies one after the other. A copy may last hours: `only` keeps a switch from waiting for it. */
export async function runAppMoves(ctx: Ctx, now = new Date(), only?: 'switches' | 'copies'): Promise<number> {
  const due = (await ctx.db.query(`${ITEM} WHERE x.status IN ${ACTIVE} AND x.next_at <= $1 ORDER BY x.id`, [now.toISOString()])).rows
    .filter((i: any) => !running.has(keyOf(ctx, i.id)) && (!only || (only === 'switches') === (i.status === 'switching')));
  for (const i of due) running.add(keyOf(ctx, i.id));
  const one = async (i: any) => {
    try { await step(ctx, i.id); } catch (e) { console.error('application transfer', i.label, e); } finally { running.delete(keyOf(ctx, i.id)); }
  };
  await Promise.all([...due.filter((i: any) => i.status === 'switching').map(one), (async () => { for (const i of due) if (i.status !== 'switching') await one(i); })()]);
  return due.length;
}
export const kickApps = (ctx: Ctx, ms = 50) => { if (ctx.pollMs) setTimeout(() => void runAppMoves(ctx).catch((e) => console.error('application transfer', (e as Error).message)), ms).unref(); };

async function step(ctx: Ctx, id: number) {
  const { db } = ctx, item = (await db.query(`${ITEM} WHERE x.id=$1 AND x.status IN ${ACTIVE}`, [id])).rows[0];
  if (!item) return;
  const wait = async (ms: number) => { await db.query(`UPDATE move_services SET next_at=$2 WHERE id=$1 AND status IN ${ACTIVE}`, [id, new Date(Date.now() + ms).toISOString()]); kickApps(ctx, ms + 50); };
  const state = item.state as State;
  const put = (s: Partial<State>) => db.query(`UPDATE move_services SET state = state || $2::jsonb WHERE id=$1`, [id, JSON.stringify(Object.assign(state, s))]);
  try {
    if (item.status !== 'switching') return await copyStep(ctx, item, state, put);
    const group = await groupRow(db, item.group_id);
    if (group?.back && !state.back) await put({ back: true, asked: group.asked, reason: group.reason ?? undefined });
    if (state.back) await giveAppBack(ctx, item, state, put); else await switchStep(ctx, item, state, put);
  } catch (e) {
    if (e instanceof Waiting) return void await wait(ctx.pollMs ? LOOK_MS : 0);
    const message = inWords(String((e as Error).message)).slice(0, 1000), refused = e instanceof HttpError;
    const away = e instanceof Unreachable || e instanceof AgentUnreachable || /old server (unreachable|busy)|unexpected EOF/.test(String((e as Error).message));
    const again = async (status: string) => { await db.query(`UPDATE move_services SET status=$3, tries=tries+1, error=$2 WHERE id=$1 AND status IN ${ACTIVE}`, [id, message, status]); await wait(Math.min(2 ** Math.min(item.tries, 6), status === 'switching' ? 10 : 60) * 60_000); };
    if (item.status !== 'switching') {
      if (away && item.tries + 1 < MAX_TRIES) return void await again('waiting');
      return void await db.query(`UPDATE move_services SET status='failed', error=$2, progress=NULL WHERE id=$1 AND status IN ${COPYING}`, [id, message]);
    }
    if (state.back) {
      // Told, or still running here: it has to be finished. Otherwise an old server that is gone for good does not lock the copy for ever.
      const endless = state.told || !state.asked && !state.held;
      if (endless ? !refused : !(refused && state.asked) && item.tries + 1 < backTries(state)) return void await again('switching');
      return void await db.query(`UPDATE move_services SET status=$2, error=$3, tries=0, state='{}', progress=NULL WHERE id=$1`, [id, state.asked ? 'switched' : 'copied',
        [state.reason, state.asked && refused ? message : t('The old server could not be told to open the application again: do it there (Settings, Change of server)')].filter(Boolean).join(' ')]);
    }
    if (away && item.tries + 1 < SWITCH_TRIES) return void await again('switching');
    await db.query(`UPDATE move_services SET tries=0 WHERE id=$1`, [id]);
    await markBack(ctx, item.group_id, `${item.label} : ${message}`);
    await wait(0);
  } finally { ctx.bus.publish({ type: 'service.updated' } as never); }
}

const progress = (ctx: Ctx, id: number, p: { phase: string; percent?: number | null; done?: number; total?: number }) => ctx.db.query(`UPDATE move_services SET progress=$2 WHERE id=$1`, [id, JSON.stringify(p)]).catch(() => undefined);

/** Follows a long call of the agent on the page of the import. */
async function follow<T>(ctx: Ctx, item: any, slug: string, at: { done: number; total: number }, work: Promise<T>): Promise<T> {
  if (!ctx.pollMs) return work;
  let over = false;
  const look = async () => { while (!over) { await new Promise((ok) => setTimeout(ok, 2000)); const p = over ? null : await ctx.agent.siteProgress(slug).catch(() => null); if (!over && p?.phase) await progress(ctx, item.id, { phase: p.phase, percent: p.percent, ...at }); } };
  void look();
  try { return await work; } finally { over = true; }
}

/** Brings the volumes. False when `alive` says that nobody wants them any more. */
async function pullVolumes(ctx: Ctx, item: any, app: any, volumes: string[], state: State, put: (s: Partial<State>) => Promise<unknown>, alive: () => Promise<boolean>): Promise<boolean> {
  const link = linkOf(ctx, item), report = { ...(item.report.volumes ?? {}) } as Record<string, { files: number; bytes: number; unreadable: string[] }>;
  for (const [n, volume] of volumes.entries()) {
    if (state.pulled?.includes(volume)) continue;
    for (;;) {
      if (!await alive()) return false;
      const r = await follow(ctx, item, app.slug, { done: n, total: volumes.length }, ctx.agent.movePull(app.slug, { volume, key: link.key.toString('base64'), url: link.url, id: link.id, peer: link.peer, remote: item.remote_id, sliceS: SLICE_S }));
      report[volume] = { files: r.files, bytes: r.bytes, unreadable: r.unreadable.slice(0, 20) };
      await ctx.db.query(`UPDATE move_services SET tries=0, report = report || $2::jsonb WHERE id=$1`, [item.id, JSON.stringify({ volumes: report })]);
      if (r.done) break;
    }
    await put({ pulled: [...(state.pulled ?? []), volume] });
  }
  return alive();
}

const describe = async (ctx: Ctx, item: any) => {
  const r = appShape.safeParse(await ask(linkOf(ctx, item), 'app', { svc: item.remote_id }));
  if (!r.success) throw new HttpError(422, t('The old server described this application in a way this version does not understand ({where})', { where: r.error.issues[0].path.join('.') }));
  return r.data;
};
type AppDoc = Awaited<ReturnType<typeof describe>>;

/** Its record here, locked; brought up to date when it is already there. */
async function putApp(ctx: Ctx, item: any, d: AppDoc): Promise<any> {
  const notes: string[] = [];
  let values: Record<string, string>;
  // The checks of an installation, with the values it already has.
  try { values = resolveVariables(d.app.template, d.app.values, d.app.values); } catch (e) { throw new HttpError(422, (e as Error).message); }
  return ctx.db.tx(async (q) => {
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('server-move'))`);
    const { known, remember } = linksOf(q, item.source);
    const envs: any[] = [];
    for (const c of d.connections) {
      const id = await known('environment', c.env, 'environments');
      if (!id) throw (await q.query(`SELECT 1 FROM move_items WHERE move_id=$1 AND remote_env=$2 AND status IN ('queued','running','waiting')`, [item.move_id, c.env])).rows.length ? new Waiting() : new HttpError(409, t('Copy first the sites that use this application'));
      envs.push((await q.query(`SELECT id, server_id FROM environments WHERE id=$1`, [id])).rows[0]);
    }
    const servers = [...new Set(envs.map((e) => e.server_id))];
    if (servers.length > 1) throw new HttpError(409, t('The sites that use this application are on several servers here: put them on the same one first'));
    let clientId: number | null = null;
    if (d.app.scope !== 'server') {
      if (!d.customer) throw new HttpError(422, t('The old server described this application in a way this version does not understand ({where})', { where: 'customer' }));
      clientId = await putCustomer(q, item, d.customer, notes);
      await putPeople(q, item, d.customer, clientId, null, notes);
    }
    const shared: number[] = [];
    for (const c of d.app.scope === 'server' ? d.app.shared_clients : []) { const id = await known('client', c, 'clients'); if (id) shared.push(id); }
    if (d.app.scope === 'server' && shared.length < new Set(d.app.shared_clients).size) notes.push(t('Open to the customers already brought here only: copy it again after the others, or add them on its page'));
    const envId = d.app.environment_id ? await known('environment', d.app.environment_id, 'environments') : null;
    if (d.app.scope === 'environment' && !envId) throw new HttpError(409, t('Copy first the sites that use this application'));
    const cols = [clientId, d.app.name, d.app.source, d.app.template_id, JSON.stringify(d.app.template), encryptSecret(ctx.cfg.appKey, JSON.stringify(values)), d.app.scope, envId, shared];
    let id = await known('service', d.app.id, 'service_instances');
    if (id) {
      const r = await q.query(`UPDATE service_instances SET client_id=$2, name=$3, source=$4, template_id=$5, template=$6, values_enc=$7, scope=$8, environment_id=$9, shared_clients=$10, updated_at=now() WHERE id=$1 AND moved->>'state'='copy' RETURNING server_id`, [id, ...cols]);
      if (!r.rows.length) throw new HttpError(409, alreadyLive());
      if (servers.length && r.rows[0].server_id !== servers[0]) throw new HttpError(409, t('The sites that use this application are on another server than its copy: delete the copy here, then copy it again'));
    } else {
      const server = servers[0] ?? (await q.query(`SELECT id FROM servers WHERE is_local`)).rows[0]?.id;
      if (!server) throw new HttpError(422, t('Choose an active server'));
      id = (await q.query(`INSERT INTO service_instances (slug, server_id, status, moved, created_by, client_id, name, source, template_id, template, values_enc, scope, environment_id, shared_clients)
        VALUES ($1,$2,'stopped','{"state":"copy"}',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`, [`svc-${slugify(d.app.name)}-${randomBytes(3).toString('hex')}`, server, item.created_by, ...cols])).rows[0].id as number;
      await remember('service', d.app.id, id);
      await audit(q, { actorId: item.created_by, clientId: clientId ?? undefined, action: 'move.app_created', details: { move: item.move_id, server: item.server, name: d.app.name } });
    }
    await q.query(`UPDATE move_services SET instance_id=$2, report = report || $3::jsonb WHERE id=$1`, [item.id, id, JSON.stringify({ notes })]);
    return (await q.query(`SELECT * FROM service_instances WHERE id=$1`, [id])).rows[0];
  });
}

async function copyStep(ctx: Ctx, item: any, state: State, put: (s: Partial<State>) => Promise<unknown>) {
  const { db } = ctx;
  const alive = async () => (await db.query(`SELECT 1 FROM move_services WHERE id=$1 AND status IN ${COPYING}`, [item.id])).rows.length > 0;
  if (!(await db.query(`UPDATE move_services SET status='copying', error=NULL WHERE id=$1 AND status IN ${COPYING} RETURNING id`, [item.id])).rows.length) return;
  const d = await describe(ctx, item), app = await putApp(ctx, item, d);
  if (!await pullVolumes(ctx, item, app, d.volumes, state, put, alive)) return;
  // The images come now: at the switch, nobody waits for them.
  if (!state.ready) {
    await progress(ctx, item.id, { phase: 'images' });
    const spec = await serviceSpec(ctx, app, d.app.template, d.app.values);
    await jobOver(ctx, app.slug, (await ctx.agent.engineSvcApply(app.slug, { ...spec, web: null, connections: [], pullOnly: true })).jobId, alive);
    await put({ ready: true });
  }
  await db.query(`UPDATE move_services SET status='copied', copied_at=now(), state='{}', error=NULL, tries=0, progress=NULL WHERE id=$1 AND status IN ${COPYING}`, [item.id]);
  await audit(db, { actorId: item.created_by, clientId: app.client_id ?? undefined, action: 'move.app_copied', details: { move: item.move_id, server: item.server, slug: app.slug } });
}

const jobError = (logs: string[]) => logs.filter((l) => /error|erreur|impossible/i.test(l)).at(-1) ?? logs.at(-1) ?? '?';

/** Waits for a job of the agent; its failure is said in its own words. */
async function jobOver(ctx: Ctx, slug: string, jobId: string, alive: () => Promise<boolean>) {
  for (;;) {
    const job = await ctx.agent.engineSvcJob(slug, jobId);
    if (job.status === 'succeeded') return;
    if (job.status === 'failed' || job.status === 'cancelled') throw new HttpError(422, t('The application could not start on this server: {reason}', { reason: jobError(job.logs) }));
    if (!await alive()) return;
    if (ctx.pollMs) await new Promise((ok) => setTimeout(ok, 3000));
  }
}

/** One turn of the switch, or a wait for the sites of the group. */
async function switchStep(ctx: Ctx, item: any, state: State, put: (s: Partial<State>) => Promise<unknown>) {
  const { db } = ctx, link = linkOf(ctx, item), remote = { svc: item.remote_id };
  const sites = async () => (await db.query(`SELECT status, state FROM move_items WHERE group_id=$1 AND environment_id IS NOT NULL`, [item.group_id])).rows as any[];
  const back = async () => { if ((await groupRow(db, item.group_id))?.back) throw new Waiting(); };
  if ((await sites()).some((s) => s.status === 'switching' && !s.state.closed)) { await progress(ctx, item.id, { phase: 'sites' }); throw new Waiting(); }
  const c = closed.parse(await ask(link, 'appClose', { ...remote, closing: state.closed?.id }));
  if (!state.closed) await put({ closed: c });
  let app: any;
  if (!state.opened) {
    // Read again now that nothing changes there any more.
    const d = await describe(ctx, item);
    app = item.instance_id && await row(db, item.instance_id);
    const domain = d.app.domain ? normalizeDomain(d.app.domain) : null;
    if (app?.status !== 'deploying' || !app.last_job) {
      app = await putApp(ctx, item, d);
      await pullVolumes(ctx, item, app, d.volumes, state, put, async () => { await back(); closed.parse(await ask(link, 'appClose', { ...remote, closing: c.id })); return true; });
      if (domain) await assertDomainsFree(db, ctx.cfg.publicUrl, [domain], { serviceId: app.id });
      const cert = domain ? await takeCert(ctx, app.slug, domain, certsShape.parse(await ask(link, 'appCerts', { ...remote, closing: c.id })).certs) : null;
      await db.tx(async (q) => {
        const { known } = linksOf(q, item.source);
        // cert, until: kept from now on, the application itself stays locked until it runs.
        await q.query(`UPDATE service_instances SET domain=$2, moved=$3 WHERE id=$1`, [app.id, domain, JSON.stringify({ state: 'copy', closing: c.id, ...(cert ?? {}) })]);
        await q.query(`DELETE FROM service_connections WHERE instance_id=$1`, [app.id]);
        for (const x of d.connections) {
          const env = await known('environment', x.env, 'environments');
          if (!env) throw new HttpError(409, t('Copy first the sites that use this application'));
          // The old server is not believed: only a site of this very switch, whose customer may use the application, under a name a person could choose.
          const site = (await q.query(`SELECT s.client_id FROM move_items i JOIN environments e ON e.id=i.environment_id JOIN sites s ON s.id=e.site_id WHERE i.group_id=$1 AND e.id=$2`, [item.group_id, env])).rows[0];
          const may = site && (app.scope === 'server' ? app.shared_clients.includes(site.client_id) : app.scope === 'client' ? app.client_id === site.client_id : app.environment_id === env);
          if (!may || aliasReserved(x.alias)) throw new HttpError(422, t('The old server described this application in a way this version does not understand ({where})', { where: 'connections' }));
          if ((await q.query(`SELECT 1 FROM service_connections WHERE environment_id=$1 AND alias=$2`, [env, x.alias])).rows.length) throw new HttpError(409, t('This name is already used on the site network'));
          await q.query(`INSERT INTO service_connections (instance_id, environment_id, alias, env_keys, env_sums, created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [app.id, env, x.alias, JSON.stringify(x.env_keys), JSON.stringify(x.env_sums), item.created_by]);
        }
      });
      app = await row(db, app.id);
      const off = !!app.client_id && await suspended(db, app.client_id);
      if (d.app.stopped || off) await db.query(`UPDATE service_instances SET status='stopped', suspended=$2 WHERE id=$1`, [app.id, off && !d.app.stopped]);
      else { await progress(ctx, item.id, { phase: 'start' }); await applyService(ctx, app, d.app.template, d.app.values, true); }
      app = await row(db, app.id);
    }
    if (app.last_job && app.status !== 'running' && app.status !== 'stopped') {
      await jobOver(ctx, app.slug, app.last_job, async () => { await back(); return true; });
      await db.query(`UPDATE service_instances SET status='running', last_error=NULL, held_domains=array_remove(ARRAY[domain], NULL), updated_at=now() WHERE id=$1`, [app.id]);
      app = await row(db, app.id);
    }
    if (app.status === 'running') await answers(ctx, app, back);
    await put({ opened: true });
    await wakeGroup(ctx, item.group_id);
  }
  if ((await sites()).some((s) => s.status === 'switching' && !s.state.opened)) { await progress(ctx, item.id, { phase: 'sites' }); throw new Waiting(); }
  await back();
  app = await row(db, item.instance_id);
  await progress(ctx, item.id, { phase: 'relay' });
  const to = publicOf(await targetsOf(ctx, app.server_id));
  if (!to) throw new Error(t('This server does not know its own public address: set it first (Servers page)'));
  if (ctx.pollMs && app.domain) await new Promise((ok) => setTimeout(ok, LOOK_MS)); // the proxy here reads its routes again
  // Without a domain too: the old server then knows that the application has left for good.
  const r = relayed.parse(await ask(link, 'appRelay', { ...remote, closing: c.id, token: randomBytes(24).toString('base64url'), to, certs: app.moved.cert ? [app.moved.cert] : [] }));
  const bare = app.domain && !app.domain.endsWith('.localhost') && !app.moved.cert ? [app.domain] : [];
  await db.tx(async (q) => {
    await assertGoingOn(q, item.group_id);
    await q.query(`UPDATE service_instances SET moved = CASE WHEN domain IS NULL THEN NULL ELSE moved || '{"state":"here"}' END WHERE id=$1`, [app.id]);
    await q.query(`UPDATE move_services SET status='switched', switched_at=now(), state='{}', error=NULL, tries=0, progress=NULL, report = report || $2::jsonb WHERE id=$1 AND status='switching'`, [item.id, JSON.stringify({ relay: r.relay, dns: r.dns, bare })]);
  });
  await audit(db, { actorId: item.created_by, clientId: app.client_id ?? undefined, action: 'move.app_switched', details: { move: item.move_id, server: item.server, slug: app.slug, domain: app.domain } });
}

/** An image may check itself: the proxy sends visitors to it once it says that it is ready, some tens of seconds after its start. */
async function answers(ctx: Ctx, app: any, back: () => Promise<void>) {
  const web = (app.template as ServiceTemplate).web?.container;
  for (const end = Date.now() + READY_MS; web;) {
    const health = (await ctx.agent.engineSvcStatus(app.slug)).find((c) => c.name === web)?.health;
    if (health !== 'starting' && health !== 'unhealthy') return;
    if (Date.now() > end) throw new HttpError(422, t('The application started on this server but does not answer'));
    await back();
    if (ctx.pollMs) await new Promise((ok) => setTimeout(ok, 2000));
  }
}

/** Installs the certificate of the old server for this domain. Null: this proxy asks for its own once the DNS leads here. */
async function takeCert(ctx: Ctx, slug: string, domain: string, certs: z.infer<typeof certsShape>['certs']): Promise<{ cert: string; until: string } | null> {
  for (const c of certs) {
    try {
      const x = new X509Certificate(c.cert), until = new Date(x.validTo);
      if (!x.checkHost(domain) || until <= new Date()) continue;
      await ctx.agent.engineCert(slug, [{ cert: c.cert, key: c.key, domains: [domain] }]);
      return { cert: x.toString(), until: until.toISOString() };
    } catch (e) {
      if (e instanceof AgentUnreachable) throw e;
      console.error('certificate not taken', domain, (e as Error).message);
    }
  }
  return null;
}

/** The copy as it was before the switch: nothing of it runs, its volumes stay. */
async function holdApp(ctx: Ctx, item: any) {
  const app = item.instance_id && await row(ctx.db, item.instance_id);
  if (!app) return;
  await ctx.db.query(`UPDATE service_instances SET moved='{"state":"copy"}' WHERE id=$1`, [app.id]); // first: nobody starts it again
  await ctx.agent.engineSvcAction(app.slug, 'hold');
  await ctx.agent.engineCert(app.slug, []).catch((e) => { if (e instanceof AgentUnreachable) throw e; });
  await ctx.db.tx(async (q) => {
    await q.query(`UPDATE service_instances SET status='stopped', suspended=FALSE, domain=NULL, held_domains='{}', last_job=NULL, last_error=NULL, updated_at=now() WHERE id=$1`, [app.id]);
    await q.query(`DELETE FROM service_connections WHERE instance_id=$1`, [app.id]);
  });
}

/** After a failure, stopped here before it opens there: never two at work. Asked by a person: opened there first, and stopped here once its sites have left. */
async function giveAppBack(ctx: Ctx, item: any, state: State, put: (s: Partial<State>) => Promise<unknown>) {
  const { db } = ctx;
  await progress(ctx, item.id, { phase: 'back' });
  const hold = async () => { if (!state.held) { await holdApp(ctx, item); await put({ held: true }); } };
  if (!state.asked) await hold();
  if (!state.told) {
    const r = z.object({ failed: z.string().nullish() }).parse(await ask(linkOf(ctx, item), 'appReopen', { svc: item.remote_id, asked: state.asked }, { timeoutMs: START_MS + 60_000 }));
    const failed = r.failed && t('On the old server, the application did not start again: {reason}', { reason: r.failed.slice(0, 500) });
    await put({ told: true, ...(failed && { reason: [state.reason, failed].filter(Boolean).join('. ') }) });
    await wakeGroup(ctx, item.group_id);
  }
  if (state.asked) {
    const sites = (await db.query(`SELECT status, label FROM move_items WHERE group_id=$1 AND environment_id IS NOT NULL`, [item.group_id])).rows;
    if (sites.some((s: any) => s.status === 'switching')) throw new Waiting();
    const left = sites.filter((s: any) => s.status === 'switched');
    if (left.length) {
      await db.query(`UPDATE move_services SET status='switched', state='{}', progress=NULL, error=$2 WHERE id=$1`, [item.id, t('Still used here by {sites}, which could not be given back: this application now runs on both servers', { sites: left.map((s: any) => s.label).join(', ') })]);
      return;
    }
    await hold();
  }
  await db.query(`UPDATE move_services SET status='copied', switched_at=NULL, state='{}', tries=0, progress=NULL, error=$2 WHERE id=$1`, [item.id, !state.reason ? null : state.asked ? state.reason : t('The switch stopped and the old server serves the application again: {reason}', { reason: state.reason })]);
  await audit(db, { actorId: item.created_by, action: 'move.app_given_back', details: { move: item.move_id, server: item.server, name: item.label, reason: state.reason ?? null } });
}

/** Once the DNS of an application has led here for a day, its certificate leaves the place to Let's Encrypt; before that, the old server renews it. */
export async function settleApps(ctx: Ctx, now: Date, resolver?: Resolver): Promise<number> {
  let n = 0;
  for (const app of (await ctx.db.query(`SELECT * FROM service_instances WHERE moved->>'state'='here' AND domain IS NOT NULL`)).rows) {
    try {
      const moved = app.moved as Moved, targets = await targetsOf(ctx, app.server_id), dns = (await dnsTowards(targets, [app.domain], resolver))[0];
      const since = dns && dns.status !== 'ok' ? null : moved.right?.[app.domain] ?? now.toISOString(), days = moved.until ? (new Date(moved.until).getTime() - now.getTime()) / 86_400_000 : Infinity;
      if (since && now.getTime() - new Date(since).getTime() >= DNS_SETTLED_HOURS * 3600_000) {
        if (moved.cert) await ctx.agent.engineCert(app.slug, []);
        if (await save(ctx.db, app.id, moved, null)) n++;
        continue;
      }
      let next: Moved = { ...moved, right: since ? { [app.domain]: since } : {} };
      if (moved.cert && days <= RENEW_DAYS) {
        const item = (await ctx.db.query(`${ITEM} WHERE x.instance_id=$1 AND x.status='switched' ORDER BY x.id DESC LIMIT 1`, [app.id])).rows[0], to = publicOf(targets);
        const renewed = item && to && await (async () => {
          const link = linkOf(ctx, item), remote = { svc: item.remote_id, closing: moved.closing };
          const certs = certsShape.parse(await ask(link, 'appCerts', remote)).certs.filter((c) => new X509Certificate(c.cert).toString() !== moved.cert && new Date(new X509Certificate(c.cert).validTo) > new Date(moved.until!));
          const got = certs.length ? await takeCert(ctx, app.slug, app.domain, certs) : null;
          if (got) await ask(link, 'appRelay', { ...remote, token: randomBytes(24).toString('base64url'), to, certs: [got.cert] });
          return got;
        })().catch((e) => { console.error('certificate not renewed from the old server', app.slug, (e as Error).message); return null; });
        if (renewed) next = { ...next, ...renewed };
        else if (days <= 0) { await ctx.agent.engineCert(app.slug, []); next = { ...next, cert: undefined, until: undefined }; }
      }
      await save(ctx.db, app.id, moved, next);
    } catch (e) { console.error('switched application not settled', app.slug, e); }
  }
  return n;
}
