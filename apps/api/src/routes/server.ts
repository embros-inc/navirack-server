/** Server dashboard for staff: host resources, panel internals (database, queue, outbox, scheduler) and connected services. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { APP_VERSION, SCHEMA_VERSION } from '../db/index.js';
import { audit, HttpError } from '../lib/core.js';
import { getResources, RESOURCE_DEFAULTS, saveResources } from '../lib/resources.js';
import { HostAgent } from '../agent-host.js';
import { t } from '../lib/i18n.js';
import { cloudLinkState } from '../services/cloud-link.js';
import { clearRelay, RELAY_PRESETS, relayView, resolveRelay, saveRelay, sendTestMail } from '../services/mail-relay.js';
import { z } from 'zod';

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
        { name: t('Mail server'), driver: ctx.mailServer.name, ...mail },
        relay.relay
          ? { name: t('Panel e-mail sending'), driver: 'smtp', ok: Number(outbox.failed) === 0, detail: t('{host} · {failed} failure(s)', { host: relay.relay.host, failed: outbox.failed }) }
          : { name: t('Panel e-mail sending'), driver: 'journal', ok: false, detail: t('No SMTP relay: e-mails are only written to the log (E-mail sending section below)') },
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
    if (Object.keys(changed).length) await audit(db, { actorId: a.id, ip: a.ip, action: 'server.resources_updated', details: changed });
    return { settings, defaults: RESOURCE_DEFAULTS };
  });
  // Outgoing SMTP relay (panel mail and sites' mail), with a test e-mail.
  app.get('/api/server/mail-relay', async (req) => {
    requireStaff(me(req));
    return { relay: relayView(await resolveRelay(db, ctx.cfg)), presets: RELAY_PRESETS };
  });
  app.put('/api/server/mail-relay', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const r = await saveRelay(db, ctx.cfg, req.body);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.mail_relay_updated', details: { host: r.host, port: r.port, security: r.security, username: r.username, from: r.from } });
    return { relay: relayView(await resolveRelay(db, ctx.cfg)), presets: RELAY_PRESETS };
  });
  app.delete('/api/server/mail-relay', async (req) => {
    const a = me(req); requireSuperadmin(a);
    await clearRelay(db);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.mail_relay_removed', details: {} });
    return { relay: relayView(await resolveRelay(db, ctx.cfg)), presets: RELAY_PRESETS };
  });
  app.post('/api/server/mail-relay/test', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const { to } = z.object({ to: z.string().trim().email().max(320) }).parse(req.body ?? {});
    const r = await sendTestMail(db, ctx.cfg, to);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.mail_relay_tested', details: { to, ok: r.ok } });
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
