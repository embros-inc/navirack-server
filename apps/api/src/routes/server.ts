/** Server dashboard for staff: host resources, panel internals (database, queue, outbox, scheduler) and connected services. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff } from '../app-context.js';
import { APP_VERSION, SCHEMA_VERSION } from '../db/index.js';
import { HttpError } from '../lib/core.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const startedAt = Date.now();

export function registerServer(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  app.get('/api/server', async (req) => {
    requireStaff(me(req));
    const t = Date.now();
    await db.query('SELECT 1');
    const dbMs = Date.now() - t;
    let disk: { total_gb: number; free_gb: number } | null = null;
    try {
      const s = await statfs(process.env.GSM_DATA_PATH ?? '/');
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
    const mem = process.memoryUsage();
    return {
      host: { hostname: os.hostname(), cpus: os.cpus().length, load: os.loadavg().map((x) => Math.round(x * 100) / 100), mem_total_mb: Math.round(os.totalmem() / 1048576),
        mem_free_mb: Math.round(os.freemem() / 1048576), uptime_h: Math.round(os.uptime() / 3600), disk },
      panel: { version: APP_VERSION, schema: SCHEMA_VERSION, node: process.version, uptime_min: Math.round((Date.now() - startedAt) / 60000), rss_mb: Math.round(mem.rss / 1048576), heap_mb: Math.round(mem.heapUsed / 1048576) },
      database: { ok: true, latency_ms: dbMs, size_mb: Math.round(Number(counts.db_bytes) / 1048576) },
      queue, outbox, scheduler, system,
      services: [
        { name: 'Moteur de déploiement', driver: ctx.orch.name, ...orch },
        { name: 'Agent serveur', driver: ctx.agent.name, ok: true, detail: ctx.agent.name === 'fake' ? 'simulation' : undefined },
        { name: 'Serveur de messagerie', driver: ctx.mailServer.name, ...mail },
        { name: 'Envoi des e-mails du panneau', driver: ctx.cfg.smtpUrl ? 'smtp' : 'journal', ok: Number(outbox.failed) === 0, detail: ctx.cfg.smtpUrl ? `${outbox.failed} échec(s)` : 'SMTP_URL non configuré : e-mails écrits dans le journal' },
      ],
      counts: { clients: counts.clients, sites: counts.sites, environments: counts.environments, running: counts.running, mailboxes: counts.mailboxes },
    };
  });
}
