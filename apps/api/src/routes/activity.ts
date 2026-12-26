/**
 * What is under way, for the « in progress » indicator of the top bar: queued and running operations (deploys,
 * backups, scans, updates…), work on mailboxes, and the update of the panel itself, plus what finished in the last half
 * hour. Each item only reaches someone who may see it: the team sees everything, a client owner their own sites and
 * mailboxes, a collaborator the sites shared with them.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PanelUpdateRun } from '../agent.js';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { shownPhase, type ShownProgress } from '../services/op-progress.js';
import { operationsHeld } from '../services/operations.js';
import { latestPanelRun } from '../services/panel-runs.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

/** Operations without an environment (platform backup, server scan, security tool) only concern the team. */
const RECENT_MINUTES = 30;

export interface ActivityItem {
  key: string;
  /** operation: on a site or the server; mail: a mailbox; panel: Navirack's own update. */
  type: 'operation' | 'mail' | 'panel';
  kind: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  error: string | null;
  environment_id: number | null;
  environment_name: string | null;
  site_id: number | null;
  site_name: string | null;
  client_name: string | null;
  deployment_id: number | null;
  /** What the item is about when it is not a site: mailbox address, version. */
  subject: string | null;
  /** Id its page is opened with: mail domain, run of the panel. */
  target: string | null;
  /** Step it is at, when it can be told. */
  progress: ShownProgress | null;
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
    environment_id: null, environment_name: null, site_id: null, site_name: null, client_name: null, deployment_id: null,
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

export function registerActivity(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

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
      `SELECT o.id, o.kind, o.status, o.error, o.created_at, o.started_at, o.finished_at, o.environment_id,
              (o.payload->>'deploymentId')::int AS deployment_id, o.payload->'progress' AS progress,
              e.name AS environment_name, s.id AS site_id, s.name AS site_name, s.client_id, c.name AS client_name
         FROM operations o
         LEFT JOIN environments e ON e.id = o.environment_id
         LEFT JOIN sites s ON s.id = e.site_id
         LEFT JOIN clients c ON c.id = s.client_id
        WHERE (o.status IN ('queued','running') OR o.finished_at > now() - ($1::int * interval '1 minute'))
          AND ${staff ? 'TRUE' : `o.environment_id IS NOT NULL AND ${scope}`}
        ORDER BY (o.status IN ('queued','running')) DESC, COALESCE(o.finished_at, o.created_at) DESC
        LIMIT 40`, params)).rows;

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

    const none = { environment_id: null, environment_name: null, site_id: null, site_name: null, client_name: null, deployment_id: null, subject: null, target: null, progress: null };

    // Mailboxes: what a person asked for (the nightly backups would fill the list every night).
    const mail = ai || !(staff || a.clientRole === 'owner') ? [] : (await db.query(
      `SELECT j.id, j.kind, j.status, j.error, j.created_at, j.started_at, j.finished_at, j.progress, m.address, m.domain_id, c.name AS client_name
         FROM mail_jobs j JOIN mailboxes m ON m.id = j.mailbox_id JOIN clients c ON c.id = j.client_id
        WHERE (j.status IN ('queued','running') OR j.finished_at > now() - ($1::int * interval '1 minute'))
          AND j.created_by IS NOT NULL AND ${staff ? 'TRUE' : 'j.client_id = $2'}
        ORDER BY (j.status IN ('queued','running')) DESC, j.id DESC LIMIT 20`, staff ? [RECENT_MINUTES] : [RECENT_MINUTES, a.clientId ?? 0])).rows;

    const team = staff && !ai;
    const run = team ? await latestPanelRun(ctx) : null;

    const items: ActivityItem[] = [
      ...(run && (run.state === 'running' || (run.finishedAt ?? run.startedAt) * 1000 > Date.now() - RECENT_MINUTES * 60_000) ? [panelItem(run)] : []),
      ...mail.map((j: any): ActivityItem => ({ ...none, key: `mail-${j.id}`, type: 'mail', kind: j.kind, status: j.status, error: j.error ?? null, client_name: j.client_name,
        subject: j.address, target: String(j.domain_id), progress: j.status === 'running' ? mailProgress(j.progress) : null, created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at })),
      ...ops.filter((o: any) => allowed(o.client_id, o.site_id)).map((o: any): ActivityItem => ({
        ...none, key: `op-${o.id}`, type: 'operation', kind: o.kind, status: o.status, error: o.error ?? null,
        environment_id: o.environment_id, environment_name: o.environment_name, site_id: o.site_id, site_name: o.site_name, client_name: o.client_name,
        deployment_id: o.deployment_id ?? null, progress: progressOf(o),
        created_at: o.created_at, started_at: o.started_at, finished_at: o.finished_at,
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
