import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { auditChanges } from '../lib/audit-diff.js';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { isBanned, recordFailure } from '../services/ip-bans.js';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, sftpEndpoint } from '../app-context.js';
import { audit, HttpError, notFound, randomPassword } from '../lib/core.js';
import { hashPassword, verifyPassword } from '../services/auth.js';
import { verifyTerminalKey } from '../services/terminal.js';
import { fingerprint, generateSshKeyPair } from '../lib/sshkeys.js';
import { accountUsername, requireFeature } from './api.js';
import { t } from '../lib/i18n.js';
import { awayMessage, isAway } from '../lib/moved.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export const accountBody = z.object({
  kind: z.enum(['sftp', 'ssh']),
  label: z.string().max(60).optional(),
  root_path: z.string().regex(/^\/[A-Za-z0-9._\/-]*$/).refine((p) => !p.includes('..'), 'chemin invalide').default('/'),
  permission: z.enum(['ro', 'rw', 'rw-nodelete']).default('rw'),
  auth: z.enum(['password', 'key', 'both']).default('password'),
  public_keys: z.array(z.string().regex(/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]+( .*)?$/)).max(10).default([]),
  expires_at: z.string().datetime().nullable().optional(),
  allowed_ips: z.array(z.string().max(45)).max(20).default([]),
  /** The panel generates an ed25519 key pair; the private key is returned once and never stored. */
  generate_key: z.boolean().default(false),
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
    const sftp = sftpEndpoint(ctx);
    return { accounts, sessions, hosts: { sftp: sftp.host, ssh: ctx.cfg.sshHost }, sftp };
  });

  app.post('/api/environments/:id/access', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'access.manage');
    const b = accountBody.parse(req.body);
    if (b.kind === 'ssh' && !ctx.cfg.sshHost) throw new HttpError(409, t('This server has no SSH access for sites: use an SFTP account for the files, and the Terminal page for the commands'));
    if (b.kind === 'ssh') { await envFor(db, a, env.id, 'ssh'); if (a.role === 'client') await requireFeature(db, env.client_id, 'ssh'); }
    let generated: { publicKey: string; privateKey: string } | null = null;
    if (b.generate_key) {
      if (b.auth === 'password') b.auth = 'key';
      if (b.public_keys.length >= 10) throw new HttpError(422, t('Ten keys at most per account'));
    }
    if (b.auth !== 'password' && !b.public_keys.length && !b.generate_key) throw new HttpError(422, t('Add at least one public key, or ask the panel to generate one'));
    let n = Number((await db.query(`SELECT count(*)::int AS n FROM access_accounts WHERE environment_id=$1`, [env.id])).rows[0].n) + 1;
    let username = accountUsername(env.slug, env.id, `${b.kind}${n}`);
    while ((await db.query(`SELECT 1 FROM access_accounts WHERE username=$1`, [username])).rows.length) username = accountUsername(env.slug, env.id, `${b.kind}${++n}`);
    if (b.generate_key) {
      generated = await generateSshKeyPair(`${username}@navirack`);
      b.public_keys.push(generated.publicKey);
    }
    const password = b.auth === 'key' ? null : randomPassword(20);
    const row = (await db.query(
      `INSERT INTO access_accounts (environment_id, kind, username, label, password_hash, public_keys, root_path, permission, expires_at, allowed_ips, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [env.id, b.kind, username, b.label ?? null, password ? await hashPassword(password) : null, JSON.stringify(b.public_keys), b.root_path,
        b.permission, b.expires_at ?? null, JSON.stringify(b.allowed_ips), a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id,
      action: 'access.created', details: { username, kind: b.kind, root: b.root_path, permission: b.permission, auth: b.auth, generated_key: !!generated } });
    const sftp = sftpEndpoint(ctx);
    const host = b.kind === 'ssh' ? ctx.cfg.sshHost : sftp.host;
    const port = b.kind === 'ssh' ? 22 : sftp.port;
    const keyFile = `~/.ssh/${username}`;
    const opt = (generated ? ` -i ${keyFile}` : '') + (b.kind === 'sftp' && port !== 22 ? ` -P ${port}` : '');
    return { account: publicAccount(row), password, private_key: generated?.privateKey ?? null, key_file_name: generated ? username : null,
      fingerprint: generated ? fingerprint(generated.publicKey) : null, shownOnce: !!password || !!generated,
      connection: { host, port, username, command: b.kind === 'ssh' ? `ssh${opt} ${username}@${host}` : `sftp${opt} ${username}@${host}` } };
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
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'access.updated', details: { username: acc.username, fields: Object.keys(b), ...auditChanges(acc, row, Object.keys(b)) } });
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
    if (acc.is_primary) throw new HttpError(409, t('The main account cannot be deleted (suspend it)'));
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
    const got = Buffer.from(String(req.headers['x-navirack-hook-secret'] ?? req.headers['x-gsm-hook-secret'] ?? (req.params as { key?: string })?.key ?? ''));
    const want = Buffer.from(ctx.cfg.hookSecret);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'hook secret invalide');
  };

  type Handler = (req: FastifyRequest, reply: FastifyReply) => unknown;
  const hook = (path: string, h: Handler) => { app.post(`/hooks${path}`, h); app.post(`/hooks/k/:key${path}`, h); };

  /** Shared credential check for both gateways. Returns the account + environment, or null. */
  async function authenticate(username: string, cred: { password?: string; publicKey?: string }, protocol: string, ip: string | null, port: number | null) {
    const row = (await db.query(
      `SELECT a.*, e.moved, e.slug AS env_slug, e.status AS env_status, e.runtime_branch, e.runtime_variant, e.orchestrator_ref, e.env_vars,
              s.runtime_pack, s.mode, s.client_id, c.status AS client_status, p.memory_mb, p.cpu_limit, COALESCE(sv.is_local, true) AS on_local
         FROM access_accounts a JOIN environments e ON e.id=a.environment_id JOIN sites s ON s.id=e.site_id
         JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id LEFT JOIN servers sv ON sv.id=e.server_id WHERE a.username=$1`, [username])).rows[0];
    const record = async (success: boolean, reason: string) => {
      await db.query(`INSERT INTO access_sessions (account_id, environment_id, protocol, ip, port, success, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [row?.id ?? null, row?.environment_id ?? null, protocol, ip, port, success, reason]);
      if (row) ctx.bus.publish({ type: 'access.session', clientId: row.client_id, environmentId: row.environment_id, data: { username, success, reason, protocol } });
    };
    // A banned address is refused before anything is checked; every failure counts towards a ban.
    const source = protocol === 'ssh' ? 'ssh' : 'sftp';
    if (await isBanned(db, ip)) { await record(false, t('address banned')); return null; }
    if (!row) { await record(false, 'compte inconnu'); await recordFailure(db, source, ip, 1, 'unknown account'); return null; }
    const deny = async (reason: string) => { await record(false, reason); await recordFailure(db, source, ip, 1, reason); return null; };
    if (row.status !== 'active' || row.client_status !== 'active') return deny(t('account or customer suspended'));
    if (isAway(row.moved)) { await record(false, awayMessage(row.moved)); return null; }
    if (row.expires_at && new Date(row.expires_at) < new Date()) return deny(t('account expired'));
    if (row.locked_until && new Date(row.locked_until) > new Date()) return deny(t('account locked (too many failures)'));
    if (row.allowed_ips.length && (!ip || !row.allowed_ips.includes(ip))) return deny(t('IP address not allowed'));
    if (protocol === 'ssh' && row.kind !== 'ssh') return deny(t('account without SSH access'));
    let ok = false;
    if (cred.password != null) ok = await verifyPassword(row.password_hash, cred.password);
    else if (cred.publicKey) {
      const presented = cred.publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
      ok = (row.public_keys as string[]).some((k) => k.trim().split(/\s+/).slice(0, 2).join(' ') === presented);
    }
    // An SSH client offers all its keys one after the other: a key that is not the account's is no guess at a secret.
    if (!ok && cred.password == null) { await record(false, 'identifiants invalides'); return null; }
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
    // The gateway runs on the panel's host and only sees that host's volumes: a site on another server would get an empty
    // folder created on the wrong machine, so its uploads would never reach the site.
    if (!acc.on_local) return reply.code(401).send({});
    // Never create_symlinks: a link planted in one site's volume must not become a way into another volume.
    const write = ['list', 'download', 'upload', 'overwrite', 'rename', 'create_dirs', 'chmod', 'chtimes'];
    const perms = { ro: ['list', 'download'], rw: [...write, 'delete'], 'rw-nodelete': write }[acc.permission as 'ro' | 'rw' | 'rw-nodelete'];
    return {
      status: 1,
      username: acc.username,
      // The SFTP gateway sees the host's Docker volumes under /srv/volumes (deploy/stack.yml); each site's files are in its volume.
      home_dir: `${(process.env.SFTP_HOME_PATTERN || '/srv/volumes/navirack_vol_{slug}/_data').replace('{slug}', acc.env_slug)}${acc.root_path === '/' ? '' : acc.root_path.replace(/\/+$/, '')}`,
      uid: 33, gid: 33,
      permissions: { '/': perms },
      quota_size: 0,
      expiration_date: acc.expires_at ? new Date(acc.expires_at).getTime() : 0,
      filters: { denied_protocols: ['FTP'], allowed_ip: acc.allowed_ips },
      additional_info: `navirack env=${acc.env_slug}`,
    };
  });

  /** ContainerSSH authentication webhooks (password / public key). */
  hook('/containerssh/password', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string(), remoteAddress: z.string().optional(), passwordBase64: z.string() }).parse(req.body);
    if (b.username.startsWith('t-')) return { success: false }; // terminal sessions: key only, never a password
    const [ip, port] = splitAddr(b.remoteAddress);
    const acc = await authenticate(b.username, { password: Buffer.from(b.passwordBase64, 'base64').toString('utf8') }, 'ssh', ip, port);
    return { success: !!acc };
  });

  hook('/containerssh/pubkey', async (req) => {
    checkHookSecret(req);
    const b = z.object({ username: z.string(), remoteAddress: z.string().optional(), publicKey: z.string() }).parse(req.body);
    if (b.username.startsWith('t-')) return { success: !!(await verifyTerminalKey(ctx, b.username, b.publicKey, false)) };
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
    // Web terminal session: the session is opened now (single use), with the environment's write access.
    const term = /^t-([0-9a-f]{24})$/.exec(b.username);
    if (term) {
      const session = (await db.query(
        `UPDATE terminal_sessions SET status='open', opened_at=now() WHERE id=$1 AND public_key<>'' AND status='pending' AND created_at > now() - interval '60 seconds' RETURNING environment_id`, [term[1]])).rows[0];
      if (!session) throw new HttpError(404, t('unknown or already used terminal session'));
      const env = (await db.query(
        `SELECT e.slug AS env_slug, e.runtime_branch, e.env_vars, s.runtime_pack, s.mode, p.memory_mb, p.cpu_limit
           FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE e.id=$1`, [session.environment_id])).rows[0];
      return toolContainer({ ...env, username: b.username, permission: 'rw' }, ctx);
    }
    const acc = (await db.query(
      `SELECT a.*, e.slug AS env_slug, e.runtime_branch, e.runtime_variant, e.env_vars, s.runtime_pack, s.mode, p.memory_mb, p.cpu_limit
         FROM access_accounts a JOIN environments e ON e.id=a.environment_id JOIN sites s ON s.id=e.site_id
         JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE a.username=$1 AND a.kind='ssh' AND a.status='active'`, [b.username])).rows[0];
    if (!acc) throw new HttpError(404, 'compte inconnu');
    return toolContainer(acc, ctx);
  });
}

