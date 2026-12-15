import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';
import type { Detection, WpComponent } from '../agent.js';
import { envRecipients, queueMail } from './mail.js';
import { t } from '../lib/i18n.js';

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

export interface Vuln {
  id: string; source: string; title: string; type: 'core' | 'plugin' | 'theme'; slug: string;
  affected_from: string | null; affected_to: string; to_inclusive: boolean; patched_in: string | null;
  cvss: number | null; kev: boolean; unauthenticated: boolean;
}

export function isAffected(v: Pick<Vuln, 'affected_from' | 'affected_to' | 'to_inclusive'>, version: string): boolean {
  if (v.affected_from && v.affected_from !== '*' && compareVersions(version, v.affected_from) < 0) return false;
  if (v.affected_to === '*') return true;
  const c = compareVersions(version, v.affected_to);
  return v.to_inclusive ? c <= 0 : c < 0;
}

/** Priority rules of conception/correctifs-automatiques-vulnerabilites.md §4. */
export function priorityOf(v: Pick<Vuln, 'cvss' | 'kev' | 'unauthenticated'>, ctxInfo: { active: boolean; ecommerce: boolean }): 'P0' | 'P1' | 'P2' | 'P3' {
  const order = ['P0', 'P1', 'P2', 'P3'] as const;
  const cvss = v.cvss ?? 0;
  let p = v.kev || (cvss >= 9 && v.unauthenticated) ? 0 : cvss >= 9 ? 1 : cvss >= 7 ? 2 : 3;
  if (!ctxInfo.active && !v.kev) p = Math.min(3, p + 1);         // inactive component: less urgent (actively exploited stays P0)
  if (ctxInfo.ecommerce && p === 2) p = 1;                        // shops: high becomes critical
  return order[p];
}

// ---------------------------------------------------------------------------
// Wordfence Intelligence v3 feed → normalized rows
// ---------------------------------------------------------------------------
export function normalizeWordfence(feed: Record<string, any>): Vuln[] {
  const out: Vuln[] = [];
  for (const [key, v] of Object.entries(feed ?? {})) {
    const text = `${v.title ?? ''} ${v.description ?? ''}`.toLowerCase();
    const unauthenticated = /unauthenticated|non authentifi/.test(text);
    for (const sw of v.software ?? []) {
      const patched = Array.isArray(sw.patched_versions) && sw.patched_versions.length ? [...sw.patched_versions].sort(compareVersions).pop() : null;
      for (const r of Object.values<any>(sw.affected_versions ?? {})) {
        out.push({
          id: `${v.id ?? key}:${sw.slug}:${r.to_version}`, source: 'wordfence', title: v.title ?? t('Vulnerability'),
          type: sw.type, slug: sw.slug, affected_from: r.from_version ?? null, affected_to: r.to_version ?? '*',
          to_inclusive: r.to_inclusive !== false, patched_in: patched, cvss: v.cvss?.score ?? null,
          kev: false, unauthenticated,
        });
      }
    }
  }
  return out;
}

export async function storeVulns(q: Queryable, vulns: Vuln[], kevCves: Set<string> = new Set()) {
  for (const v of vulns) {
    await q.query(
      `INSERT INTO vulnerabilities (id, source, title, type, slug, affected_from, affected_to, to_inclusive, patched_in, cvss, kev, unauthenticated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title, patched_in=EXCLUDED.patched_in, cvss=EXCLUDED.cvss, kev=EXCLUDED.kev`,
      [v.id, v.source, v.title, v.type, v.slug, v.affected_from, v.affected_to, v.to_inclusive, v.patched_in, v.cvss, v.kev || kevCves.has(v.id), v.unauthenticated]);
  }
}

// ---------------------------------------------------------------------------
// Inventory + matching
// ---------------------------------------------------------------------------
export async function refreshInventory(ctx: Ctx, env: { id: number; slug: string }) {
  const comps = await ctx.agent.wpInventory(env.slug);
  await ctx.db.tx(async (q) => {
    await q.query(`DELETE FROM wp_components WHERE environment_id=$1`, [env.id]);
    for (const c of comps) {
      await q.query(`INSERT INTO wp_components (environment_id, type, slug, version, active, premium) VALUES ($1,$2,$3,$4,$5,$6)`,
        [env.id, c.type, c.slug, c.version, c.active, c.premium ?? false]);
    }
  });
  return comps;
}

