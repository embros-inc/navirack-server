/** Server dashboard for staff: host resources, panel internals (database, queue, outbox, scheduler) and connected services. */
import { auditChanges } from '../lib/audit-diff.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { APP_VERSION, SCHEMA_VERSION } from '../db/index.js';
import { audit, HttpError } from '../lib/core.js';
import { getResources, RESOURCE_DEFAULTS, saveResources } from '../lib/resources.js';
import { dnsSummary, HostAgent } from '../agent-host.js';
import { t } from '../lib/i18n.js';
import { cloudLinkState } from '../services/cloud-link.js';
import { servedNames } from '../services/served-names.js';
import { clearMailQueue, directReady, directSender, directSettings, lastDirectCheck, publishSendingDns, queueSummary, runDirectCheck, saveDirect, unchooseDirect } from '../services/mail-direct.js';
import { clearRelay, forgetRelayCache, RELAY_PRESETS, relayView, resolveRelay, savedRelay, saveRelay, sendTestMail, serverOverride } from '../services/mail-relay.js';
import { z } from 'zod';
import { dnsZoneOf } from './dns.js';
import { getHealthThresholds, HEALTH_KEY, healthChecks, healthSchema } from '../services/monitoring.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const startedAt = Date.now();

export function registerServer(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  app.get('/api/server', async (req) => {
    requireStaff(me(req));
    const startedAt0 = Date.now();
    await db.query('SELECT 1');
    const dbMs = Date.now() - startedAt0;
    let disk: { total_gb: number; free_gb: number } | null = null;
    try {
      const s = await statfs(process.env.NAVIRACK_DATA_PATH ?? '/');
      disk = { total_gb: Math.round((s.blocks * s.bsize) / 1e9), free_gb: Math.round((s.bavail * s.bsize) / 1e9) };
    } catch { /* not available on this platform */ }
    const one = async (sql: string) => (await db.query(sql)).rows[0];
    const queue = await one(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='running')::int AS running,
                                    count(*) FILTER (WHERE status='failed' AND created_at > now() - interval '24 hours')::int AS failed_24h,
                                    EXTRACT(EPOCH FROM now() - min(created_at) FILTER (WHERE status='queued'))::int AS oldest_queued_s FROM operations`);
    const outbox = await one(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='failed')::int AS failed FROM mail_outbox`);
    const scheduler = (await db.query(`SELECT job, last_run FROM scheduler_runs WHERE job NOT LIKE '%:%' ORDER BY job`)).rows;
    const counts = await one(`SELECT (SELECT count(*)::int FROM clients) AS clients, (SELECT count(*)::int FROM sites) AS sites,
                                     (SELECT count(*)::int FROM environments) AS environments, (SELECT count(*)::int FROM environments WHERE status='running') AS running,
                                     (SELECT count(*)::int FROM mailboxes) AS mailboxes, pg_database_size(current_database())::bigint AS db_bytes`);
    const [orch, mail] = await Promise.all([ctx.orch.ping().catch((e) => ({ ok: false, detail: (e as Error).message })), ctx.mailServer.ping().catch((e) => ({ ok: false, detail: (e as Error).message }))]);
    const system = await ctx.agent.systemStatus().catch(() => null);
    const relay = await resolveRelay(db, ctx.cfg);
    const agentState = ctx.agent instanceof HostAgent
      ? await ctx.agent.health().then((h) => ({ ok: true, detail: `navirack-agent ${h.version}` })).catch((e: Error) => ({ ok: false, detail: e.message }))
      : { ok: true, detail: t('simulation (agent not installed)') };
    const dns = ctx.agent instanceof HostAgent ? dnsSummary(await ctx.agent.hostInfo().catch(() => null)) : null;
    const mem = process.memoryUsage();
    return {
      host: { hostname: os.hostname(), cpus: os.cpus().length, load: os.loadavg().map((x) => Math.round(x * 100) / 100), mem_total_mb: Math.round(os.totalmem() / 1048576),
        mem_free_mb: Math.round(os.freemem() / 1048576), uptime_h: Math.round(os.uptime() / 3600), disk },
      panel: { version: APP_VERSION, schema: SCHEMA_VERSION, node: process.version, uptime_min: Math.round((Date.now() - startedAt) / 60000), rss_mb: Math.round(mem.rss / 1048576), heap_mb: Math.round(mem.heapUsed / 1048576) },
      database: { ok: true, latency_ms: dbMs, size_mb: Math.round(Number(counts.db_bytes) / 1048576) },
      queue, outbox, scheduler, system,
      services: [
        { name: t('Deploy engine'), driver: ctx.orch.name, ...orch },
        { name: 'Agent serveur', driver: ctx.agent.name, ...agentState },
        ...(dns ? [{ name: t('DNS servers'), driver: 'dns', ...dns }] : []),
        { name: t('Mail server'), driver: ctx.mailServer.name, ...mail },
        relay.relay
          ? { name: t('Panel e-mail sending'), driver: 'smtp', ok: Number(outbox.failed) === 0, detail: t('{host} · {failed} failure(s)', { host: relay.relay.host, failed: outbox.failed }) }
          : relay.source === 'direct' ? { name: t('Panel e-mail sending'), driver: 'direct', ...(await directHealth()) }
          : { name: t('Panel e-mail sending'), driver: 'journal', ok: false, detail: t('No SMTP relay: e-mails are only written to the log (Settings > E-mail)') },
      ],
      counts: { clients: counts.clients, sites: counts.sites, environments: counts.environments, running: counts.running, mailboxes: counts.mailboxes },
    };
  });

  // Resources: how hard the panel works in the background (worker pace, heavy jobs at once, periodic jobs).
  app.get('/api/server/resources', async (req) => {
    requireStaff(me(req));
    return { settings: await getResources(db), defaults: RESOURCE_DEFAULTS };
  });
  app.put('/api/server/resources', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const before = await getResources(db);
    const settings = await saveResources(db, req.body);
    const changed = Object.fromEntries(Object.entries(settings).filter(([k, v]) => (before as any)[k] !== v));
    if (Object.keys(changed).length) await audit(db, { actorId: a.id, ip: a.ip, action: 'server.resources_updated', details: { ...changed, ...auditChanges(before, settings) } });
    return { settings, defaults: RESOURCE_DEFAULTS };
  });
  // Health monitor: each check against its threshold (with the disk trend), and the thresholds themselves.
  app.get('/api/server/health', async (req) => {
    requireStaff(me(req));
    const thresholds = await getHealthThresholds(db);
    return { thresholds, checks: await healthChecks(ctx, new Date(), thresholds) };
  });
  app.put('/api/server/health', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const body = (req.body ?? {}) as Record<string, unknown>;
    // zod fills the defaults of missing keys: keep only the keys sent, so a partial change leaves the others alone.
    const b = Object.fromEntries(Object.entries(healthSchema.partial().strict().parse(body)).filter(([k]) => k in body));
    const thresholds = { ...(await getHealthThresholds(db)), ...b };
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [HEALTH_KEY, JSON.stringify(thresholds)]);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.health_thresholds_updated', details: b });
    return { thresholds, checks: await healthChecks(ctx, new Date(), thresholds) };
  });
  // E-mail: the global SMTP relay (Settings > E-mail), used by the panel and by every server's sites...
  // What the owner still has to do before the panel is complete: shown on every page until it is done.
  app.get('/api/server/todo', async (req) => {
    requireSuperadmin(me(req));
    const way = await resolveRelay(db, ctx.cfg);
    if (way.source !== 'direct') return { items: way.relay ? [] : ['smtp'] };
    const { reason } = await directReady(db, ctx.cfg);
    if (reason) return { items: [reason === 'port' ? 'mail_port' : 'mail_sender'] };
    const check = await lastDirectCheck(db);
    return { items: check?.dns && !check.dns.ready ? ['mail_dns'] : [] };
  });

  /** The server sending by itself: its state in one line. */
  const directHealth = async () => {
    const [{ ok, reason }, n] = [await directReady(db, ctx.cfg), await queueSummary(db)];
    const detail = reason === 'port' ? t('Port 25 is closed by the hosting provider: no e-mail leaves (Settings > E-mail)')
      : reason === 'sender' ? t('No sender address: give the panel a domain name (Settings > E-mail)')
      : t('Sent by this server · {sent} delivered, {queued} waiting, {failed} refused in 7 days', { sent: n.sent, queued: n.queued, failed: n.failed });
    return { ok, detail };
  };
  const directView = async (a: Actor) => {
    const settings = await directSettings(db), check = await lastDirectCheck(db);
    return { settings, sender: directSender(ctx.cfg, settings), check, queue: await queueSummary(db),
      can_publish: !!check?.dns && !check.dns.ready && a.role === 'superadmin' && !!(await dnsZoneOf(ctx, a, check.dns.domain)) };
  };
  const globalView = async (a: Actor) => ({ relay: relayView(await resolveRelay(db, ctx.cfg)), saved: await savedRelay(db, ctx.cfg), direct: await directView(a), presets: RELAY_PRESETS });
  const testBody = z.object({ to: z.string().trim().email().max(320) });
  app.get('/api/settings/mail', async (req) => { const a = me(req); requireStaff(a); return globalView(a); });
  // The server sends by itself: its settings. Saving them chooses this way; a saved relay is kept for later.
  app.put('/api/settings/mail/direct', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const before = { ...await directSettings(db), source: (await resolveRelay(db, ctx.cfg)).source };
    const s = await saveDirect(db, req.body);
    forgetRelayCache();
    await runDirectCheck(db, ctx.cfg, ctx.dns.target);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'settings.mail_direct', details: auditChanges(before, { ...s, source: 'direct' }) });
    return globalView(a);
  });
  // Back to the relay kept aside.
  app.post('/api/settings/mail/use-relay', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const saved = await savedRelay(db, ctx.cfg);
    if (!saved) throw new HttpError(409, t('No relay configured'));
    await unchooseDirect(db); forgetRelayCache();
    await audit(db, { actorId: a.id, ip: a.ip, action: 'settings.mail_updated', details: { host: saved.host } });
    return globalView(a);
  });
  // A site that fills the queue: what it has waiting is forgotten (its sending mode is on its E-mails page).
  app.post('/api/settings/mail/direct/clear-queue', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { environment_id } = z.object({ environment_id: z.number().int().positive() }).parse(req.body);
    const removed = await clearMailQueue(db, environment_id);
    await audit(db, { actorId: a.id, ip: a.ip, environmentId: environment_id, action: 'mail.queue_cleared', details: { removed } });
    return globalView(a);
  });
  app.post('/api/settings/mail/direct/check', async (req) => {
    const a = me(req); requireSuperadmin(a);
    await runDirectCheck(db, ctx.cfg, ctx.dns.target);
    return globalView(a);
  });
  app.post('/api/settings/mail/direct/publish-dns', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { dns, ip } = await runDirectCheck(db, ctx.cfg, ctx.dns.target);
    const zone = dns && ip ? await dnsZoneOf(ctx, a, dns.domain) : null;
    if (!dns || !ip || !zone) throw new HttpError(409, t('This domain is not managed in the panel: publish the records at its DNS provider'));
    const published = await publishSendingDns(zone.provider, zone.zone, dns, ip, await servedNames(db, ctx.cfg.publicUrl, zone.clientId)).catch((e) => { throw e instanceof HttpError ? e : new HttpError(502, (e as Error).message); });
    await runDirectCheck(db, ctx.cfg, ctx.dns.target);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'settings.mail_dns_published', details: { domain: dns.domain, records: published } });
    return globalView(a);
  });
  app.put('/api/settings/mail', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const prevRelay = relayView(await resolveRelay(db, ctx.cfg));
    const r = await saveRelay(db, ctx.cfg, req.body);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'settings.mail_updated', details: { host: r.host, port: r.port, security: r.security, username: r.username, from: r.from,
      ...auditChanges(prevRelay, { ...prevRelay, host: r.host, port: r.port, security: r.security, username: r.username, from: r.from }, ['host', 'port', 'security', 'username', 'from']) } });
    return globalView(a);
  });
  app.delete('/api/settings/mail', async (req) => {
    const a = me(req); requireSuperadmin(a);
    await clearRelay(db);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'settings.mail_removed', details: {} });
    return globalView(a);
  });
  app.post('/api/settings/mail/test', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { to } = testBody.parse(req.body ?? {});
    const r = await sendTestMail(db, ctx.cfg, to);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'settings.mail_tested', details: { to, ok: r.ok } });
    return r;
  });

  // ...unless a server has its own (optional override, for the sites placed on that server).
  const serverOf = async (req: FastifyRequest) => {
    const sid = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const s = (await db.query(`SELECT id, name FROM servers WHERE id=$1`, [sid])).rows[0];
    if (!s) throw new HttpError(404, t('Server not found'));
    return s as { id: number; name: string };
  };
  const serverView = async (sid: number) => ({
    override: await serverOverride(db, ctx.cfg, sid),
    global: relayView(await resolveRelay(db, ctx.cfg)),
    presets: RELAY_PRESETS,
  });
  app.get('/api/servers/:id/mail-relay', async (req) => { requireStaff(me(req)); return serverView((await serverOf(req)).id); });
  app.put('/api/servers/:id/mail-relay', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const s = await serverOf(req);
    const r = await saveRelay(db, ctx.cfg, req.body, { serverId: s.id });
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.mail_relay_updated', details: { server: s.name, host: r.host, port: r.port, security: r.security, username: r.username, from: r.from } });
    return serverView(s.id);
  });
  app.delete('/api/servers/:id/mail-relay', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const s = await serverOf(req);
    await clearRelay(db, { serverId: s.id });
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.mail_relay_removed', details: { server: s.name } });
    return serverView(s.id);
  });
  app.post('/api/servers/:id/mail-relay/test', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const s = await serverOf(req);
    const { to } = testBody.parse(req.body ?? {});
    const r = await sendTestMail(db, ctx.cfg, to, s.id);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.mail_relay_tested', details: { server: s.name, to, ok: r.ok } });
    return r;
  });
  // Link to Navirack Cloud (heartbeat state and the last orders received), for the administrators.
  app.get('/api/server/cloud-link', async (req) => {
    requireStaff(me(req));
    return cloudLinkState;
  });

  // History of host resources: 24 h in 5-minute steps (from minute samples), 7 or 30 days hourly.
  app.get('/api/server/metrics', async (req) => {
    requireStaff(me(req));
    const range = ((req.query as any).range ?? '24h') as string;
    if (range === '24h') {
      return { range, step: '5 min', points: (await db.query(
        `SELECT to_timestamp(floor(extract(epoch FROM at) / 300) * 300) AS t, round(avg(cpu_pct)::numeric, 1)::float AS cpu, round(max(cpu_pct)::numeric, 1)::float AS cpu_max,
                max(load1) AS load, avg(mem_used_mb)::int AS mem, max(mem_total_mb) AS mem_total, max(disk_used_gb) AS disk, max(disk_total_gb) AS disk_total, max(panel_rss_mb) AS panel
           FROM host_samples WHERE at > now() - interval '24 hours' GROUP BY 1 ORDER BY 1`)).rows };
    }
    const days = range === '30d' ? 30 : 7;
    return { range, step: '1 h', points: (await db.query(
      `SELECT hour AS t, round(cpu_avg::numeric, 1)::float AS cpu, round(cpu_max::numeric, 1)::float AS cpu_max, load_max AS load, mem_used_avg AS mem, mem_total_mb AS mem_total,
              disk_used_gb AS disk, disk_total_gb AS disk_total, panel_rss_max AS panel
         FROM host_samples_hourly WHERE hour > now() - ($1 || ' days')::interval ORDER BY hour`, [String(days)])).rows };
  });
  // SSH access to the host: counters per day, most active addresses, successful logins.
  app.get('/api/server/ssh', async (req) => {
    requireStaff(me(req));
    const days = Math.min(Math.max(Number((req.query as any).days ?? 7) || 7, 1), 365);
    const since = `now() - interval '${days} days'`;
    const perDay = (await db.query(`SELECT day::text AS day, sum(count) FILTER (WHERE kind='failure')::int AS failures, sum(count) FILTER (WHERE kind='invalid_user')::int AS invalid_users,
                                           sum(count) FILTER (WHERE kind='success')::int AS successes, count(DISTINCT ip) FILTER (WHERE kind <> 'success')::int AS attacking_ips
                                      FROM host_access_daily WHERE day > (${since})::date GROUP BY day ORDER BY day`)).rows;
    const top = (await db.query(`SELECT h.ip, sum(h.count)::int AS attempts, max(h.last_at) AS last_at,
                                        (SELECT (array_agg(DISTINCT u))[1:5] FROM host_access_daily h2, unnest(h2.users) u
                                          WHERE h2.ip=h.ip AND h2.kind <> 'success' AND h2.day > (${since})::date) AS users
                                   FROM host_access_daily h WHERE h.kind <> 'success' AND h.day > (${since})::date
                                  GROUP BY h.ip ORDER BY attempts DESC LIMIT 20`)).rows;
    const logins = (await db.query(`SELECT at, username, ip, method, new_ip FROM host_logins WHERE at > ${since} ORDER BY at DESC LIMIT 50`)).rows;
    const blocked = new Set(((await ctx.agent.intrusions().catch(() => null)) ?? []).map((d) => d.ip));
    const available = (await db.query(`SELECT 1 FROM scheduler_runs WHERE job='cursor:host-auth'`)).rows.length > 0;
    return { days, available, perDay, top: top.map((t: any) => ({ ...t, blocked: blocked.has(t.ip) })), logins };
  });
  app.get('/api/server/archives', async (req) => {
    requireStaff(me(req));
    const rows = (await db.query(`SELECT day::text AS day, name, original_bytes, compressed_bytes, sha256, deleted_at FROM log_archives ORDER BY day DESC, name LIMIT 400`)).rows;
    const totals = (await db.query(`SELECT COALESCE(sum(original_bytes),0)::bigint AS original, COALESCE(sum(compressed_bytes),0)::bigint AS compressed FROM log_archives WHERE deleted_at IS NULL`)).rows[0];
    return { location: `${process.env.NAVIRACK_DATA || '/var/lib/navirack'}/archives/AAAA/MM/<nom>-AAAA-MM-JJ.log.zst`, compression: 'zstd -19', retention_days: Number(process.env.LOG_ARCHIVE_DAYS ?? 365), totals, archives: rows };
  });
}
