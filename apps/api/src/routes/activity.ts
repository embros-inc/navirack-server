/**
 * What is under way, for the « in progress » indicator of the top bar: queued and running operations (deploys,
 * backups, scans, updates…) and services being installed, plus what finished in the last half hour. Each item only
 * reaches someone who may see its site: the team sees everything, a client owner its own sites, a collaborator the
 * sites shared with them.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

/** Operations without an environment (platform backup, server scan, security tool) only concern the team. */
const RECENT_MINUTES = 30;

export interface ActivityItem {
  key: string;
  type: 'operation' | 'service';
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
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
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
      if (a.clientRole !== 'owner') { params.push(a.id); scope += ` AND EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id = s.id AND sp.user_id = $3)`; }
    }
    const ops = (await db.query(
      `SELECT o.id, o.kind, o.status, o.error, o.created_at, o.started_at, o.finished_at, o.environment_id,
              (o.payload->>'deploymentId')::int AS deployment_id,
              e.name AS environment_name, s.id AS site_id, s.name AS site_name, s.client_id, c.name AS client_name
         FROM operations o
         LEFT JOIN environments e ON e.id = o.environment_id
         LEFT JOIN sites s ON s.id = e.site_id
         LEFT JOIN clients c ON c.id = s.client_id
        WHERE (o.status IN ('queued','running') OR o.finished_at > now() - ($1::int * interval '1 minute'))
          AND ${staff ? 'TRUE' : `o.environment_id IS NOT NULL AND ${scope}`}
        ORDER BY (o.status IN ('queued','running')) DESC, COALESCE(o.finished_at, o.created_at) DESC
        LIMIT 40`, params)).rows;

    const svcParams: unknown[] = [RECENT_MINUTES];
    let svcScope = 'TRUE';
    if (!staff) { svcParams.push(a.clientId ?? 0); svcScope = `i.client_id = $2`; }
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

    // An AI access only sees the clients and sites it names.
    const ai = a.token?.ai;
    const allowed = (clientId: number | null, siteId: number | null) =>
      !ai || ((!ai.clientIds.length || (clientId != null && ai.clientIds.includes(clientId))) && (!ai.siteIds.length || (siteId != null && ai.siteIds.includes(siteId))));

    const items: ActivityItem[] = [
      ...ops.filter((o: any) => allowed(o.client_id, o.site_id)).map((o: any): ActivityItem => ({
        key: `op-${o.id}`, type: 'operation', kind: o.kind, status: o.status, error: o.error ?? null,
        environment_id: o.environment_id, environment_name: o.environment_name, site_id: o.site_id, site_name: o.site_name, client_name: o.client_name,
        deployment_id: o.deployment_id ?? null, service_id: null, service_name: null,
        created_at: o.created_at, started_at: o.started_at, finished_at: o.finished_at,
      })),
      ...services.filter((s: any) => allowed(s.client_id, s.site_id)).map((s: any): ActivityItem => ({
        key: `svc-${s.id}`, type: 'service', kind: 'service-install', status: s.status === 'deploying' ? 'running' : s.status === 'failed' ? 'failed' : 'succeeded',
        error: s.status === 'failed' ? s.last_error ?? null : null,
        environment_id: s.environment_id, environment_name: s.environment_name, site_id: s.site_id, site_name: s.site_name, client_name: s.client_name,
        deployment_id: null, service_id: s.id, service_name: s.name,
        created_at: s.created_at, started_at: s.created_at, finished_at: s.status === 'deploying' ? null : s.updated_at,
      })),
    ];
    const active = items.filter((i) => i.status === 'queued' || i.status === 'running');
    const recent = items.filter((i) => !(i.status === 'queued' || i.status === 'running'))
      .sort((x, y) => new Date(y.finished_at ?? 0).getTime() - new Date(x.finished_at ?? 0).getTime()).slice(0, 8);
    return { active, recent };
  });
}
