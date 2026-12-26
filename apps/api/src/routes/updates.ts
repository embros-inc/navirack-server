/**
 * Panel updates, for the administrators: installed version, what an update would bring (commits of the followed
 * branch), starting an update or a rollback and following it live. The work itself runs on the host
 * (navirack-agent → "navirack update"), outside this process, which the update restarts: the page keeps polling
 * the run through the restart and picks it up again.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import type { PanelUpdateCheck } from '../agent.js';
import type { Queryable } from '../db/index.js';
import { APP_VERSION, SCHEMA_VERSION } from '../db/index.js';
import { audit, HttpError } from '../lib/core.js';
import { getResources } from '../lib/resources.js';
import { t } from '../lib/i18n.js';
import { followPanelRun } from '../services/panel-runs.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const RUN_ID = /^[0-9]{8}-[0-9]{6}(-[0-9]+)?$/;

/** Last check of the followed branch, kept in navirack_meta so every page (and the menu badge) can show it. */
export async function lastUpdateCheck(db: Queryable): Promise<PanelUpdateCheck | null> {
  const r = (await db.query(`SELECT value FROM navirack_meta WHERE key='update_check'`)).rows[0];
  try { return r ? JSON.parse(r.value) as PanelUpdateCheck : null; } catch { return null; }
}

export async function checkForUpdate(ctx: Ctx): Promise<PanelUpdateCheck> {
  const c = await ctx.agent.panelUpdateCheck();
  await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('update_check', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify(c)]);
  return c;
}

/** Agent errors come in English from the host: the ones a person meets are translated, the others shown as they are. */
export function agentError(e: unknown): HttpError {
  const m = (e as Error).message ?? String(e);
  if (/already running/.test(m)) return new HttpError(409, t('An update is already running.'));
  if (/no update to undo/.test(m)) return new HttpError(409, t('There is no update to undo.'));
  if (/unknown (method|action)/.test(m)) return new HttpError(501, t('The server agent is too old for updates from the panel: run "navirack update" once on the server.'));
  if (/installation not found/.test(m)) return new HttpError(501, t('No Navirack installation found on this server (development or simulation).'));
  if (/cannot reach the repository/.test(m)) return new HttpError(502, t('Repository unreachable from the server: {detail}', { detail: m.replace(/^.*cannot reach the repository: /, '') }));
  return new HttpError(502, m);
}

export function registerUpdates(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/server/update', async (req) => {
    requireStaff(me(req));
    const info = await ctx.agent.panelUpdateInfo().catch((e) => { throw agentError(e); });
    if (info.running) followPanelRun(ctx, info.running);
    // A check made before the last update compares with a version no longer installed: dropped (the page checks again).
    let check = await lastUpdateCheck(db);
    if (check && info.source && check.current && info.source.commit && check.current !== info.source.commit) check = null;
    return { panel: { version: APP_VERSION, schema: SCHEMA_VERSION }, ...info, check, waitMinutes: (await getResources(db)).updateWaitMin };
  });

  // Menu badge: the last stored check only (no call to the host).
  app.get('/api/server/update/badge', async (req) => {
    requireStaff(me(req));
    const c = await lastUpdateCheck(db);
    // A check made before the last update (version since installed): no badge until the next check.
    const stale = c?.channel === 'tags' ? !!c.releases?.some((r) => r.version === APP_VERSION) : !!c?.current && APP_VERSION.startsWith('src-') && APP_VERSION !== `src-${c.current}`;
    return { version: APP_VERSION, behind: stale ? 0 : c?.behind ?? 0, latest: stale ? null : c?.latest ?? null, channel: c?.channel ?? null, branch: c?.branch ?? null };
  });

  app.post('/api/server/update/check', async (req) => {
    requireStaff(me(req));
    return checkForUpdate(ctx).catch((e) => { throw agentError(e); });
  });

  app.post('/api/server/update', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const action = (req.body as { action?: string } | undefined)?.action ?? 'update';
    if (action !== 'update' && action !== 'rollback') throw new HttpError(400, t('Unknown action.'));
    const run = await ctx.agent.panelUpdateStart(action, a.email).catch((e) => { throw agentError(e); });
    followPanelRun(ctx, run);
    await audit(db, { actorId: a.id, ip: a.ip, action: action === 'update' ? 'panel.update_started' : 'panel.rollback_started', details: { run: run.id, from: run.from } });
    return run;
  });

  app.get('/api/server/update/runs/:id', async (req) => {
    requireStaff(me(req));
    const { id } = req.params as { id: string };
    if (!RUN_ID.test(id)) throw new HttpError(400, t('Invalid run.'));
    const offset = Math.max(0, Number((req.query as { offset?: string }).offset ?? 0) || 0);
    return ctx.agent.panelUpdateRun(id, offset).catch((e) => { throw agentError(e); });
  });
}
