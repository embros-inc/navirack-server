/**
 * Personal and panel-wide presentation: the simple or full view of each person, and the help links and custom buttons
 * of the panel (docs/adr/0015-brand-buttons-and-views.md).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { auditChanges } from '../lib/audit-diff.js';
import { t } from '../lib/i18n.js';
import { linksFor, panelLinksSchema, readPanelLinks, writePanelLinks } from '../lib/panel-links.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

/** The view a person gets when they never chose: simple for a customer, full for the team. */
export const defaultUiMode = (a: Pick<Actor, 'role'>) => (a.role === 'client' ? 'simple' : 'full');

export function registerPreferences(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.put('/api/me/preferences', async (req) => {
    const a = me(req);
    // A support session never changes the customer's own preferences (the panel switches its view locally instead).
    if (a.impersonatorId) throw new HttpError(403, t('Not possible while signed in “as” someone else'));
    if (a.token) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    const b = z.object({ ui_mode: z.enum(['simple', 'full']).nullable() }).strict().parse(req.body);
    await db.query(`UPDATE users SET view_mode=$2 WHERE id=$1`, [a.id, b.ui_mode]);
    return { ui_mode: b.ui_mode ?? defaultUiMode(a), chosen: b.ui_mode !== null };
  });

  app.get('/api/panel-links', async (req) => {
    const a = me(req);
    return linksFor(db, { staff: isStaff(a), clientId: a.clientId });
  });

  app.get('/api/settings/panel-links', async (req) => {
    requireSuperadmin(me(req));
    return readPanelLinks(db);
  });

  app.put('/api/settings/panel-links', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const r = panelLinksSchema.safeParse(req.body);
    if (!r.success) throw new HttpError(422, r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const before = await readPanelLinks(db);
    await writePanelLinks(db, r.data);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'settings.panel_links', details: auditChanges(before, r.data) });
    return r.data;
  });
}
