/**
 * Where the room on a server's disks goes. The measure walks the files of the server, so it only runs when the platform
 * owner asks (operation `disk-analysis`), one part after the other (agent/diskusage.go); the last result is kept in
 * navirack_meta and shown until the next one. The agent says what each thing is and what it takes; this module says whose
 * it is, in the words of the panel.
 *
 * `disk-clean` deletes only what is made again by itself. The agent finds it again at that moment: nothing is ever
 * deleted from the list on the screen. What belongs to other software (Coolify…) is shown, never offered.
 */
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import type { Agent, DiskItem, DiskPart, DiskPartName, DiskSpace } from '../agent.js';
import type { Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { reportPhase } from './op-progress.js';
import { agentOfServer, type ServerRef } from './security-tools.js';

export const CLEAN_KEYS = ['build-cache', 'images', 'tool-containers', 'packages'] as const;
export type CleanKey = (typeof CLEAN_KEYS)[number];
const PARTS = ['quick', 'volumes', 'files'] as const satisfies readonly DiskPartName[];

interface StoredReport { at: string; parts: Record<(typeof PARTS)[number], DiskPart> }
interface DiskOperation { id: number; requested_by: number | null; payload: { serverId: number; items?: CleanKey[] } }

/** What an agent answers is checked before it is kept: another server's agent must not be able to break the page. */
const bytes = z.number().finite().min(0).max(1e18);
const text = z.string().max(1000);
const partSchema = z.object({
  disks: z.array(z.object({ path: text, total: bytes, used: bytes, free: bytes })).max(500),
  items: z.array(z.object({
    type: z.enum(['image', 'image-shared', 'build-cache', 'container', 'log', 'volume', 'database', 'path', 'swap']), owner: z.enum(['navirack', 'coolify', 'other', 'system']),
    name: text, bytes, disk: text, env: text.optional(), svc: text.optional(), role: text.optional(), inUse: z.boolean(),
  })).max(20_000),
  cleanable: z.array(z.object({ key: text, bytes, count: z.number().int().min(0) })).max(20),
  missed: z.array(text).max(20_000),
}) satisfies z.ZodType<DiskPart>;
const reportSchema = z.object({ at: z.string().max(40), parts: z.object({ quick: partSchema, volumes: partSchema, files: partSchema }) });

async function measure(agent: Agent, part: DiskPartName): Promise<DiskPart> {
  const r = partSchema.safeParse(await agent.diskUsage(part));
  if (!r.success) throw new Error(t('The answer of this server could not be read'));
  return r.data;
}

export const diskReportKey = (serverId: number) => `disk-usage:${serverId}`;

async function readReport(q: Queryable, serverId: number): Promise<StoredReport | null> {
  const v = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1`, [diskReportKey(serverId)])).rows[0]?.value;
  try { return v ? reportSchema.parse(JSON.parse(v)) : null; } catch { return null; }
}
const saveReport = (q: Queryable, serverId: number, r: StoredReport) => q.query(
  `INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [diskReportKey(serverId), JSON.stringify(r)]);

async function serverFor(ctx: Ctx, id: number): Promise<ServerRef> {
  const s = (await ctx.db.query(`SELECT id, name, is_local FROM servers WHERE id=$1`, [id])).rows[0] as ServerRef | undefined;
  if (!s) throw new Error(t('server removed'));
  if (!s.is_local && !ctx.hub.online(s.id)) throw new Error(t("This server's agent is not connected"));
  return s;
}

export async function runDiskAnalysis(ctx: Ctx, op: DiskOperation) {
  const s = await serverFor(ctx, op.payload.serverId);
  const agent = agentOfServer(ctx, s);
  const parts = {} as StoredReport['parts'];
  for (const part of PARTS) {
    await reportPhase(ctx.db, op.id, part);
    parts[part] = await measure(agent, part);
  }
  await saveReport(ctx.db, s.id, { at: new Date().toISOString(), parts });
}

export async function runDiskClean(ctx: Ctx, op: DiskOperation) {
  const s = await serverFor(ctx, op.payload.serverId);
  const agent = agentOfServer(ctx, s);
  const items = CLEAN_KEYS.filter((k) => op.payload.items?.includes(k));
  const answer = z.object({ freed: bytes, failed: z.partialRecord(z.enum(CLEAN_KEYS), text) }).safeParse(await agent.diskClean(items));
  if (!answer.success) throw new Error(t('The answer of this server could not be read'));
  const r = answer.data;
  await ctx.db.query(`UPDATE operations SET payload = payload || $2::jsonb WHERE id=$1`, [op.id, JSON.stringify({ result: r })]);
  await audit(ctx.db, { actorId: op.requested_by, action: 'server.disk_cleaned', details: { server: s.name, items, freedMb: Math.round(r.freed / 1048576), failed: Object.keys(r.failed) } });
  // Only what the cleaning touches is measured again; the files of the sites have not moved.
  const report = await readReport(ctx.db, s.id);
  if (report) {
    report.parts.quick = await measure(agent, 'quick');
    await saveReport(ctx.db, s.id, report);
  }
  const failed = Object.entries(r.failed);
  if (failed.length && failed.length === items.length) throw new Error(failed.map(([k, e]) => `${CLEAN_LABEL[k as CleanKey] ?? k}: ${e}`).join(' · '));
}

const CLEAN_LABEL: Record<CleanKey, string> = {
  'build-cache': t('Build cache'), images: t('Leftover images'), 'tool-containers': t('Stopped tools'), packages: t('Downloaded system packages'),
};

// ---------------------------------------------------------------------------------------------------- shown

export type DiskGroupKey = 'sites' | 'databases' | 'mail' | 'apps' | 'backups' | 'images' | 'logs' | 'navirack' | 'others' | 'files' | 'system' | 'rest';
export interface DiskLine { label: string; detail: string | null; href: string | null; bytes: number }
export interface DiskGroup { key: DiskGroupKey; bytes: number; items: DiskLine[]; more: { count: number; bytes: number } | null }

const LINES = 12;
const TINY = 52_429; // shown as 0.0 MB: says nothing
/** Folders of Navirack's data that are not its own workings. */
const FOLDER_GROUP: Record<string, DiskGroupKey> = { backups: 'backups', mariadb: 'databases', stalwart: 'mail', webmail: 'mail', 'mail-work': 'mail' };

export function groupOf(i: DiskItem): DiskGroupKey {
  if (i.type === 'path') {
    if (i.owner === 'navirack') return FOLDER_GROUP[i.role ?? ''] ?? 'navirack';
    if (i.owner === 'system') return i.name === '/var/log' ? 'logs' : 'system';
    return i.owner === 'coolify' ? 'others' : 'files';
  }
  if (i.type === 'swap') return 'system';
  if (i.type === 'database') return 'databases';
  if (i.type === 'image-shared') return 'images';
  if (i.owner !== 'navirack') return 'others';
  if (i.type === 'image' || i.type === 'build-cache') return 'images';
  if (i.type === 'container' || i.type === 'log') return 'logs';
  if (i.role === 'db') return 'databases';
  if (i.svc) return 'apps';
  if (i.env) return 'sites';
  return 'navirack';
}

interface Known { label: string; href: string | null }
/** Sites, applications and databases by the names the agent uses. Those of a private customer stay unnamed. */
async function namesOf(q: Queryable, items: DiskItem[]) {
  const pick = (f: (i: DiskItem) => string | undefined) => [...new Set(items.map(f).filter((x): x is string => !!x))];
  const envs = (await q.query(
    `SELECT e.id, e.slug, e.name AS env, s.name AS site, c.private, d.name AS db
       FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id LEFT JOIN databases d ON d.environment_id=e.id
      WHERE e.slug = ANY($1) OR d.name = ANY($2)`, [pick((i) => i.env), pick((i) => (i.type === 'database' ? i.name : undefined))])).rows;
  const svcs = (await q.query(
    `SELECT i.id, i.slug, i.name, c.private FROM service_instances i LEFT JOIN clients c ON c.id=i.client_id WHERE i.slug = ANY($1)`, [pick((i) => i.svc)])).rows;
  const env = new Map<string, Known>(), db = new Map<string, Known>(), svc = new Map<string, Known>();
  for (const e of envs) {
    const k: Known = e.private ? { label: t('Site of a private customer'), href: null } : { label: `${e.site} · ${e.env}`, href: `/environments/${e.id}` };
    env.set(e.slug, k);
    if (e.db) db.set(e.db, k);
  }
  for (const s of svcs) svc.set(s.slug, s.private ? { label: t('Application of a private customer'), href: null } : { label: s.name, href: `/services/${s.id}` });
  // Things made before the current names carry no label: the name of a private customer's site may be part of theirs.
  const hidden = (await q.query(
    `SELECT e.slug FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE c.private
     UNION SELECT i.slug FROM service_instances i JOIN clients c ON c.id=i.client_id WHERE c.private`)).rows.map((r: any) => String(r.slug));
  return { env, db, svc, isPrivate: (name: string) => hidden.some((h) => name.includes(h)) };
}

const FOLDERS: Record<string, string> = {
  backups: t('Backups kept on this server'), mariadb: t('Database engine'), postgres: t('Database of the panel'), stalwart: t('Mailboxes'), webmail: t('Webmail'),
  agent: t('Working files and backup index'), archives: t('Archived logs'), quarantine: t('Quarantined files'), engine: t('Settings of the sites'),
  updates: t('Navirack updates'), services: t('Settings of the applications'), proxy: t('Web entrance'), 'mail-work': t('Mailbox imports and backups'),
};

/**
 * The report in groups, the largest first; each group with its largest lines. `leftover` is the room of the volumes of
 * sites and applications that no longer exist: the owner decides about them on the cleaning page.
 */
export async function diskGroups(q: Queryable, report: StoredReport): Promise<{ groups: DiskGroup[]; leftover: number }> {
  const items = PARTS.flatMap((p) => report.parts[p].items);
  const names = await namesOf(q, items);
  const isLeftover = (i: DiskItem) => i.type === 'volume' && !!i.env && !i.inUse && !names.env.has(i.env) && !(i.svc && names.svc.has(i.svc));
  const line = (i: DiskItem): DiskLine => {
    const known: Known | undefined = (i.type === 'database' ? names.db.get(i.name) : i.svc ? names.svc.get(i.svc) : i.env ? names.env.get(i.env) : undefined)
      ?? (i.type !== 'path' && names.isPrivate(i.name) ? { label: t('Site of a private customer'), href: null } : undefined);
    const base = { href: known?.href ?? null, bytes: i.bytes };
    // The name of an image, a volume or a container carries the name of the site: hidden with it.
    const technical = known && !known.href ? null : i.name;
    switch (i.type) {
      case 'image': return { ...base, label: known ? t('Version of {site}', { site: known.label }) : i.name, detail: [known && technical, i.inUse ? t('in use') : t('not running')].filter(Boolean).join(' · ') };
      case 'image-shared': return { ...base, label: t('Parts shared by several images'), detail: null };
      case 'build-cache': return { ...base, label: i.name === 'default' ? t('Docker build cache') : t('Build cache of the sites'), detail: null };
      case 'log': return { ...base, label: known?.label ?? i.name, detail: t('container log') };
      case 'container': return { ...base, label: known?.label ?? i.name, detail: t('files written in the container') };
      case 'database': return { ...base, label: known?.label ?? i.name, detail: technical && known ? technical : null };
      case 'swap': return { ...base, label: t('Swap memory'), detail: i.name };
      case 'path': return { ...base, label: (i.role && FOLDERS[i.role]) || i.name, detail: i.role ? i.name : null };
      default: return { ...base, label: known?.label ?? i.name, detail: known ? technical : isLeftover(i) ? t('belongs to no site any more') : null };
    }
  };
  const groups = new Map<DiskGroupKey, DiskLine[]>();
  for (const i of items) {
    const k = groupOf(i);
    groups.set(k, [...(groups.get(k) ?? []), line(i)]);
  }
  // What no part explains: files deleted but still open, room the file system keeps for itself, a measure cut short.
  const counted = new Map<string, number>();
  for (const i of items) counted.set(i.disk, (counted.get(i.disk) ?? 0) + i.bytes);
  const rest = report.parts.quick.disks.reduce((n, d) => n + Math.max(0, d.used - (counted.get(d.path) ?? 0)), 0);
  if (rest > 0) groups.set('rest', [{ label: '', detail: null, href: null, bytes: rest }]);
  const list = [...groups].map(([key, lines]): DiskGroup => {
    lines.sort((a, b) => b.bytes - a.bytes);
    const kept = key === 'rest' ? [] : lines.filter((l, n) => n < LINES && (n === 0 || l.bytes >= TINY));
    const left = key === 'rest' ? [] : lines.slice(kept.length);
    const leftBytes = left.reduce((n, l) => n + l.bytes, 0);
    return { key, bytes: lines.reduce((n, l) => n + l.bytes, 0), items: kept, more: leftBytes >= TINY ? { count: left.length, bytes: leftBytes } : null };
  }).sort((a, b) => b.bytes - a.bytes);
  return { groups: list, leftover: items.filter(isLeftover).reduce((n, i) => n + i.bytes, 0) };
}

export async function diskPage(ctx: Ctx, s: ServerRef) {
  const online = s.is_local || ctx.hub.online(s.id);
  let disks: DiskSpace[] = [], error: string | null = null;
  if (!online) error = t("This server's agent is not connected");
  else {
    try { disks = (await measure(agentOfServer(ctx, s), 'disks')).disks; } catch (e) {
      const msg = (e as Error).message;
      error = /unknown method/.test(msg) ? t("This server's agent is too old for this page: update it first") : msg;
    }
  }
  const report = await readReport(ctx.db, s.id);
  const ops = (await ctx.db.query(
    `SELECT id, kind, status, error, payload->'result' AS result, finished_at FROM operations
      WHERE kind IN ('disk-analysis','disk-clean') AND (payload->>'serverId')::int=$1 ORDER BY id DESC LIMIT 10`, [s.id])).rows;
  const last = (kind: string) => ops.find((o: any) => o.kind === kind) ?? null;
  const cleanable = report?.parts.quick.cleanable ?? [];
  return {
    online, error, disks,
    report: report && { at: report.at, ...await diskGroups(ctx.db, report), missed: PARTS.reduce((n, p) => n + report.parts[p].missed.length, 0) },
    cleanable: CLEAN_KEYS.map((k) => cleanable.find((c) => c.key === k)).filter((c) => !!c && c.bytes > 0),
    analysis: last('disk-analysis'), clean: last('disk-clean'),
  };
}
