/**
 * Provisioning API for billing systems (WHMCS first, Blesta/HostBill later): create, suspend, unsuspend,
 * terminate, change plan, usage report and one-time sign-on links.
 *
 * Callers: staff (an API token of a superadmin or technician; module service accounts excluded), acting on
 * top-level clients; or a reseller owner, acting only on its own sub-clients with the reseller rules (plans the
 * platform allowed, client quota, account active). Accounts are addressed by external_ref, the billing system's
 * service id, unique within that scope; every write is idempotent so a billing system can retry safely.
 * Read-only tokens are refused on writes by the API token hook (routes/api.ts).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import { audit, forbidden, HttpError, notFound, sha256, slugify } from '../lib/core.js';
import { createSession } from '../services/auth.js';
import { createDeployment, enqueue } from '../services/operations.js';
import { createSite, createUser, setClientStatus, setCookie } from './api.js';
import { assertPlanFits, assertResellerClientQuota, assertResellerOffersPlan } from './resellers.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(422, 'Données invalides', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
};

export const SSO_TTL_SECONDS = 60;
export const DEFAULT_KEEP_DAYS = 30;
const ref = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,64}$/, 'Référence externe : 1 à 64 caractères A-Z a-z 0-9 . _ : -');
const planRef = { plan_id: z.number().int().positive().optional(), plan: z.string().trim().min(1).max(40).optional() };
const hasPlan = (b: { plan_id?: number; plan?: string }) => b.plan_id !== undefined || b.plan !== undefined;

interface Scope { resellerId: number | null; reseller: any | null }

export function registerProvisioning(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  /** Who is calling, and which clients it may provision. */
  async function scopeOf(a: Actor): Promise<Scope> {
    if (a.impersonatorId || a.service) throw forbidden();
    if (isStaff(a)) return { resellerId: null, reseller: null };
    if (a.role !== 'client' || a.clientRole !== 'owner' || !a.clientId) throw forbidden();
    const r = (await db.query(`SELECT * FROM clients WHERE id=$1 AND is_reseller`, [a.clientId])).rows[0];
    if (!r) throw forbidden();
    if (r.status !== 'active') throw new HttpError(409, 'Compte revendeur suspendu');
    return { resellerId: r.id, reseller: r };
  }

  const findAccount = async (s: Scope, externalRef: string) => (await db.query(
    `SELECT c.*, p.name AS plan_name FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.external_ref=$1 AND COALESCE(c.parent_id,0)=$2`,
    [externalRef, s.resellerId ?? 0])).rows[0] ?? null;

  async function account(req: FastifyRequest) {
    const a = me(req);
    const s = await scopeOf(a);
    const c = await findAccount(s, parse(ref, (req.params as any).ref));
    // Another scope's account is reported as missing, never as forbidden.
    if (!c) throw notFound('Compte');
    return { a, s, c };
  }

  async function resolvePlan(s: Scope, b: { plan_id?: number; plan?: string }) {
    const p = b.plan_id !== undefined
      ? (await db.query(`SELECT * FROM plans WHERE id=$1`, [b.plan_id])).rows[0]
      : (await db.query(`SELECT * FROM plans WHERE lower(name)=lower($1)`, [b.plan])).rows[0];
    if (!p) throw new HttpError(422, 'Forfait inconnu');
    if (s.resellerId) await assertResellerOffersPlan(db, s.resellerId, p.id);
    return p;
  }

  const view = (c: any) => ({ id: c.id, external_ref: c.external_ref, name: c.name, slug: c.slug, status: c.status, plan_id: c.plan_id, plan_name: c.plan_name,
    parent_id: c.parent_id, terminated_at: c.terminated_at ?? null, purge_after: c.purge_after ?? null });
  const refresh = async (cid: number) => view((await db.query(`SELECT c.*, p.name AS plan_name FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [cid])).rows[0]);
  const ownerOf = async (cid: number) => (await db.query(`SELECT * FROM users WHERE client_id=$1 AND client_role='owner' AND NOT disabled ORDER BY id LIMIT 1`, [cid])).rows[0] ?? null;
  const assertNotTerminated = (c: any) => { if (c.status === 'terminated') throw new HttpError(409, 'Compte résilié : seule l\'équipe de la plateforme peut le reprendre ou le supprimer'); };

  async function usageOf(c: any) {
    const p = (await db.query(`SELECT * FROM plans WHERE id=$1`, [c.plan_id])).rows[0];
    const envs = (await db.query(`SELECT count(*)::int AS n FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1`, [c.id])).rows[0].n;
    const disk = (await db.query(
      `SELECT COALESCE(sum(disk_mb),0)::int AS n FROM (SELECT DISTINCT ON (u.environment_id) u.disk_mb FROM usage_samples u JOIN environments e ON e.id=u.environment_id
         JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1 AND u.at > now() - interval '24 hours' ORDER BY u.environment_id, u.at DESC) x`, [c.id])).rows[0].n;
    const sites = (await db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [c.id])).rows[0].n;
    const mailboxes = (await db.query(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE d.client_id=$1`, [c.id])).rows[0].n;
    return {
      external_ref: c.external_ref, status: c.status,
      disk_mb: disk,
      // The plan's disk limit applies to each environment.
      disk_limit_mb: p.disk_mb * Math.max(1, envs), disk_limit_mb_per_environment: p.disk_mb,
      // Bandwidth is not metered yet: null means "unknown", not zero.
      bandwidth_mb: null as number | null, bandwidth_limit_mb: null as number | null,
      sites, sites_max: p.max_sites, environments: envs, mailboxes, mailboxes_max: p.mailboxes_max,
      measured_at: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------- connection test and catalogue
  app.get('/api/provisioning/plans', async (req) => {
    const s = await scopeOf(me(req));
    const plans = s.resellerId
      ? (await db.query(`SELECT p.id, p.name, p.max_sites, p.disk_mb, p.memory_mb, p.mailboxes_max FROM reseller_plans rp JOIN plans p ON p.id=rp.plan_id WHERE rp.reseller_id=$1 ORDER BY p.name`, [s.resellerId])).rows
      : (await db.query(`SELECT id, name, max_sites, disk_mb, memory_mb, mailboxes_max FROM plans ORDER BY name`)).rows;
    return { scope: s.resellerId ? 'reseller' : 'platform', plans, packs: [...ctx.packs.values()].filter((p) => p.modes.includes('files')).map((p) => ({ id: p.id, name: p.name })) };
  });

  // ---------------------------------------------------------------- create (idempotent on external_ref)
  app.post('/api/provisioning/accounts', async (req) => {
    const a = me(req);
    const s = await scopeOf(a);
    const b = parse(z.object({
      external_ref: ref, name: z.string().trim().min(2).max(80),
      owner: z.object({ name: z.string().trim().min(2).max(80), email: z.string().email() }),
      ...planRef,
      site: z.object({ runtime_pack: z.string().min(1), domain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i).optional(), name: z.string().trim().min(2).max(60).optional() }).optional(),
    }).refine(hasPlan, { message: 'plan_id ou plan requis', path: ['plan_id'] }), req.body);

    let created = false;
    let initialPassword: string | undefined;
    let c = await findAccount(s, b.external_ref);
    if (c) assertNotTerminated(c);
    else {
      const plan = await resolvePlan(s, b);
      if (s.reseller) await assertResellerClientQuota(db, s.reseller);
      try {
        const out = await db.tx(async (q) => {
          let slug = slugify(b.name);
          if ((await q.query(`SELECT 1 FROM clients WHERE slug=$1`, [slug])).rows.length) slug = `${slug}-${randomBytes(3).toString('hex')}`;
          const row = (await q.query(`INSERT INTO clients (name, slug, plan_id, parent_id, external_ref) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [b.name, slug, plan.id, s.resellerId, b.external_ref])).rows[0];
          const user = await createUser(q, { ...b.owner, role: 'client', clientId: row.id, clientRole: 'owner' });
          await audit(q, { actorId: a.id, ip: a.ip, clientId: row.id, action: 'client.created',
            details: { name: b.name, external_ref: b.external_ref, via: 'provisioning', ...(s.resellerId ? { reseller: s.resellerId } : {}) } });
          return user.initialPassword as string;
        });
        created = true; initialPassword = out;
      } catch (e: any) {
        // A concurrent retry won the race on the unique (scope, external_ref) index: answer with its account.
        if (e?.code !== '23505' || !(await findAccount(s, b.external_ref))) throw e;
      }
      c = await findAccount(s, b.external_ref);
    }
    const owner = await ownerOf(c.id);

    // First site: created once; a retry after a failed site creation tries again.
    let site: any = null; let siteError: string | null = null;
    const existing = (await db.query(`SELECT s.id, s.name, (SELECT json_agg(e.domains->>0) FROM environments e WHERE e.site_id=s.id) AS domains FROM sites s WHERE s.client_id=$1 ORDER BY s.id LIMIT 1`, [c.id])).rows[0];
    if (existing) site = { id: existing.id, name: existing.name, domains: existing.domains ?? [] };
    else if (b.site && c.status === 'active') {
      // A reseller acts in its sub-client's space as a logged "connect as" would: the client's own rules apply.
      const actor: Actor = s.resellerId && owner
        ? { id: owner.id, email: owner.email, name: owner.name, role: 'client', clientId: c.id, clientRole: 'owner', impersonatorId: a.id, ip: a.ip }
        : a;
      try {
        const r = await createSite(ctx, actor, { client_id: c.id, name: b.site.name ?? b.site.domain ?? 'Site principal', runtime_pack: b.site.runtime_pack, mode: 'files', domain: b.site.domain });
        site = { id: r.site.id, name: r.site.name, environment_id: r.environment.id, domains: r.environment.domains };
      } catch (e: any) {
        if (!(e instanceof HttpError)) throw e;
        siteError = e.message;
      }
    }
    return { created, account: view(c), owner: owner ? { id: owner.id, email: owner.email } : null,
      ...(initialPassword ? { initialPassword } : {}), site, ...(siteError ? { site_error: siteError } : {}) };
  });

  app.get('/api/provisioning/accounts/:ref', async (req) => {
    const { c } = await account(req);
    const owner = await ownerOf(c.id);
    return { ...view(c), owner: owner ? { id: owner.id, email: owner.email } : null };
  });

  // ---------------------------------------------------------------- suspend / unsuspend
  const reasonBody = (fallback: string) => z.object({ reason: z.string().trim().min(3).max(300).default(fallback) });

  app.post('/api/provisioning/accounts/:ref/suspend', async (req) => {
    const { a, c } = await account(req);
    const b = parse(reasonBody('Suspendu par le système de facturation'), req.body ?? {});
    assertNotTerminated(c);
    // Suspended by the billing system in its own name: reactivating a reseller must not bring it back.
    await db.query(`UPDATE clients SET suspended_via_parent=FALSE WHERE id=$1`, [c.id]);
    if (c.status === 'suspended') return { ...(await refresh(c.id)), already: true };
    await setClientStatus(ctx, a, c.id, 'suspended', b.reason);
    return { ...(await refresh(c.id)), already: false };
  });

  app.post('/api/provisioning/accounts/:ref/unsuspend', async (req) => {
    const { a, c } = await account(req);
    const b = parse(reasonBody('Réactivé par le système de facturation'), req.body ?? {});
    assertNotTerminated(c);
    if (c.status === 'active') return { ...(await refresh(c.id)), already: true };
    if (c.parent_id && (await db.query(`SELECT status FROM clients WHERE id=$1`, [c.parent_id])).rows[0]?.status !== 'active') throw new HttpError(409, 'Compte revendeur suspendu');
    await setClientStatus(ctx, a, c.id, 'active', b.reason);
    return { ...(await refresh(c.id)), already: false };
  });

  // ---------------------------------------------------------------- terminate (soft)
  app.post('/api/provisioning/accounts/:ref/terminate', async (req) => {
    const { a, c } = await account(req);
    const b = parse(z.object({ reason: z.string().trim().min(3).max(300).default('Résilié par le système de facturation'), keep_days: z.number().int().min(1).max(365).default(DEFAULT_KEEP_DAYS) }), req.body ?? {});
    if (c.status === 'terminated') return { ...(await refresh(c.id)), already: true, final_backups: [] };
    // Final backup first: operations run in order per environment, so it is taken before the sites stop.
    const backups: number[] = [];
    for (const e of (await db.query(`SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1 AND e.orchestrator_ref IS NOT NULL ORDER BY e.id`, [c.id])).rows) {
      const bk = (await db.query(`INSERT INTO backups (environment_id, kind, note, created_by, retain_until) VALUES ($1,'manual',$2,$3, now() + ($4 || ' days')::interval) RETURNING id`,
        [e.id, 'Sauvegarde finale avant résiliation', a.id, String(b.keep_days)])).rows[0];
      await enqueue(db, e.id, 'backup', { backupId: bk.id }, a.id);
      backups.push(bk.id);
    }
    if (c.status === 'active') await setClientStatus(ctx, a, c.id, 'suspended', b.reason);
    await db.query(`UPDATE clients SET status='terminated', suspended_via_parent=FALSE, terminated_at=now(), purge_after=now() + ($2 || ' days')::interval WHERE id=$1`, [c.id, String(b.keep_days)]);
    // The client's users can no longer sign in; data stays until a staff member deletes it.
    await db.query(`UPDATE users SET disabled=TRUE WHERE client_id=$1`, [c.id]);
    await db.query(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE client_id=$1)`, [c.id]);
    await db.query(`DELETE FROM sso_tokens WHERE used_at IS NULL AND user_id IN (SELECT id FROM users WHERE client_id=$1)`, [c.id]);
    await audit(db, { actorId: a.id, ip: a.ip, clientId: c.id, action: 'client.terminated', details: { reason: b.reason, keep_days: b.keep_days, external_ref: c.external_ref, final_backups: backups } });
    return { ...(await refresh(c.id)), already: false, final_backups: backups };
  });

  // ---------------------------------------------------------------- change plan
  app.post('/api/provisioning/accounts/:ref/plan', async (req) => {
    const { a, s, c } = await account(req);
    const b = parse(z.object(planRef).refine(hasPlan, { message: 'plan_id ou plan requis', path: ['plan_id'] }), req.body);
    assertNotTerminated(c);
    const p = await resolvePlan(s, b);
    if (p.id === c.plan_id) return { ...(await refresh(c.id)), changed: false, deployments: 0 };
    await assertPlanFits(db, c.id, p.id);
    await db.query(`UPDATE clients SET plan_id=$2 WHERE id=$1`, [c.id, p.id]);
    await audit(db, { actorId: a.id, ip: a.ip, clientId: c.id, action: 'client.plan_changed', details: { from: c.plan_id, to: p.id, external_ref: c.external_ref } });
    // New limits are applied by the engine at the next deployment: redeploy what runs.
    let deployments = 0;
    if (c.status === 'active') {
      for (const e of (await db.query(`SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1 AND e.orchestrator_ref IS NOT NULL`, [c.id])).rows) {
        await createDeployment(ctx, e.id, { trigger: 'config', authorId: a.id }); deployments++;
      }
    }
    return { ...(await refresh(c.id)), changed: true, deployments };
  });

  // ---------------------------------------------------------------- usage
  app.get('/api/provisioning/accounts/:ref/usage', async (req) => {
    const { c } = await account(req);
    return usageOf(c);
  });

  app.get('/api/provisioning/usage', async (req) => {
    const s = await scopeOf(me(req));
    const rows = (await db.query(`SELECT * FROM clients WHERE external_ref IS NOT NULL AND COALESCE(parent_id,0)=$1 ORDER BY id`, [s.resellerId ?? 0])).rows;
    const out = [];
    for (const c of rows) out.push(await usageOf(c));
    return out;
  });

  // ---------------------------------------------------------------- single sign-on
  app.post('/api/provisioning/accounts/:ref/sso', async (req) => {
    const { a, s, c } = await account(req);
    assertNotTerminated(c);
    const target = await ownerOf(c.id);
    if (!target) throw new HttpError(409, 'Ce compte n\'a pas de propriétaire actif');
    // Never a door into a staff account, whatever the data says.
    if (target.role !== 'client' || target.is_service) throw new HttpError(403, 'Connexion directe refusée pour ce compte');
    await db.query(`DELETE FROM sso_tokens WHERE expires_at < now() - interval '1 day'`);
    const token = randomBytes(32).toString('base64url');
    const row = (await db.query(`INSERT INTO sso_tokens (token_hash, user_id, issued_by, issuer_ip, expires_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' seconds')::interval) RETURNING id, expires_at`,
      [sha256(token), target.id, a.id, a.ip, String(SSO_TTL_SECONDS)])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, clientId: c.id, action: 'auth.sso_issued', details: { sso_id: row.id, user_id: target.id, email: target.email, external_ref: c.external_ref } });
    // A reseller's link opens on its white-label host name when it has one.
    const host = s.resellerId ? (await db.query(`SELECT hostnames FROM brandings WHERE client_id=$1`, [s.resellerId])).rows[0]?.hostnames?.[0] : null;
    const base = host ? `https://${host}` : ctx.cfg.publicUrl.replace(/\/+$/, '');
    return { url: `${base}/api/auth/sso?token=${token}`, expires_at: row.expires_at, expires_in: SSO_TTL_SECONDS };
  });

  /** Opened by the user's browser: consumes the link once, opens a normal session, lands on the dashboard. */
  app.get('/api/auth/sso', async (req, reply) => {
    const token = typeof (req.query as any)?.token === 'string' ? (req.query as any).token as string : '';
    const used = token ? (await db.query(
      `UPDATE sso_tokens SET used_at=now(), used_ip=$2 WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING id, user_id, issued_by`,
      [sha256(token), req.ip])).rows[0] : null;
    const user = used ? (await db.query(`SELECT * FROM users WHERE id=$1 AND role='client' AND NOT disabled AND NOT is_service`, [used.user_id])).rows[0] : null;
    if (!used || !user) {
      await audit(db, { actorId: user?.id ?? null, action: 'auth.sso_failed', details: { reason: used ? 'user' : 'invalid_or_expired' }, ip: req.ip });
      return reply.redirect('/login?sso=invalid', 302);
    }
    setCookie(reply, await createSession(db, user.id, req.ip, ctx.cfg.sessionTtlHours), ctx.cfg.sessionTtlHours);
    await audit(db, { actorId: user.id, clientId: user.client_id, action: 'auth.login', details: { email: user.email, method: 'sso', sso_id: used.id, issued_by: used.issued_by }, ip: req.ip });
    return reply.redirect('/', 302);
  });
}
