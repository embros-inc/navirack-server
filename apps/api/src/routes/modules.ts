/**
 * Module management (super-admin): install from the module's own address (it serves navirack-module.json),
 * enable/disable live, fail mode of its hooks, removal. Installing creates, as the manifest asks:
 * a platform webhook for its events (signed with the module secret), a service account with an API
 * token (read or write). Secret and token are shown once.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, encryptSecret, HttpError, notFound, randomPassword, sha256 } from '../lib/core.js';
import { hashPassword, API_TOKEN_PREFIX } from '../services/auth.js';
import { manifestSchema, type Manifest } from '../services/modules.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const pub = (m: any) => { const { secret_enc, ...rest } = m; return rest; };

const LEGACY_MANIFEST = 'gsm-module.json';

export function registerModules(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const fetcher = () => ctx.moduleFetch ?? fetch;

  async function readManifest(baseUrl: string): Promise<Manifest> {
    let raw: unknown;
    const base = baseUrl.replace(/\/$/, '');
    try {
      let r = await fetcher()(`${base}/navirack-module.json`, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      // Modules written before the rename to Navirack publish the same manifest under its former name.
      if (r.status === 404) r = await fetcher()(`${base}/${LEGACY_MANIFEST}`, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      raw = await r.json();
    } catch (e) { throw new HttpError(422, t('Unreadable manifest at {baseUrl}/navirack-module.json: {value}', { baseUrl, value: (e as Error).message })); }
    const p = manifestSchema.safeParse(raw);
    if (!p.success) throw new HttpError(422, 'Manifeste invalide', p.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    return p.data;
  }

  app.get('/api/modules', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT m.*, w.last_status, w.last_delivery_at FROM modules m LEFT JOIN webhooks w ON w.id=m.webhook_id ORDER BY m.name`)).rows.map(pub);
  });

  /** Links to the screens of enabled modules, for the navigation of the hosting team. */
  app.get('/api/modules/menu', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT id, name, base_url, manifest->'ui' AS ui FROM modules WHERE enabled AND manifest ? 'ui'`)).rows
      .map((m: any) => ({ id: m.id, label: m.ui.label, url: `${m.base_url.replace(/\/$/, '')}${m.ui.path}` }));
  });

  app.post('/api/modules', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = z.object({ base_url: z.string().url().refine((u) => /^https?:\/\//.test(u), 'Adresse http(s)://') }).parse(req.body);
    const m = await readManifest(b.base_url);
    if ((await db.query(`SELECT 1 FROM modules WHERE id=$1`, [m.id])).rows.length) throw new HttpError(409, t('Module “{id}” already installed', { id: m.id }));
    const secret = randomBytes(32).toString('base64url');
    const token = m.api !== 'none' ? API_TOKEN_PREFIX + randomBytes(24).toString('base64url') : null;
    const row = await db.tx(async (q) => {
      let userId: number | null = null;
      if (token) {
        // Service account: API token only (no panel login, no 2FA prompt), staff scope, read-only unless the manifest asks for write.
        userId = (await q.query(`INSERT INTO users (email, name, password_hash, role, is_service, disabled) VALUES ($1,$2,$3,'technician',TRUE,TRUE) RETURNING id`,
          [`module-${m.id}@modules.navirack.invalid`, `Module ${m.name}`, await hashPassword(randomPassword(32))])).rows[0].id;
        await q.query(`INSERT INTO api_tokens (user_id, name, token_hash, prefix, read_only) VALUES ($1,$2,$3,$4,$5)`,
          [userId, `Module ${m.id}`, sha256(token), token.slice(0, 10), m.api === 'read']);
      }
      const webhookId = m.events.length
        ? (await q.query(`INSERT INTO webhooks (client_id, url, secret_enc, events, active, created_by) VALUES (NULL,$1,$2,$3,FALSE,$4) RETURNING id`,
            [`${b.base_url.replace(/\/$/, '')}/events`, encryptSecret(ctx.cfg.appKey, secret), m.events, a.id])).rows[0].id
        : null;
      const r = (await q.query(`INSERT INTO modules (id, name, version, description, base_url, manifest, secret_enc, webhook_id, user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [m.id, m.name, m.version, m.description ?? null, b.base_url.replace(/\/$/, ''), JSON.stringify(m), encryptSecret(ctx.cfg.appKey, secret), webhookId, userId])).rows[0];
      await audit(q, { actorId: a.id, ip: a.ip, action: 'module.installed', details: { id: m.id, version: m.version, api: m.api, hooks: m.hooks, events: m.events } });
      return r;
    });
    return { module: pub(row), secret, token };
  });

  app.patch('/api/modules/:id', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const mid = String((req.params as any).id);
    const b = z.object({ enabled: z.boolean().optional(), fail_mode: z.enum(['open', 'closed']).optional() }).parse(req.body);
    const m = (await db.query(`UPDATE modules SET enabled=COALESCE($2, enabled), fail_mode=COALESCE($3, fail_mode) WHERE id=$1 RETURNING *`, [mid, b.enabled ?? null, b.fail_mode ?? null])).rows[0];
    if (!m) throw notFound('Module');
    if (m.webhook_id) await db.query(`UPDATE webhooks SET active=$2 WHERE id=$1`, [m.webhook_id, m.enabled]);
    // A disabled module's service account cannot call the API either.
    if (m.user_id) await db.query(`UPDATE users SET disabled=$2 WHERE id=$1`, [m.user_id, !m.enabled]);
    await audit(db, { actorId: a.id, ip: a.ip, action: b.enabled === undefined ? 'module.updated' : b.enabled ? 'module.enabled' : 'module.disabled', details: { id: mid, ...b } });
    return pub(m);
  });

  /** Re-reads the manifest (new version). Wider rights (write API, new hooks) leave the module disabled until re-enabled. */
  app.post('/api/modules/:id/refresh', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const cur = (await db.query(`SELECT * FROM modules WHERE id=$1`, [String((req.params as any).id)])).rows[0];
    if (!cur) throw notFound('Module');
    const m = await readManifest(cur.base_url);
    if (m.id !== cur.id) throw new HttpError(422, t('The manifest announces another module ({id})', { id: m.id }));
    const old = cur.manifest as Manifest;
    const wider = (old.api !== 'write' && m.api === 'write') || (old.api === 'none' && m.api !== 'none') || m.hooks.some((h) => !old.hooks.includes(h));
    if (m.api !== 'none' && !cur.user_id) throw new HttpError(422, t('This module now asks for API access: reinstall it'));
    await db.query(`UPDATE modules SET name=$2, version=$3, description=$4, manifest=$5, enabled=enabled AND NOT $6 WHERE id=$1`, [cur.id, m.name, m.version, m.description ?? null, JSON.stringify(m), wider]);
    if (cur.webhook_id) await db.query(`UPDATE webhooks SET events=$2, active=active AND NOT $3 WHERE id=$1`, [cur.webhook_id, m.events, wider]);
    if (cur.user_id) await db.query(`UPDATE api_tokens SET read_only=$2 WHERE user_id=$1`, [cur.user_id, m.api !== 'write']);
    if (cur.user_id && wider) await db.query(`UPDATE users SET disabled=TRUE WHERE id=$1`, [cur.user_id]);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'module.updated', details: { id: cur.id, from: cur.version, to: m.version, wider } });
    return { ok: true, version: m.version, disabled_for_review: wider && cur.enabled };
  });

  app.delete('/api/modules/:id', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const m = (await db.query(`DELETE FROM modules WHERE id=$1 RETURNING *`, [String((req.params as any).id)])).rows[0];
    if (!m) throw notFound('Module');
    if (m.webhook_id) await db.query(`DELETE FROM webhooks WHERE id=$1`, [m.webhook_id]);
    if (m.user_id) await db.query(`DELETE FROM users WHERE id=$1`, [m.user_id]);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'module.removed', details: { id: m.id } });
    return { ok: true };
  });
}
