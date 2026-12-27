/**
 * What is under way, for the « in progress » indicator of the top bar: queued and running operations (deploys,
 * backups, scans, updates…), services and tools being installed, work on mailboxes, and the update of the panel
 * itself, plus what finished in the last half hour. Each item only reaches someone who may see it: the team sees
 * everything except the sites and mailboxes of private clients, a client owner their own, a collaborator the sites
 * shared with them (and the mailboxes when they have the mail access).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PanelUpdateRun } from '../agent.js';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, notPrivateSql, reachedServiceSql } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { DB_TOOLS, type DbToolId } from '../lib/db-tools.js';
import { shownPhase, type ShownProgress } from '../services/op-progress.js';
import { appStep } from '../services/server-move-apps.js';
import { BUSY_WAIT_HOURS, operationsHeld, waitsForQuietServer } from '../services/operations.js';
import { latestPanelRun } from '../services/panel-runs.js';
import { STATE_KEY as DB_TOOLS_STATE } from './db-tools.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

/** Operations without an environment (platform backup, server scan, security tool) only concern the team. */
const RECENT_MINUTES = 30;

export interface ActivityItem {
  key: string;
  /** operation: on a site or the server; service, tool: being installed; mail, mail-import: mailboxes; move-app: application brought from another server; panel: Navirack's own update. */
  type: 'operation' | 'service' | 'tool' | 'mail' | 'mail-import' | 'move-app' | 'panel';
  kind: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  error: string | null;
  environment_id: number | null;
  environment_name: string | null;
  site_id: number | null;
  site_name: string | null;
  client_name: string | null;
  deployment_id: number | null;
  service_id: number | null;
  service_name: string | null;
  /** What the item is about when it is not a site: mailbox address, tool, version. */
  subject: string | null;
  /** Id its page is opened with: mail domain, import, server of a tool, run of the panel. */
  target: string | null;
  /** Step it is at, when it can be told. */
  progress: ShownProgress | null;
  /** Automatic work put off while the server is busy: when it starts at the latest. */
  busy_until: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** The run of the panel (update, rollback, address) with the step it is at. */
function panelItem(run: PanelUpdateRun): ActivityItem {
  const steps = run.steps.filter((s) => s.state !== 'skipped');
  const at = (unix: number) => new Date(unix * 1000).toISOString();
  return {
    key: `panel-${run.id}`, type: 'panel', kind: run.action, status: run.state === 'interrupted' ? 'failed' : run.state, error: run.state === 'failed' ? run.message || null : null,
    environment_id: null, environment_name: null, site_id: null, site_name: null, client_name: null, deployment_id: null, service_id: null, service_name: null, busy_until: null,
    subject: run.to || null, target: run.id,
    progress: steps.length ? { done: steps.filter((s) => s.state === 'done').length, total: steps.length, step: steps.find((s) => s.state === 'running')?.title ?? '', percent: null } : null,
    created_at: at(run.startedAt), started_at: at(run.startedAt), finished_at: run.finishedAt ? at(run.finishedAt) : null,
  };
}

const ratio = (n: unknown, of: unknown) => (Number(of) > 0 ? Math.min(100, Math.round((Number(n ?? 0) / Number(of)) * 100)) : null);
/** Work on one mailbox: messages when their number is known, else folders. */
function mailProgress(p: any): ShownProgress {
  return { step: Number(p?.messages) ? t('{n} message(s)', { n: Number(p.messages) }) : t('Reading the mailbox'), percent: ratio(p?.messages, p?.messages_total) ?? ratio(p?.folders_done, p?.folders_total), done: null, total: null };
}
/** Import of the mailboxes of a hosting account: the account's backup is fetched, read, then imported once confirmed. */
function importProgress(m: any): ShownProgress {
  const step = m.phase === 'import' ? t('Importing the messages') : m.phase === 'analyse' || m.progress?.step === 'analyse' ? t('Reading the backup') : m.progress?.step === 'download' ? t('Fetching the archive') : t('cPanel prepares the backup');
  return { step, percent: ratio(m.progress?.read, m.progress?.total), done: null, total: null };
}

export function registerActivity(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  /** Database managers being downloaded (their state is a value of navirack_meta, see db-tools.ts). */
  async function toolItems() {
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [DB_TOOLS_STATE])).rows[0]?.value;
    const states = raw ? JSON.parse(raw) as Record<string, { state: string; error?: string; at: string }> : {};
    const shown = Object.entries(states).filter(([k, s]) => k in DB_TOOLS && Date.now() - new Date(s.at).getTime() < RECENT_MINUTES * 60_000);
    if (!shown.length) return [];
    const local = (await db.query(`SELECT id FROM servers WHERE is_local LIMIT 1`)).rows[0]?.id;
    return shown.map(([k, s]) => ({
      key: `tool-${k}`, type: 'tool' as const, kind: 'tool-install', status: s.state === 'installing' ? 'running' as const : s.state === 'failed' ? 'failed' as const : 'succeeded' as const,
      error: s.error ?? null, subject: DB_TOOLS[k as DbToolId].label, target: local ? String(local) : null, created_at: s.at, started_at: s.at, finished_at: s.state === 'installing' ? null : s.at,
    }));
  }

  app.get('/api/activity', async (req) => {
    const a = me(req);
    const staff = isStaff(a);
    const params: unknown[] = [RECENT_MINUTES];
    let scope = 'TRUE';
    if (!staff) {
      params.push(a.clientId ?? 0);
      scope = `s.client_id = $2`;
      if (a.clientRole !== 'owner') { params.push(a.id); scope += ` AND EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id = s.id AND sp.user_id = $3 AND jsonb_array_length(sp.permissions) > 0)`; }
    }
    const ops = (await db.query(
      `SELECT o.id, o.kind, o.status, o.error, o.requested_by, o.not_before, o.created_at, o.started_at, o.finished_at, o.environment_id,
              (o.payload->>'deploymentId')::int AS deployment_id, o.payload->'progress' AS progress,
              ${a.role === 'superadmin' ? `(SELECT i.move_id FROM move_items i WHERE o.kind IN ('move-prepare','move-copy','move-switch') AND i.id=(o.payload->>'itemId')::int)` : 'NULL'} AS move_id,
              ${staff ? `CASE WHEN o.kind IN ('docker-cleanup','disk-analysis','disk-clean') THEN o.payload->>'serverId' END` : 'NULL'} AS server_id,
              ${staff ? `(SELECT i.label FROM move_items i WHERE o.kind='move-prepare' AND i.id=(o.payload->>'itemId')::int)` : 'NULL'} AS move_label,
              e.name AS environment_name, s.id AS site_id, s.name AS site_name, s.client_id, c.name AS client_name
         FROM operations o
         LEFT JOIN environments e ON e.id = o.environment_id
         LEFT JOIN sites s ON s.id = e.site_id
         LEFT JOIN clients c ON c.id = s.client_id
        WHERE (o.status IN ('queued','running') OR o.finished_at > now() - ($1::int * interval '1 minute'))
          AND ${staff ? `(s.id IS NULL OR ${notPrivateSql('s.client_id')})` : `o.environment_id IS NOT NULL AND ${scope}`}
        ORDER BY (o.status IN ('queued','running')) DESC, COALESCE(o.finished_at, o.created_at) DESC
        LIMIT 40`, params)).rows;

    const svcParams: unknown[] = [RECENT_MINUTES];
    let svcScope = notPrivateSql('i.client_id');
    if (!staff) { svcParams.push(a.clientId ?? 0); svcScope = `i.client_id = $2`; }
    if (!staff && a.clientRole !== 'owner') { svcParams.push(a.id); svcScope += ` AND ${reachedServiceSql('$3')}`; }
    const services = (await db.query(
      `SELECT i.id, i.name, i.status, i.last_error, i.created_at, i.updated_at, i.environment_id, i.client_id,
              e.name AS environment_name, s.id AS site_id, s.name AS site_name, c.name AS client_name
         FROM service_instances i
         LEFT JOIN environments e ON e.id = i.environment_id
         LEFT JOIN sites s ON s.id = e.site_id
         LEFT JOIN clients c ON c.id = i.client_id
        WHERE (i.status = 'deploying' OR (i.status IN ('running','failed') AND i.updated_at > now() - ($1::int * interval '1 minute') AND i.last_job IS NOT NULL))
          AND ${svcScope}
        ORDER BY i.updated_at DESC LIMIT 20`, svcParams)).rows;

    // Deploys keep their own steps.
    const deploying = ops.filter((o: any) => o.status === 'running' && o.deployment_id).map((o: any) => o.deployment_id);
    const steps = deploying.length ? (await db.query(`SELECT deployment_id, name, status FROM deployment_steps WHERE deployment_id = ANY($1::int[]) AND status <> 'skipped' ORDER BY position`, [deploying])).rows : [];
    const progressOf = (o: any): ShownProgress | null => {
      if (o.status !== 'running') return null;
      if (!o.deployment_id) return shownPhase(o.kind, o.progress);
      const mine = steps.filter((s: any) => s.deployment_id === o.deployment_id);
      return mine.length ? { step: mine.find((s: any) => s.status === 'running')?.name ?? '', percent: null, done: mine.filter((s: any) => s.status === 'succeeded').length, total: mine.length } : null;
    };

    // An AI access only sees the clients and sites it names.
    const ai = a.token?.ai;
    const allowed = (clientId: number | null, siteId: number | null) =>
      !ai || ((!ai.clientIds.length || (clientId != null && ai.clientIds.includes(clientId))) && (!ai.siteIds.length || (siteId != null && ai.siteIds.includes(siteId))));

    const none = { environment_id: null, environment_name: null, site_id: null, site_name: null, client_name: null, deployment_id: null, service_id: null, service_name: null, subject: null, target: null, progress: null, busy_until: null };

    // Mailboxes: what a person asked for (the nightly backups would fill the list every night).
    const mail = ai || !(staff || a.clientRole === 'owner' || a.mailAccess) ? [] : (await db.query(
      `SELECT j.id, j.kind, j.status, j.error, j.created_at, j.started_at, j.finished_at, j.progress, m.address, m.domain_id, c.name AS client_name
         FROM mail_jobs j JOIN mailboxes m ON m.id = j.mailbox_id JOIN clients c ON c.id = j.client_id
        WHERE (j.status IN ('queued','running') OR j.finished_at > now() - ($1::int * interval '1 minute'))
          AND j.created_by IS NOT NULL AND ${staff ? notPrivateSql('j.client_id') : 'j.client_id = $2'}
        ORDER BY (j.status IN ('queued','running')) DESC, j.id DESC LIMIT 20`, staff ? [RECENT_MINUTES] : [RECENT_MINUTES, a.clientId ?? 0])).rows;

    const team = staff && !ai;
    const imports = !team ? [] : (await db.query(
      `SELECT id, label, status, error, phase, progress, created_at, finished_at FROM mail_migrations
        WHERE status IN ('queued','running') OR (status IN ('done','failed','cancelled') AND finished_at > now() - ($1::int * interval '1 minute'))
        ORDER BY id DESC LIMIT 10`, [RECENT_MINUTES])).rows;
    const moved = a.role !== 'superadmin' || ai ? [] : (await db.query(
      `SELECT id, move_id, label, status, progress, created_at FROM move_services WHERE status IN ('queued','copying','waiting','switching') ORDER BY id LIMIT 20`)).rows;
    const tools = !team ? [] : await toolItems();
    const run = team ? await latestPanelRun(ctx) : null;

    const items: ActivityItem[] = [
      ...(run && (run.state === 'running' || (run.finishedAt ?? run.startedAt) * 1000 > Date.now() - RECENT_MINUTES * 60_000) ? [panelItem(run)] : []),
      ...tools.map((x) => ({ ...none, ...x })),
      ...imports.map((m: any): ActivityItem => ({ ...none, key: `mailimport-${m.id}`, type: 'mail-import', kind: 'mail-import', status: m.status === 'done' ? 'succeeded' : m.status, error: m.error ?? null,
        subject: m.label, target: String(m.id), progress: m.status === 'running' ? importProgress(m) : null, created_at: m.created_at, started_at: m.created_at, finished_at: m.finished_at })),
      ...mail.map((j: any): ActivityItem => ({ ...none, key: `mail-${j.id}`, type: 'mail', kind: j.kind, status: j.status, error: j.error ?? null, client_name: j.client_name,
        subject: j.address, target: String(j.domain_id), progress: j.status === 'running' ? mailProgress(j.progress) : null, created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at })),
      ...moved.map((x: any): ActivityItem => ({ ...none, key: `moveapp-${x.id}`, type: 'move-app', kind: x.status === 'switching' ? 'switch' : 'copy', status: ['copying', 'switching'].includes(x.status) ? 'running' : 'queued', error: null,
        subject: x.label, target: String(x.move_id), progress: appStep(x.progress), created_at: x.created_at, started_at: x.created_at, finished_at: null })),
      ...ops.filter((o: any) => allowed(o.client_id, o.site_id)).map((o: any): ActivityItem => ({
        ...none, key: `op-${o.id}`, type: 'operation', kind: o.kind, status: o.status, error: o.error ?? null,
        environment_id: o.environment_id, environment_name: o.environment_name, site_id: o.site_id, site_name: o.site_name, client_name: o.client_name,
        subject: o.move_label ?? null, target: o.move_id ? String(o.move_id) : o.server_id ?? null,
        deployment_id: o.deployment_id ?? null, progress: progressOf(o), busy_until: waitsForQuietServer(o) ? new Date(new Date(o.created_at).getTime() + BUSY_WAIT_HOURS * 3600_000).toISOString() : null, service_id: null, service_name: null,
        created_at: o.created_at, started_at: o.started_at, finished_at: o.finished_at,
      })),
      ...services.filter((s: any) => allowed(s.client_id, s.site_id)).map((s: any): ActivityItem => ({
        ...none, key: `svc-${s.id}`, type: 'service', kind: 'service-install', status: s.status === 'deploying' ? 'running' : s.status === 'failed' ? 'failed' : 'succeeded',
        error: s.status === 'failed' ? s.last_error ?? null : null,
        environment_id: s.environment_id, environment_name: s.environment_name, site_id: s.site_id, site_name: s.site_name, client_name: s.client_name,
        deployment_id: null, service_id: s.id, service_name: s.name,
        created_at: s.created_at, started_at: s.created_at, finished_at: s.status === 'deploying' ? null : s.updated_at,
      })),
    ];
    const active = items.filter((i) => i.status === 'queued' || i.status === 'running');
    const recent = items.filter((i) => !(i.status === 'queued' || i.status === 'running'))
      .sort((x, y) => new Date(y.finished_at ?? 0).getTime() - new Date(x.finished_at ?? 0).getTime()).slice(0, 8);
    // Why a queued operation does not start: an update of the panel holds them until it has restarted.
    const held = active.some((i) => i.type === 'operation' && i.status === 'queued') && await operationsHeld(ctx);
    return { active, recent, held };
  });
}