/** Matches every inventoried component against the feed; opens/closes findings. Returns newly opened findings. */
export async function matchFindings(ctx: Ctx, envIds?: number[]) {
  const comps = (await ctx.db.query(
    `SELECT w.*, s.client_id, e.slug AS env_slug FROM wp_components w JOIN environments e ON e.id=w.environment_id JOIN sites s ON s.id=e.site_id
      ${envIds ? 'WHERE w.environment_id = ANY($1::int[])' : ''}`, envIds ? [envIds] : [])).rows;
  const ecommerce = new Set(comps.filter((c) => c.type === 'plugin' && c.slug === 'woocommerce' && c.active).map((c) => c.environment_id));
  const opened: any[] = [];
  const stillAffected = new Set<string>();
  for (const c of comps) {
    const vulns = (await ctx.db.query(`SELECT * FROM vulnerabilities WHERE type=$1 AND slug=$2`, [c.type, c.slug])).rows;
    for (const v of vulns) {
      if (!isAffected(v, c.version)) continue;
      const prio = priorityOf({ cvss: v.cvss == null ? null : Number(v.cvss), kev: v.kev, unauthenticated: v.unauthenticated }, { active: c.active, ecommerce: ecommerce.has(c.environment_id) });
      stillAffected.add(`${c.environment_id}|${v.id}`);
      const r = await ctx.db.query(
        `INSERT INTO findings (environment_id, kind, ref, priority, title, component, installed_version, fixed_version, details)
         VALUES ($1,'vulnerability',$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (environment_id, kind, ref) DO UPDATE SET priority=EXCLUDED.priority, installed_version=EXCLUDED.installed_version, fixed_version=EXCLUDED.fixed_version
         RETURNING *, (xmax = 0) AS inserted`,
        [c.environment_id, v.id, prio, v.title, `${c.type}:${c.slug}`, c.version, v.patched_in,
          JSON.stringify({ cvss: v.cvss, kev: v.kev, active: c.active, premium: c.premium, source: v.source })]);
      if (r.rows[0].inserted) opened.push({ ...r.rows[0], client_id: c.client_id, env_slug: c.env_slug });
    }
  }
  // Findings whose component was updated (or removed) are closed automatically.
  const open = (await ctx.db.query(`SELECT id, environment_id, ref FROM findings WHERE kind='vulnerability' AND status IN ('open','fixing') ${envIds ? 'AND environment_id = ANY($1::int[])' : ''}`, envIds ? [envIds] : [])).rows;
  for (const f of open) {
    if (!stillAffected.has(`${f.environment_id}|${f.ref}`)) await ctx.db.query(`UPDATE findings SET status='fixed', resolved_at=now() WHERE id=$1`, [f.id]);
  }
  return opened;
}

/** Grouped digest: one mail per client for new P0/P1 findings, whatever the number of sites (run every few minutes). */
export async function notifyFindings(ctx: Ctx) {
  const rows = (await ctx.db.query(
    `SELECT f.*, e.slug AS env_slug, s.client_id FROM findings f JOIN environments e ON e.id=f.environment_id JOIN sites s ON s.id=e.site_id
      WHERE f.notified_at IS NULL AND f.status IN ('open','fixing') AND f.priority IN ('P0','P1') AND f.kind='vulnerability' ORDER BY f.priority, f.id`)).rows;
  const byClient = new Map<number, any[]>();
  for (const f of rows) byClient.set(f.client_id, [...(byClient.get(f.client_id) ?? []), f]);
  for (const [clientId, list] of byClient) {
    for (const to of await envRecipients(ctx.db, clientId)) {
      await queueMail(ctx.db, to, 'security.alert', { count: new Set(list.map((f) => f.environment_id)).size,
        summary: list.map((f) => `${f.priority} — ${f.env_slug} : ${f.title} (${f.component} ${f.installed_version}${f.fixed_version ? ` → corrigé en ${f.fixed_version}` : ''})`).join('\n'),
        link: `${ctx.cfg.publicUrl}/security` });
    }
  }
  if (rows.length) await ctx.db.query(`UPDATE findings SET notified_at=now() WHERE id = ANY($1::int[])`, [rows.map((r) => r.id)]);
  return rows.length;
}

