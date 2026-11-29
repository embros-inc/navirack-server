/**
 * Resellers: a client the platform lets sell hosting under its own brand. One level only — a reseller
 * owns sub-clients, which cannot resell. Sub-clients are created on the plans the platform allowed,
 * within the reseller's client and site quotas, and never get a feature the reseller's plan lacks.
 * The reseller acts in a sub-client's space through a logged "connect as" session, so every existing
 * access rule applies unchanged.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, requireStaff } from '../app-context.js';
import { FEATURE_KEYS, type Feature } from '../lib/features.js';
import { audit, forbidden, HttpError, notFound, slugify } from '../lib/core.js';
import { createSession } from '../services/auth.js';
import { brandingFor } from '../services/branding.js';
import { createUser, setClientStatus, setCookie } from './api.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const id = z.coerce.number().int().positive();
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const LOGO = /^data:image\/(png|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/** WCAG contrast ratio between a colour and white text. */
export function contrastWithWhite(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const l = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  return 1.05 / (l + 0.05);
}

const brandingBody = z.object({
  product_name: z.string().trim().min(2).max(40),
  logo: z.string().max(140_000).regex(LOGO, 'Logo : image PNG, WebP ou SVG (100 Ko au plus)').nullable().default(null),
  primary_color: z.string().regex(/^#[0-9a-f]{6}$/i, 'Couleur au format #rrggbb')
    .refine((c) => contrastWithWhite(c) >= 4.5, 'Couleur trop claire : le texte blanc des boutons doit rester lisible (contraste 4,5:1)').nullable().default(null),
  support_email: z.string().email().nullable().default(null),
  support_url: z.string().url().startsWith('https://').nullable().default(null),
  hostnames: z.array(z.string().toLowerCase().regex(HOST, 'Nom d\'hôte invalide')).max(5).default([]),
});

type Q = { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> };

/** Refuses a plan the platform did not allow the reseller to offer. */
export async function assertResellerOffersPlan(q: Q, resellerId: number, planId: number) {
  if (!(await q.query(`SELECT 1 FROM reseller_plans WHERE reseller_id=$1 AND plan_id=$2`, [resellerId, planId])).rows.length) throw new HttpError(422, 'Forfait non proposé à votre compte revendeur');
}

/** Refuses a new sub-client beyond the reseller's client quota. */
export async function assertResellerClientQuota(q: Q, r: { id: number; reseller_max_clients: number | null }) {
  const n = (await q.query(`SELECT count(*)::int AS n FROM clients WHERE parent_id=$1`, [r.id])).rows[0].n;
  if (r.reseller_max_clients != null && n >= r.reseller_max_clients) throw new HttpError(409, `Quota de clients atteint (${r.reseller_max_clients})`);
}

/**
 * A plan change never goes below what the client already uses: sites, mailboxes, and the disk of each
 * environment (latest sample of the last 24 h).
 */
export async function assertPlanFits(q: Q, clientId: number, planId: number) {
  const p = (await q.query(`SELECT * FROM plans WHERE id=$1`, [planId])).rows[0];
  if (!p) throw new HttpError(422, 'Forfait inconnu');
  const n = (await q.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [clientId])).rows[0].n;
  if (n > p.max_sites) throw new HttpError(409, `Ce client a ${n} sites : le forfait choisi n'en permet que ${p.max_sites}`, { usage: 'sites', used: n, max: p.max_sites });
  const m = (await q.query(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE d.client_id=$1`, [clientId])).rows[0].n;
  if (m > p.mailboxes_max) throw new HttpError(409, `Ce client a ${m} boîtes mail : le forfait choisi n'en permet que ${p.mailboxes_max}`, { usage: 'mailboxes', used: m, max: p.mailboxes_max });
  const disk = (await q.query(
    `SELECT COALESCE(max(disk_mb),0)::int AS n FROM (SELECT DISTINCT ON (u.environment_id) u.disk_mb FROM usage_samples u JOIN environments e ON e.id=u.environment_id JOIN sites s ON s.id=e.site_id
      WHERE s.client_id=$1 AND u.at > now() - interval '24 hours' ORDER BY u.environment_id, u.at DESC) x`, [clientId])).rows[0].n;
  if (disk > p.disk_mb) throw new HttpError(409, `Un site de ce client occupe ${disk} Mo : le forfait choisi n'en permet que ${p.disk_mb}`, { usage: 'disk_mb', used: disk, max: p.disk_mb });
  return p;
}

export function registerResellers(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  /** The reseller the actor owns, acting in its own name (not while connected as someone else). */
  async function myReseller(a: Actor) {
    if (!a.clientId || a.clientRole !== 'owner' || a.impersonatorId || a.token) throw forbidden();
    const r = (await db.query(`SELECT c.*, p.disabled_features AS plan_disabled FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1 AND c.is_reseller`, [a.clientId])).rows[0];
    if (!r) throw forbidden();
    if (r.status !== 'active') throw new HttpError(409, 'Compte revendeur suspendu');
    return r;
  }
  async function subClient(rid: number, cid: number) {
    const c = (await db.query(`SELECT * FROM clients WHERE id=$1 AND parent_id=$2`, [cid, rid])).rows[0];
    if (!c) throw notFound('Client');
    return c;
  }
  async function saveBranding(clientId: number | null, b: z.infer<typeof brandingBody>) {
    for (const h of b.hostnames) {
      const taken = (await db.query(`SELECT 1 FROM brandings WHERE $1 = ANY(hostnames) AND client_id IS DISTINCT FROM $2`, [h, clientId])).rows.length;
      if (taken) throw new HttpError(409, `Nom d'hôte déjà utilisé : ${h}`);
    }
    const vals = [b.product_name, b.logo, b.primary_color, b.support_email, b.support_url, b.hostnames];
    const upd = clientId === null
      ? await db.query(`UPDATE brandings SET product_name=$1, logo=$2, primary_color=$3, support_email=$4, support_url=$5, hostnames=$6, updated_at=now() WHERE client_id IS NULL RETURNING *`, vals)
      : await db.query(`UPDATE brandings SET product_name=$1, logo=$2, primary_color=$3, support_email=$4, support_url=$5, hostnames=$6, updated_at=now() WHERE client_id=$7 RETURNING *`, [...vals, clientId]);
    if (upd.rows[0]) return upd.rows[0];
    return (await db.query(`INSERT INTO brandings (product_name, logo, primary_color, support_email, support_url, hostnames, client_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [...vals, clientId])).rows[0];
  }

  // ---------------------------------------------------------------- platform side
  app.put('/api/clients/:id/reseller', async (req) => {
    const a = me(req); requireStaff(a);
    const cid = id.parse((req.params as any).id);
    const b = z.object({
      enabled: z.boolean(), max_clients: z.number().int().min(1).max(10_000).nullable().default(null),
      max_sites: z.number().int().min(1).max(100_000).nullable().default(null), plan_ids: z.array(z.number().int()).max(50).default([]),
    }).parse(req.body);
    const c = (await db.query(`SELECT * FROM clients WHERE id=$1`, [cid])).rows[0];
    if (!c) throw notFound('Client');
    if (b.enabled && c.parent_id) throw new HttpError(422, 'Un client d\'un revendeur ne peut pas revendre (un seul niveau)');
    if (!b.enabled && (await db.query(`SELECT 1 FROM clients WHERE parent_id=$1 LIMIT 1`, [cid])).rows.length) throw new HttpError(409, 'Ce revendeur a encore des clients : transférez-les ou supprimez-les d\'abord');
    if (b.enabled && !b.plan_ids.length) throw new HttpError(422, 'Choisissez au moins un forfait que le revendeur pourra proposer');
    await db.tx(async (q) => {
      await q.query(`UPDATE clients SET is_reseller=$2, reseller_max_clients=$3, reseller_max_sites=$4 WHERE id=$1`, [cid, b.enabled, b.max_clients, b.max_sites]);
      await q.query(`DELETE FROM reseller_plans WHERE reseller_id=$1`, [cid]);
      for (const p of b.enabled ? b.plan_ids : []) await q.query(`INSERT INTO reseller_plans (reseller_id, plan_id) SELECT $1, id FROM plans WHERE id=$2`, [cid, p]);
      await audit(q, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: cid, action: b.enabled ? 'reseller.enabled' : 'reseller.disabled', details: b });
    });
    return { ok: true };
  });

  app.get('/api/clients/:id/reseller', async (req) => {
    requireStaff(me(req));
    const cid = id.parse((req.params as any).id);
    const c = (await db.query(`SELECT is_reseller, reseller_max_clients, reseller_max_sites FROM clients WHERE id=$1`, [cid])).rows[0];
    if (!c) throw notFound('Client');
    const plan_ids = (await db.query(`SELECT plan_id FROM reseller_plans WHERE reseller_id=$1 ORDER BY plan_id`, [cid])).rows.map((r) => r.plan_id);
    const clients = (await db.query(`SELECT id, name, status FROM clients WHERE parent_id=$1 ORDER BY name`, [cid])).rows;
    return { ...c, plan_ids, clients };
  });

  app.get('/api/branding/platform', async (req) => { requireStaff(me(req)); return (await db.query(`SELECT * FROM brandings WHERE client_id IS NULL`)).rows[0] ?? null; });
  app.put('/api/branding/platform', async (req) => {
    const a = me(req); if (a.role !== 'superadmin') throw forbidden();
    const r = await saveBranding(null, brandingBody.parse(req.body));
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'branding.updated', details: { scope: 'platform', product_name: r.product_name } });
    return r;
  });

  // ---------------------------------------------------------------- reseller side
  app.get('/api/reseller', async (req) => {
    const r = await myReseller(me(req));
    const clients = (await db.query(`SELECT c.id, c.name, c.slug, c.status, c.plan_id, p.name AS plan_name, c.disabled_features, c.created_at,
                                            (SELECT count(*)::int FROM sites s WHERE s.client_id=c.id) AS sites,
                                            (SELECT email FROM users u WHERE u.client_id=c.id AND u.client_role='owner' ORDER BY u.id LIMIT 1) AS owner_email
                                       FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.parent_id=$1 ORDER BY c.name`, [r.id])).rows;
    const plans = (await db.query(`SELECT p.id, p.name, p.max_sites, p.memory_mb, p.disk_mb FROM reseller_plans rp JOIN plans p ON p.id=rp.plan_id WHERE rp.reseller_id=$1 ORDER BY p.name`, [r.id])).rows;
    const sites = (await db.query(`SELECT count(*)::int AS n FROM sites s JOIN clients k ON k.id=s.client_id WHERE k.id=$1 OR k.parent_id=$1`, [r.id])).rows[0].n;
    const branding = (await db.query(`SELECT * FROM brandings WHERE client_id=$1`, [r.id])).rows[0] ?? null;
    return {
      reseller: { id: r.id, name: r.name },
      quotas: { clients: { used: clients.length, max: r.reseller_max_clients }, sites: { used: sites, max: r.reseller_max_sites } },
      plans, clients, branding,
      // Features the reseller may hand out: those of its own plan.
      features: FEATURE_KEYS.filter((f) => !(r.plan_disabled ?? []).includes(f) && !(r.disabled_features ?? []).includes(f)),
    };
  });

  app.post('/api/reseller/clients', async (req) => {
    const a = me(req); const r = await myReseller(a);
    const b = z.object({ name: z.string().trim().min(2).max(80), plan_id: z.number().int(), owner: z.object({ name: z.string().trim().min(2), email: z.string().email() }),
      disabled_features: z.array(z.enum(FEATURE_KEYS as [Feature, ...Feature[]])).max(20).default([]) }).parse(req.body);
    await assertResellerOffersPlan(db, r.id, b.plan_id);
    await assertResellerClientQuota(db, r);
    return db.tx(async (q) => {
      let slug = slugify(b.name);
      if ((await q.query(`SELECT 1 FROM clients WHERE slug=$1`, [slug])).rows.length) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
      const client = (await q.query(`INSERT INTO clients (name, slug, plan_id, parent_id, disabled_features) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, slug, status, plan_id`, [b.name, slug, b.plan_id, r.id, b.disabled_features])).rows[0];
      const user = await createUser(q, { ...b.owner, role: 'client', clientId: client.id, clientRole: 'owner' });
      await audit(q, { actorId: a.id, ip: a.ip, clientId: client.id, action: 'client.created', details: { name: b.name, reseller: r.id } });
      return { client, owner: { id: user.id, email: user.email }, initialPassword: user.initialPassword };
    });
  });

  app.patch('/api/reseller/clients/:id', async (req) => {
    const a = me(req); const r = await myReseller(a);
    const c = await subClient(r.id, id.parse((req.params as any).id));
    const b = z.object({ plan_id: z.number().int().optional(), disabled_features: z.array(z.enum(FEATURE_KEYS as [Feature, ...Feature[]])).max(20).optional() }).parse(req.body);
    if (b.plan_id !== undefined) {
      await assertResellerOffersPlan(db, r.id, b.plan_id);
      await assertPlanFits(db, c.id, b.plan_id);
    }
    await db.query(`UPDATE clients SET plan_id=COALESCE($2, plan_id), disabled_features=COALESCE($3, disabled_features) WHERE id=$1`, [c.id, b.plan_id ?? null, b.disabled_features ?? null]);
    await audit(db, { actorId: a.id, ip: a.ip, clientId: c.id, action: 'client.updated', details: b });
    return { ok: true };
  });

  app.post('/api/reseller/clients/:id/status', async (req) => {
    const a = me(req); const r = await myReseller(a);
    const c = await subClient(r.id, id.parse((req.params as any).id));
    const b = z.object({ status: z.enum(['active', 'suspended']), reason: z.string().trim().min(3).max(300) }).parse(req.body);
    const out = await setClientStatus(ctx, a, c.id, b.status, b.reason);
    return { id: out.id, status: out.status };
  });

  app.post('/api/reseller/clients/:id/impersonate', async (req, reply) => {
    const a = me(req); const r = await myReseller(a);
    const c = await subClient(r.id, id.parse((req.params as any).id));
    const owner = (await db.query(`SELECT * FROM users WHERE client_id=$1 AND client_role='owner' AND NOT disabled ORDER BY id LIMIT 1`, [c.id])).rows[0];
    if (!owner) throw new HttpError(409, 'Ce client n\'a pas de propriétaire actif');
    await audit(db, { actorId: a.id, ip: a.ip, clientId: c.id, action: 'auth.impersonate', details: { userId: owner.id, email: owner.email, reseller: r.id } });
    setCookie(reply, await createSession(db, owner.id, req.ip, 1, a.id), 1);
    return { ok: true };
  });

  app.put('/api/reseller/branding', async (req) => {
    const a = me(req); const r = await myReseller(a);
    const row = await saveBranding(r.id, brandingBody.parse(req.body));
    await audit(db, { actorId: a.id, ip: a.ip, clientId: r.id, action: 'branding.updated', details: { scope: 'reseller', product_name: row.product_name, hostnames: row.hostnames } });
    return row;
  });

  app.get('/api/branding/preview', async (req) => {
    const a = me(req);
    return brandingFor(db, isStaff(a) ? null : a.clientId);
  });
}