/** ContainerSSH configuration for a session: the environment's tool image, its volume and network, non-root, limited. */
function toolContainer(acc: any, ctx: Ctx) {
  const readOnly = acc.permission === 'ro';
  const motd = acc.mode === 'git'
    ? t('Environment in Git mode: the code comes from the repository. Only persistent folders are kept.')
    : t('An automatic version of the code is saved at the end of each session.');
  return {
    config: {
      backend: 'docker',
      docker: {
        execution: {
          container: {
            image: `navirack/tools-${acc.runtime_pack}:${acc.runtime_branch}`,
            // Same unprivileged user as the site's runtime (pack contract), so files keep the owner the site expects;
            // static sites keep www-data (nginx only reads the files).
            user: acc.runtime_pack === 'static' ? 'www-data' : ctx.packs.get(acc.runtime_pack)?.contract.user ?? 'www-data',
            workingdir: '/workspace',
            env: [...Object.entries(acc.env_vars ?? {}).map(([k, v]) => `${k}=${v}`), `NAVIRACK_MOTD=${motd}`, `NAVIRACK_ENV=${acc.env_slug}`],
            labels: { 'managed-by': 'navirack', 'navirack.env': acc.env_slug, 'navirack.session-user': acc.username },
          },
          // zsh with completion (tools/Dockerfile); its history goes to a per-environment home volume, outside the web root. [P-1] shellCommand
          shellCommand: ['/bin/zsh', '-l'],
          host: {
            binds: [`navirack_vol_${acc.env_slug}:/workspace${readOnly ? ':ro' : ''}`, `navirack_home_${acc.env_slug}:/home/navirack`],
            network_mode: `navirack_net_${acc.env_slug}`,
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
}

function splitAddr(addr?: string): [string | null, number | null] {
  if (!addr) return [null, null];
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(addr);
  return m ? [m[1], Number(m[2])] : [addr, null];
}
