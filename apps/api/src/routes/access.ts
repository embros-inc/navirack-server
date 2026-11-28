import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, HttpError, notFound, randomPassword } from '../lib/core.js';
import { hashPassword, verifyPassword } from '../services/auth.js';
import { accountUsername, requireFeature } from './api.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const id = z.coerce.number().int().positive();
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

const accountBody = z.object({
  kind: z.enum(['sftp', 'ssh']),
  label: z.string().max(60).optional(),
  root_path: z.string().regex(/^\/[A-Za-z0-9._\/-]*$/).refine((p) => !p.includes('..'), 'chemin invalide').default('/'),
  permission: z.enum(['ro', 'rw', 'rw-nodelete']).default('rw'),
  auth: z.enum(['password', 'key', 'both']).default('password'),
  public_keys: z.array(z.string().regex(/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]+( .*)?$/)).max(10).default([]),
  expires_at: z.string().datetime().nullable().optional(),
  allowed_ips: z.array(z.string().max(45)).max(20).default([]),
});

function publicAccount(r: any) {
  const { password_hash, ...rest } = r;
  return { ...rest, has_password: !!password_hash };
}

export function registerAccess(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/environments/:id/access', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'files');
    const accounts = (await db.query(`SELECT * FROM access_accounts WHERE environment_id=$1 ORDER BY id`, [env.id])).rows.map(publicAccount);
    const sessions = (await db.query(`SELECT s.*, a.username FROM access_sessions s LEFT JOIN access_accounts a ON a.id=s.account_id WHERE s.environment_id=$1 ORDER BY s.id DESC LIMIT 50`, [env.id])).rows;
    return { accounts, sessions, hosts: { sftp: ctx.cfg.sftpHost, ssh: ctx.cfg.sshHost } };
  });

  app.post('/api/environments/:id/access', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'access.manage');
    const b = accountBody.parse(req.body);
    if (b.kind === 'ssh') { await envFor(db, a, env.id, 'ssh'); if (a.role === 'client') await requireFeature(db, env.client_id, 'ssh'); }
    if (b.auth !== 'password' && !b.public_keys.length) throw new HttpError(422, 'Ajoutez au moins une clé publique');
    let n = Number((await db.query(`SELECT count(*)::int AS n FROM access_accounts WHERE environment_id=$1`, [env.id])).rows[0].n) + 1;
    let username = accountUsername(env.slug, env.id, `${b.kind}${n}`);
    while ((await db.query(`SELECT 1 FROM access_accounts WHERE username=$1`, [username])).rows.length) username = accountUsername(env.slug, env.id, `${b.kind}${++n}`);
    const password = b.auth === 'key' ? null : randomPassword(20);
    const row = (await db.query(
      `INSERT INTO access_accounts (environment_id, kind, username, label, password_hash, public_keys, root_path, permission, expires_at, allowed_ips, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [env.id, b.kind, username, b.label ?? null, password ? await hashPassword(password) : null, JSON.stringify(b.public_keys), b.root_path,
        b.permission, b.expires_at ?? null, JSON.stringify(b.allowed_ips), a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id,
      action: 'access.created', details: { username, kind: b.kind, root: b.root_path, permission: b.permission } });
    const host = b.kind === 'ssh' ? ctx.cfg.sshHost : ctx.cfg.sftpHost;
    return { account: publicAccount(row), password, shownOnce: !!password, connection: { host, port: 22, username, command: b.kind === 'ssh' ? `ssh ${username}@${host}` : `sftp ${username}@${host}` } };
  });

  const loadAccount = async (a: Actor, accId: number) => {
    const acc = (await db.query(`SELECT * FROM access_accounts WHERE id=$1`, [accId])).rows[0];
    if (!acc) throw notFound('Compte');
    const env = await envFor(db, a, acc.environment_id, 'access.manage');
    return { acc, env };
  };

  app.patch('/api/access/:id', async (req) => {
    const a = me(req);
    const { acc, env } = await loadAccount(a, id.parse((req.params as any).id));
    const b = z.object({
      status: z.enum(['active', 'suspended']).optional(), permission: z.enum(['ro', 'rw', 'rw-nodelete']).optional(),
      expires_at: z.string().datetime().nullable().optional(), public_keys: accountBody.shape.public_keys.optional(),
      allowed_ips: accountBody.shape.allowed_ips.optional(), label: z.string().max(60).optional(),
    }).parse(req.body);
    if (b.status === 'active' && env.client_status !== 'active') throw new HttpError(409, 'Client suspendu');
    const sets: string[] = []; const vals: unknown[] = [acc.id];
    for (const [k, v] of Object.entries(b)) { vals.push(Array.isArray(v) ? JSON.stringify(v) : v); sets.push(`${k}=$${vals.length}`); }
    if (b.status === 'active') sets.push('failed_logins=0', 'locked_until=NULL');
    const row = sets.length ? (await db.query(`UPDATE access_accounts SET ${sets.join(', ')} WHERE id=$1 RETURNING *`, vals)).rows[0] : acc;
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'access.updated', details: { username: acc.username, fields: Object.keys(b) } });
    return publicAccount(row);
  });

  app.post('/api/access/:id/reset-password', async (req) => {
    const a = me(req);
    const { acc, env } = await loadAccount(a, id.parse((req.params as any).id));
    const password = randomPassword(20);
    await db.query(`UPDATE access_accounts SET password_hash=$2, failed_logins=0, locked_until=NULL WHERE id=$1`, [acc.id, await hashPassword(password)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'access.password_reset', details: { username: acc.username } });
    return { username: acc.username, password, shownOnce: true };
  });

  app.delete('/api/access/:id', async (req) => {
    const a = me(req);
    const { acc, env } = await loadAccount(a, id.parse((req.params as any).id));
    if (acc.is_primary) throw new HttpError(409, 'Le compte principal ne peut pas être supprimé (suspendez-le)');
    await db.query(`DELETE FROM access_accounts WHERE id=$1`, [acc.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'access.deleted', details: { username: acc.username } });
    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // Gateway hooks. The panel is the single source of truth for file and shell access:
  // SFTPGo (external auth hook) and ContainerSSH (auth + config webhooks) ask us on every login.
  // -------------------------------------------------------------------------
  const checkHookSecret = (req: FastifyRequest) => {
    // Header preferred; path form /hooks/k/<secret>/… for gateways that cannot send custom headers.
    const got = Buffer.from(String(req.headers['x-gsm-hook-secret'] ?? (req.params as { key?: string })?.key ?? ''));
    const want = Buffer.from(ctx.cfg.hookSecret);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'hook secret invalide');
  };

  type Handler = (req: FastifyRequest, reply: FastifyReply) => unknown;
  const hook = (path: string, h: Handler) => { app.post(`/hooks${path}`, h); app.post(`/hooks/k/:key${path}`, h); };

  /** Shared credential check for both gateways. Returns the account + environment, or null. */
  async function authenticate(username: string, cred: { password?: string; publicKey?: string }, protocol: string, ip: string | null, port: number | null) {
    const row = (await db.query(
      `SELECT a.*, e.slug AS env_slug, e.status AS env_status, e.runtime_branch, e.runtime_variant, e.orchestrator_ref, e.env_vars,
              s.runtime_pack, s.mode, s.client_id, c.status AS client_status, p.memory_mb, p.cpu_limit
         FROM access_accounts a JOIN environments e ON e.id=a.environment_id JOIN sites s ON s.id=e.site_id
         JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE a.username=$1`, [username])).rows[0];
    const record = async (success: boolean, reason: string) => {
      await db.query(`INSERT INTO access_sessions (account_id, environment_id, protocol, ip, port, success, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [row?.id ?? null, row?.environment_id ?? null, protocol, ip, port, success, reason]);
      if (row) ctx.bus.publish({ type: 'access.session', clientId: row.client_id, environmentId: row.environment_id, data: { username, success, reason, protocol } });
    };
    if (!row) { await record(false, 'compte inconnu'); return null; }
    const deny = async (reason: string) => { await record(false, reason); return null; };
    if (row.status !== 'active' || row.client_status !== 'active') return deny('compte ou client suspendu');
    if (row.expires_at && new Date(row.expires_at) < new Date()) return deny('compte expiré');
    if (row.locked_until && new Date(row.locked_until) > new Date()) return deny('compte verrouillé (trop d\'échecs)');
    if (row.allowed_ips.length && (!ip || !row.allowed_ips.includes(ip))) return deny('adresse IP non autorisée');
    if (protocol === 'ssh' && row.kind !== 'ssh') return deny('compte sans accès SSH');
    let ok = false;
    if (cred.password != null) ok = await verifyPassword(row.password_hash, cred.password);
    else if (cred.publicKey) {
      const presented = cred.publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
      ok = (row.public_keys as string[]).some((k) => k.trim().split(/\s+/).slice(0, 2).join(' ') === presented);
    }
    if (!ok) {
      const failed = row.failed_logins + 1;
      await db.query(`UPDATE access_accounts SET failed_logins=$2::int, locked_until = CASE WHEN $2::int >= $3::int THEN now() + ($4 || ' minutes')::interval ELSE locked_until END WHERE id=$1`,
        [row.id, failed, MAX_FAILED, String(LOCK_MINUTES)]);
      return deny('identifiants invalides');
    }
    await db.query(`UPDATE access_accounts SET failed_logins=0 WHERE id=$1`, [row.id]);
    await record(true, 'ok');
    await audit(db, { clientId: row.client_id, environmentId: row.environment_id, action: `access.login.${protocol}`, details: { username, port }, ip });
    return row;
  }

  /** SFTPGo external authentication hook: returns an SFTPGo user object, or 401. */
  hook('/sftpgo/auth', async (req, reply) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string(), ip: z.string().optional(), protocol: z.string().optional(), password: z.string().optional(), public_key: z.string().optional() }).parse(req.body);
    const acc = await authenticate(b.username, { password: b.password || undefined, publicKey: b.public_key || undefined }, 'sftp', b.ip ?? null, null);
    if (!acc) return reply.code(401).send({});
    const perms = { ro: ['list', 'download'], rw: ['*'], 'rw-nodelete': ['list', 'download', 'upload', 'overwrite', 'rename', 'create_dirs', 'create_symlinks', 'chmod', 'chtimes'] }[acc.permission as 'ro' | 'rw' | 'rw-nodelete'];
    return {
      status: 1,
      username: acc.username,
      home_dir: `/srv/gsm/volumes/${acc.env_slug}${acc.root_path === '/' ? '' : acc.root_path}`,
      uid: 33, gid: 33,
      permissions: { '/': perms },
      quota_size: 0,
      expiration_date: acc.expires_at ? new Date(acc.expires_at).getTime() : 0,
      filters: { denied_protocols: ['FTP'], allowed_ip: acc.allowed_ips },
      additional_info: `gsm env=${acc.env_slug}`,
    };
  });

  /** ContainerSSH authentication webhooks (password / public key). */
  hook('/containerssh/password', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string(), remoteAddress: z.string().optional(), passwordBase64: z.string() }).parse(req.body);
    const [ip, port] = splitAddr(b.remoteAddress);
    const acc = await authenticate(b.username, { password: Buffer.from(b.passwordBase64, 'base64').toString('utf8') }, 'ssh', ip, port);
    return { success: !!acc };
  });

  hook('/containerssh/pubkey', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string(), remoteAddress: z.string().optional(), publicKey: z.string() }).parse(req.body);
    const [ip, port] = splitAddr(b.remoteAddress);
    const acc = await authenticate(b.username, { publicKey: b.publicKey }, 'ssh', ip, port);
    return { success: !!acc };
  });

  /**
   * ContainerSSH configuration webhook: describes the tool container to launch for this session —
   * same runtime image as the environment, its volume, its network, its variables, non-root, limited.
   */
  hook('/containerssh/config', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string() }).parse(req.body);
    const acc = (await db.query(
      `SELECT a.*, e.slug AS env_slug, e.runtime_branch, e.runtime_variant, e.env_vars, s.runtime_pack, s.mode, p.memory_mb, p.cpu_limit
         FROM access_accounts a JOIN environments e ON e.id=a.environment_id JOIN sites s ON s.id=e.site_id
         JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE a.username=$1 AND a.kind='ssh' AND a.status='active'`, [b.username])).rows[0];
    if (!acc) throw new HttpError(404, 'compte inconnu');
    const readOnly = acc.permission === 'ro';
    const motd = acc.mode === 'git'
      ? 'Environnement en mode Git : le code vient du dépôt. Seuls les dossiers persistants sont conservés.'
      : 'Une version automatique du code est enregistrée à la fin de chaque session.';
    return {
      config: {
        backend: 'docker',
        docker: {
          execution: {
            container: {
              image: `gsm/tools-${acc.runtime_pack}:${acc.runtime_branch}`,
              user: acc.runtime_pack === 'node' ? 'node' : 'www-data',
              workingdir: '/workspace',
              env: [...Object.entries(acc.env_vars ?? {}).map(([k, v]) => `${k}=${v}`), `GSM_MOTD=${motd}`],
              labels: { 'managed-by': 'gsm', 'gsm.env': acc.env_slug, 'gsm.session-user': acc.username },
            },
            host: {
              binds: [`gsm_vol_${acc.env_slug}:/workspace${readOnly ? ':ro' : ''}`],
              network_mode: `gsm_net_${acc.env_slug}`,
              readonlyrootfs: false,
              nanocpus: Math.round(Math.min(1, Number(acc.cpu_limit)) * 1e9),
              memory: Math.min(512, acc.memory_mb) * 1024 * 1024,
              capdrop: ['ALL'],
              securityopt: ['no-new-privileges'],
            },
          },
        },
      },
    };
  });
}

function splitAddr(addr?: string): [string | null, number | null] {
  if (!addr) return [null, null];
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(addr);
  return m ? [m[1], Number(m[2])] : [addr, null];
}