// ---------------------------------------------------------------------------
// Fix: backup → minimal patched version → health check → rollback on failure
// ---------------------------------------------------------------------------
export async function fixFinding(ctx: Ctx, findingId: number, by: number | null) {
  const f = (await ctx.db.query(`SELECT f.*, e.slug, e.orchestrator_ref, s.client_id FROM findings f JOIN environments e ON e.id=f.environment_id JOIN sites s ON s.id=e.site_id WHERE f.id=$1`, [findingId])).rows[0];
  if (!f || !['open', 'fixing'].includes(f.status)) return { ok: false, reason: t('already handled') };
  if (!f.fixed_version) return { ok: false, reason: t('no fix published: apply a temporary protection (WAF)') };
  const [type, slug] = String(f.component).split(':');
  if (f.details?.premium) return { ok: false, reason: t('premium plugin: update through a licence archive required') };
  await ctx.db.query(`UPDATE findings SET status='fixing' WHERE id=$1`, [f.id]);
  const backup = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, created_by, status) VALUES ($1,'pre-change',$2,$3,'running') RETURNING id`,
    [f.environment_id, t('Before fix {component} {fixed_version}', { component: f.component, fixed_version: f.fixed_version }), by])).rows[0];
  try {
    const snap = await ctx.agent.backup(f.slug, null);
    await ctx.db.query(`UPDATE backups SET status='succeeded', snapshot_ref=$2, size_bytes=$3, finished_at=now(), retain_until=now() + interval '14 days' WHERE id=$1`, [backup.id, snap.snapshotRef, snap.sizeBytes]);
    await ctx.agent.wpUpdate(f.slug, type as WpComponent['type'], slug, f.fixed_version);
    const healthy = f.orchestrator_ref ? (await ctx.orch.status(f.orchestrator_ref)) === 'running' && (await ctx.agent.healthCheck(f.slug)) : await ctx.agent.healthCheck(f.slug);
    if (!healthy) {
      await ctx.agent.restore(f.slug, snap.snapshotRef, null);
      await ctx.db.query(`UPDATE findings SET status='open', details = details || '{"last_fix":"rolled_back"}' WHERE id=$1`, [f.id]);
      await audit(ctx.db, { actorId: by, clientId: f.client_id, environmentId: f.environment_id, action: 'security.fix_rolled_back', details: { finding: f.id, component: f.component } });
      return { ok: false, reason: t('health check failed: back to the previous state') };
    }
    await refreshInventory(ctx, { id: f.environment_id, slug: f.slug });
    await matchFindings(ctx, [f.environment_id]);
    await audit(ctx.db, { actorId: by, clientId: f.client_id, environmentId: f.environment_id, action: 'security.fixed', details: { finding: f.id, component: f.component, to: f.fixed_version } });
    ctx.bus.publish({ type: 'environment.updated', clientId: f.client_id, environmentId: f.environment_id });
    return { ok: true };
  } catch (e) {
    await ctx.db.query(`UPDATE findings SET status='open' WHERE id=$1`, [f.id]);
    await ctx.db.query(`UPDATE backups SET status='failed', finished_at=now(), note=note || ' — ' || $2 WHERE id=$1 AND status='running'`, [backup.id, (e as Error).message]);
    return { ok: false, reason: (e as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Malware scan + classification + quarantine (conception/nettoyage-malware.md)
// ---------------------------------------------------------------------------
export type FileClass = 'core' | 'official' | 'premium' | 'intruder' | 'custom' | 'sensitive' | 'media';
export function classifyFile(path: string, opts: { coreChecksumMismatch?: boolean; officialPlugin?: boolean; premium?: boolean } = {}): FileClass {
  path = path.replace(/^\/+/, ''); // the agent gives paths from the site root ("/wp-content/…")
  if (/(^|\/)(wp-config\.php|\.htaccess|\.user\.ini)$/.test(path)) return 'sensitive';
  if (/^wp-content\/uploads\//.test(path)) return /\.(php\d?|phtml|phar)$/i.test(path) ? 'intruder' : 'media';
  if (/^(wp-admin|wp-includes)\//.test(path) || /^wp-[a-z-]+\.php$/.test(path)) return 'core';
  if (/^wp-content\/(plugins|themes)\//.test(path)) return opts.premium ? 'premium' : opts.officialPlugin ? 'official' : 'custom';
  return 'custom';
}

/** Runs a scan of one site. Safe actions are automatic (core repair, intruder quarantine); everything else waits for a human. */
export async function runMalwareScan(ctx: Ctx, env: { id: number; slug: string; client_id: number }, by: number | null) {
  return handleDetections(ctx, env, await ctx.agent.scanMalware(env.slug), by);
}

/** Acts on the detections of one site (from a site scan or a server scan). */
export async function handleDetections(ctx: Ctx, env: { id: number; slug: string; client_id: number }, detections: Detection[], by: number | null) {
  const inventory = (await ctx.db.query(`SELECT type, slug, premium FROM wp_components WHERE environment_id=$1`, [env.id])).rows;
  const premium = new Set(inventory.filter((c) => c.premium).map((c) => c.slug));
  const official = new Set(inventory.filter((c) => !c.premium && c.type !== 'core').map((c) => c.slug));
  const result = { detected: detections.length, quarantined: 0, repaired: 0, needsReview: 0 };
  if (!detections.length) {
    await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'security.scan_clean' });
    return result;
  }
  // Evidence snapshot first (never purged while the incident is open).
  const snap = await ctx.agent.backup(env.slug, null);
  await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, size_bytes, note, created_by, finished_at) VALUES ($1,'evidence','succeeded',$2,$3,'Preuve avant nettoyage',$4, now())`,
    [env.id, snap.snapshotRef, snap.sizeBytes, by]);
  let repairedCore = false;
  for (const d of detections) {
    const compSlug = /^\/?wp-content\/(?:plugins|themes)\/([^/]+)/.exec(d.path)?.[1];
    const cls = classifyFile(d.path, { premium: !!compSlug && premium.has(compSlug), officialPlugin: !!compSlug && official.has(compSlug) });
    const ref = `${d.path}:${d.sha256.slice(0, 12)}`;
    const f = (await ctx.db.query(
      `INSERT INTO findings (environment_id, kind, ref, priority, title, component, details) VALUES ($1,'malware',$2,'P0',$3,$4,$5)
       ON CONFLICT (environment_id, kind, ref) DO UPDATE SET status = CASE WHEN findings.status IN ('fixed','quarantined') THEN 'open' ELSE findings.status END RETURNING *`,
      [env.id, ref, `${d.signature} — ${d.path}`, cls, JSON.stringify({ path: d.path, sha256: d.sha256, signature: d.signature, class: cls })])).rows[0];
    if (cls === 'intruder') {
      const storage = await ctx.agent.quarantine(env.slug, d.path);
      await ctx.db.query(`INSERT INTO quarantine (environment_id, finding_id, original_path, sha256, signature, file_class, storage_ref) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [env.id, f.id, d.path, d.sha256, d.signature, cls, storage]);
      await ctx.db.query(`UPDATE findings SET status='quarantined', resolved_at=now() WHERE id=$1`, [f.id]);
      result.quarantined++;
    } else if (cls === 'core') {
      if (!repairedCore) { await ctx.agent.wpRepairCore(env.slug); repairedCore = true; }
      await ctx.db.query(`UPDATE findings SET status='fixed', resolved_at=now(), details = details || '{"action":"core_reinstalled"}' WHERE id=$1`, [f.id]);
      result.repaired++;
    } else if (cls === 'official' && compSlug) {
      const comp = (await ctx.db.query(`SELECT * FROM wp_components WHERE environment_id=$1 AND slug=$2`, [env.id, compSlug])).rows[0];
      await ctx.agent.wpUpdate(env.slug, comp.type, compSlug, comp.version); // same version, forced reinstall
      await ctx.db.query(`UPDATE findings SET status='fixed', resolved_at=now(), details = details || '{"action":"reinstalled_same_version"}' WHERE id=$1`, [f.id]);
      result.repaired++;
    } else {
      result.needsReview++; // custom, sensitive, premium, media: human validation (surgical removal), never deleted
    }
  }
  await audit(ctx.db, { actorId: by, clientId: env.client_id, environmentId: env.id, action: 'security.scan_infected', details: result });
  for (const to of await envRecipients(ctx.db, env.client_id)) {
    await queueMail(ctx.db, to, 'security.alert', { count: 1, summary: t('{slug}: {detected} suspicious file(s): {quarantined} quarantined, {repaired} repaired, {needsReview} to approve.', { slug: env.slug, detected: result.detected, quarantined: result.quarantined, repaired: result.repaired, needsReview: result.needsReview }), link: `${ctx.cfg.publicUrl}/environments/${env.id}/security` });
  }
  ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
  return result;
}

// ---------------------------------------------------------------------------
// Server scan: every site, one ClamAV run per server (signatures loaded once, not once per site)
// ---------------------------------------------------------------------------
export interface ServerScanResult {
  sites: number; detected: number; quarantined: number; repaired: number; needsReview: number;
  infected: { environmentId: number; slug: string; detected: number }[];
  skipped: { slug: string; reason: string }[];
  errors: { server: string; error: string }[];
}

/** Scans every deployed site (or those of one server): inventory and known flaws for PHP sites, then malware. */
export async function runServerScan(ctx: Ctx, by: number | null, opts: { serverId?: number | null } = {}): Promise<ServerScanResult> {
  const envs = (await ctx.db.query(
    `SELECT e.id, e.slug, e.server_id, s.client_id, s.runtime_pack, COALESCE(sv.name, 'local') AS server_name
       FROM environments e JOIN sites s ON s.id=e.site_id LEFT JOIN servers sv ON sv.id=e.server_id
      WHERE e.orchestrator_ref IS NOT NULL AND e.status IN ('running','stopped','sleeping') AND ($1::int IS NULL OR e.server_id = $1)
      ORDER BY e.server_id NULLS FIRST, e.id`, [opts.serverId ?? null])).rows;
  const res: ServerScanResult = { sites: 0, detected: 0, quarantined: 0, repaired: 0, needsReview: 0, infected: [], skipped: [], errors: [] };
  const byServer = new Map<string, any[]>();
  for (const e of envs) byServer.set(String(e.server_id ?? 'local'), [...(byServer.get(String(e.server_id ?? 'local')) ?? []), e]);
  for (const list of byServer.values()) {
    let report;
    try {
      report = await ctx.agent.scanMalwareMany(list.map((e) => e.slug));
    } catch (e) {
      res.errors.push({ server: list[0].server_name, error: (e as Error).message });
      continue;
    }
    for (const [slug, reason] of Object.entries(report.skipped ?? {})) res.skipped.push({ slug, reason });
    for (const env of list) {
      const found = report.detections?.[env.slug];
      if (!found) continue;
      res.sites++;
      try {
        if (env.runtime_pack === 'php') { await refreshInventory(ctx, env); await matchFindings(ctx, [env.id]); }
      } catch { /* inventory is best effort (WordPress absent or unreachable); the malware result still counts */ }
      const r = await handleDetections(ctx, env, found, by);
      res.detected += r.detected; res.quarantined += r.quarantined; res.repaired += r.repaired; res.needsReview += r.needsReview;
      if (r.detected) res.infected.push({ environmentId: env.id, slug: env.slug, detected: r.detected });
      await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1, now()) ON CONFLICT (job) DO UPDATE SET last_run=now()`, [`scan:${env.id}`]);
    }
  }
  await audit(ctx.db, { actorId: by, action: 'security.server_scan', details: { ...res } });
  if (envs.length && byServer.size === res.errors.length) throw new Error(res.errors.map((e) => `${e.server} : ${e.error}`).join(' ; '));
  return res;
}
