/**
 * Exports of every history kept by the panel, in CSV (spreadsheets) or JSON: audit log, deployments,
 * backups, operations, terminal sessions, mail log, SSH logins of the host (team only). The hosting team
 * exports everything; a client owner exports what concerns its own client. Secrets never appear
 * (operation payloads are left out; audit details are what the audit log already stores).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, notPrivateSql } from '../app-context.js';
import { audit, forbidden, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
/** Rows read and sent at a time: an export has no maximum, and costs the memory of one batch. */
const BATCH = 1000;

// Each kind: columns and the SQL; $1 = client scope (null for the team), $2/$3 = period, $4 = environment.
const ENV_JOIN = `JOIN environments e ON e.id = t.environment_id JOIN sites s ON s.id = e.site_id`;
// The team's exports leave out private customers (notPrivateSql).
const SCOPE = (col: string) => `(($1::int IS NULL AND ${notPrivateSql(col)}) OR ${col} = $1) AND t.$TIME >= $2 AND t.$TIME < $3 AND ($4::int IS NULL OR t.environment_id = $4)`;
export const EXPORTS: Record<string, { label: string; staffOnly?: boolean; time: string; sql: string }> = {
  audit: { label: 'Journal d\'audit', time: 'at', sql: `SELECT t.id, t.at, u.email AS actor, iu.email AS impersonator, c.name AS client, t.environment_id, t.action, t.details::text AS details, t.ip
      FROM audit_events t LEFT JOIN users u ON u.id=t.actor_id LEFT JOIN users iu ON iu.id=t.impersonator_id LEFT JOIN clients c ON c.id=t.client_id
     WHERE ${SCOPE('t.client_id')}` },
  deployments: { label: t('Deploys'), time: 'created_at', sql: `SELECT t.id, t.created_at, s.name AS site, e.name AS environment, t.number, t.trigger, u.email AS author, t.git_ref, t.commit_sha, t.commit_message, t.status, t.image_tag, t.started_at, t.finished_at
      FROM deployments t ${ENV_JOIN} LEFT JOIN users u ON u.id=t.author_id WHERE ${SCOPE('s.client_id')}` },
  backups: { label: 'Sauvegardes', time: 'created_at', sql: `SELECT t.id, t.created_at, s.name AS site, e.name AS environment, t.kind, t.status, t.size_bytes, t.note, t.retain_until, t.finished_at
      FROM backups t ${ENV_JOIN} WHERE ${SCOPE('s.client_id')}` },
  operations: { label: t('Operations'), time: 'created_at', sql: `SELECT t.id, t.created_at, s.name AS site, e.name AS environment, t.kind, t.status, t.attempts, t.error, t.started_at, t.finished_at
      FROM operations t ${ENV_JOIN} WHERE ${SCOPE('s.client_id')}` },
  terminal: { label: t('Terminal sessions'), time: 'created_at', sql: `SELECT t.id, t.created_at, s.name AS site, e.name AS environment, u.email AS user_email, t.status, t.ip, t.opened_at, t.closed_at, t.bytes_in, t.bytes_out, t.close_reason
      FROM terminal_sessions t ${ENV_JOIN} LEFT JOIN users u ON u.id=t.user_id WHERE ${SCOPE('s.client_id')}` },
  mail: { label: t('E-mails sent by sites'), time: 'created_at', sql: `SELECT t.id, t.created_at, s.name AS site, e.name AS environment, t.sender, t.first_rcpt, t.recipients, t.size_bytes, t.action, t.reason
      FROM mail_log t ${ENV_JOIN} WHERE ${SCOPE('s.client_id')}` },
  host_logins: { label: t('SSH logins to the server'), staffOnly: true, time: 'at', sql: `SELECT t.id, t.at, t.username, t.ip, t.method, t.new_ip FROM host_logins t
     WHERE $1::int IS NULL AND t.at >= $2 AND t.at < $3 AND $4::int IS NULL` },
};

const cell = (v: unknown) => {
  if (v == null) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Cells starting with = + - @ would run as formulas in a spreadsheet: neutralised.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
type Row = Record<string, unknown>;
const csvHead = (row: Row) => '\ufeff' + Object.keys(row).join(',') + '\r\n';
const csvLines = (rows: Row[]) => rows.map((r) => Object.values(r).map(cell).join(',') + '\r\n').join('');

export function csv(rows: Row[]): string { return rows.length ? csvHead(rows[0]) + csvLines(rows) : ''; }

export function registerExports(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  app.get('/api/exports', async (req) => {
    const a = me(req);
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    return Object.entries(EXPORTS).filter(([, v]) => isStaff(a) || !v.staffOnly).map(([kind, v]) => ({ kind, label: v.label }));
  });
  app.get('/api/exports/:kind', async (req, reply) => {
    const a = me(req);
    const kind = String((req.params as any).kind);
    const def = EXPORTS[kind];
    if (!def) throw new HttpError(404, 'Export inconnu');
    if (!isStaff(a) && (a.clientRole !== 'owner' || def.staffOnly)) throw forbidden();
    const q = z.object({ format: z.enum(['csv', 'json']).default('csv'), from: z.coerce.date().optional(), to: z.coerce.date().optional(),
      environment_id: z.coerce.number().int().positive().optional() }).parse(req.query);
    const to = q.to ?? new Date(Date.now() + 60_000), from = q.from ?? new Date(to.getTime() - 90 * 86400_000);
    // Newest first, each batch starting where the previous one stopped: no cursor or connection is held in between.
    const sql = def.sql.replace(/\$TIME/g, def.time) + ` AND ($5::bigint IS NULL OR t.id < $5) ORDER BY t.id DESC LIMIT ${BATCH}`;
    const batch = async (before: unknown): Promise<Row[]> => (await db.query(sql, [isStaff(a) ? null : a.clientId, from, to, q.environment_id ?? null, before])).rows;
    const first = await batch(null);
    const json = q.format === 'json';
    async function* content() {
      let sent = 0, complete = false;
      try {
        if (json) yield '['; else if (first.length) yield csvHead(first[0]);
        for (let rows = first; rows.length; rows = rows.length < BATCH ? [] : await batch(rows[rows.length - 1].id)) {
          yield json ? (sent ? ',\n' : '\n') + rows.map((r) => JSON.stringify(r)).join(',\n') : csvLines(rows);
          sent += rows.length;
        }
        if (json) yield '\n]\n';
        complete = true;
      } finally { // also when the download is given up halfway
        await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: isStaff(a) ? null : a.clientId, action: 'export.downloaded',
          details: { kind, format: q.format, rows: sent, ...(complete ? {} : { interrupted: true }) } });
      }
    }
    const name = `navirack-${kind}-${from.toISOString().slice(0, 10)}_${to.toISOString().slice(0, 10)}.${q.format}`;
    return reply.header('content-disposition', `attachment; filename="${name}"`).header('cache-control', 'no-store')
      .header('content-type', json ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8').send(Readable.from(content(), { objectMode: false }));
  });
}
