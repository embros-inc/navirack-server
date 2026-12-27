/**
 * Servers: the panel's own host ("local") and secondary servers. A secondary server runs the agent (navirack-agent) in
 * join mode with a token shown once here (stored hashed); its sites are placed on it by lib/placement.ts.
 */
import { PREVIEW_DOMAIN_RE, previewDomain, setPreviewDomain } from '../services/deploy-extras.js';
import { auditChanges } from '../lib/audit-diff.js';
import type { Readable } from 'node:stream';
import { panelPublicKey, signCalls } from '../lib/agent-identity.js';
import { installOverSsh, joinScript } from '../services/server-install.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound, sha256 } from '../lib/core.js';
import { diskReportKey } from '../services/disk-usage.js';
import type { ServerLoad } from '../lib/placement.js';
import { dnsSummary, HostAgent } from '../agent-host.js';
import { t } from '../lib/i18n.js';
import { haEnabled, setHaEnabled } from '../services/ha.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
export const SERVER_TOKEN_PREFIX = 'nvk_srv_';
/** Tokens of secondary servers joined before the rename to Navirack: still accepted. */
const LEGACY_SERVER_TOKEN_PREFIX = 'gsmsrv_';
const SERVER_TOKEN_RE = new RegExp(`^Bearer ((?:${SERVER_TOKEN_PREFIX}|${LEGACY_SERVER_TOKEN_PREFIX})[A-Za-z0-9_-]{20,})$`);

/** Servers with what is placed on them: environments and the memory their plans reserve. */
export async function serverLoads(ctx: Ctx): Promise<(ServerLoad & Record<string, any>)[]> {
  const rows = (await ctx.db.query(
    `SELECT s.*, (SELECT count(*)::int FROM environments e WHERE e.server_id=s.id) AS sites,
            (SELECT COALESCE(sum(p.memory_mb),0)::int FROM environments e JOIN sites si ON si.id=e.site_id JOIN clients c ON c.id=si.client_id JOIN plans p ON p.id=c.plan_id WHERE e.server_id=s.id) AS memory_mb
       FROM servers s ORDER BY s.is_local DESC, s.name`)).rows;
  return rows.map((r: any) => ({ ...r, agent_ok: r.is_local || ctx.hub.online(r.id) }));
}

const LOCATION_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const LABEL_KEY_RE = /^[a-z0-9][a-z0-9._/-]{0,62}$/;
const publicServer = (s: any) => { const { agent_token_hash, ...rest } = s; return { ...rest, has_token: !!agent_token_hash }; };

export function registerServers(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  // ---------------------------------------------------------------- agents of secondary servers
  const serverFromToken = async (req: FastifyRequest) => {
    const token = SERVER_TOKEN_RE.exec(req.headers.authorization ?? '')?.[1];
    const s = token ? (await db.query(`SELECT id, name, status, agent_seen_at, agent_token_hash FROM servers WHERE agent_token_hash=$1 AND NOT is_local`, [sha256(token)])).rows[0] : null;
    if (!s || s.status === 'disabled') throw new HttpError(401, t('Invalid server token'));
    return s;
  };
  app.post('/api/agent/poll', async (req) => {
    const s = await serverFromToken(req);
    const b = z.object({ version: z.string().max(40).optional(), features: z.array(z.string().max(40)).max(50).optional(), boot: z.string().max(64).optional() }).parse(req.body ?? {});
    ctx.hub.setFeatures(s.id, b.features);
    ctx.hub.setBoot(s.id, s.name, b.boot);
    if (!s.agent_seen_at || Date.now() - new Date(s.agent_seen_at).getTime() > 30_000) {
      await db.query(`UPDATE servers SET agent_seen_at=now(), agent_version=$2, agent_ip=$3 WHERE id=$1`, [s.id, b.version ?? null, req.ip]);
    }
    const calls = await ctx.hub.poll(s.id);
    // calls stays for agents from before signatures; the others run only what is signed.
    return { calls, ...signCalls(ctx.cfg.appKey, s.agent_token_hash, calls) };
  });
  /** The panel's public key, pinned by install.sh --join so that the agent runs only calls signed by this panel. */
  app.get('/api/agent/identity', async (req) => {
    await serverFromToken(req);
    return { publicKey: panelPublicKey(ctx.cfg.appKey) };
  });
  /** The installation script, for a server joined from the panel over SSH (or by hand with curl). */
  app.get('/api/agent/install.sh', async (req, reply) => {
    await serverFromToken(req);
    const { createReadStream, existsSync } = await import('node:fs');
    const path = [process.env.INSTALL_SCRIPT_PATH, '/app/deploy/install.sh', new URL('../../../../deploy/install.sh', import.meta.url).pathname].find((p) => p && existsSync(p));
    if (!path) throw new HttpError(404, t('Installation script missing from this image'));
    return reply.header('content-type', 'text/x-shellscript; charset=utf-8').header('cache-control', 'no-store').send(createReadStream(path));
  });
  /** The agent binary shipped in the panel image, for install.sh --join on a secondary server. */
  app.get('/api/agent/binary', async (req, reply) => {
    await serverFromToken(req);
    const path = process.env.AGENT_BINARY_PATH ?? '/app/bin/navirack-agent';
    const { createReadStream, existsSync } = await import('node:fs');
    if (!existsSync(path)) throw new HttpError(404, t('Agent binary missing from this image'));
    return reply.header('content-type', 'application/octet-stream').header('cache-control', 'no-store').send(createReadStream(path));
  });
  app.post('/api/agent/result', { bodyLimit: 192 * 1024 * 1024 }, async (req) => {
    const s = await serverFromToken(req);
    const b = z.object({ id: z.string().uuid(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(10_000).optional() }).parse(req.body);
    return { accepted: ctx.hub.result(s.id, b) };
  });

  /** The file of an upload call, fetched by the agent with the call's ticket. */
  app.get('/api/agent/upload/:ticket', async (req, reply) => {
    const s = await serverFromToken(req);
    const file = ctx.hub.takeUpload(s.id, z.string().regex(/^[A-Za-z0-9_-]{32,64}$/).parse((req.params as { ticket: string }).ticket));
    if (!file) throw new HttpError(404, t('Unknown or expired stream'));
    return reply.header('content-type', 'application/octet-stream').header('content-length', file.size).header('cache-control', 'no-store').send(file.open());
  });

  /** Bytes of a streamed call (file download, database export), posted by the agent for its ticket. */
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    scope.post('/api/agent/stream/:ticket', async (req) => {
      const s = await serverFromToken(req);
      const ticket = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/).parse((req.params as { ticket: string }).ticket);
      const error = req.headers['x-stream-error'];
      const body = (req.body as Readable | undefined) ?? req.raw;
      // A transfer that stops for 5 minutes is cut; the reader then sees an error.
      req.raw.socket?.setTimeout?.(300_000, () => req.raw.destroy(new Error('idle stream')));
      const done = ctx.hub.deliver(s.id, ticket, error ? null : body, typeof error === 'string' ? error : undefined);
      if (done === false) { req.raw.resume(); throw new HttpError(404, t('Unknown or expired stream')); }
      await done;
      req.raw.socket?.setTimeout?.(0);
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- high availability (switch only, off by default)
  app.get('/api/settings/ha', async (req) => {
    requireStaff(me(req));
    return { enabled: await haEnabled(ctx.db) };
  });
  app.put('/api/settings/ha', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = z.object({ enabled: z.boolean() }).parse(req.body);
    // Turning it off with replicas still placed would leave them unmanaged: they are removed first, by the module.
    if (!b.enabled && (await ctx.db.query(`SELECT 1 FROM environment_placements WHERE role <> 'primary' LIMIT 1`)).rows.length) {
      throw new HttpError(409, t('Remove the replicas and standbys first'));
    }
    await setHaEnabled(ctx.db, b.enabled);
    await audit(ctx.db, { actorId: a.id, ip: a.ip, action: b.enabled ? 'ha.enabled' : 'ha.disabled' });
    return { enabled: b.enabled };
  });
  /** Provisional address of new environments: <slug>.<domain>, the domain being a wildcard pointing to the servers. */
  app.get('/api/settings/preview-domain', async (req) => {
    requireStaff(me(req));
    return { domain: await previewDomain(ctx.db) };
  });
  app.put('/api/settings/preview-domain', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = z.object({ domain: z.string().trim().toLowerCase().refine((v) => v === '' || PREVIEW_DOMAIN_RE.test(v), t('Invalid domain name')).nullable() }).parse(req.body);
    const domain = b.domain || null;
    await setPreviewDomain(ctx.db, domain);
    await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'settings.preview_domain', details: { domain } });
    return { domain };
  });
  /** Where an environment runs: its placements, primary first. Read-only until the module ships. */
  app.get('/api/environments/:id/placements', async (req) => {
    requireStaff(me(req));
    const envId = id.parse((req.params as any).id);
    if (!(await ctx.db.query(`SELECT 1 FROM environments WHERE id=$1`, [envId])).rows.length) throw notFound(t('Environment'));
    return (await ctx.db.query(
      `SELECT p.server_id, p.role, s.name AS server_name, s.region, s.zone FROM environment_placements p JOIN servers s ON s.id=p.server_id
        WHERE p.environment_id=$1 ORDER BY (p.role='primary') DESC, (p.role='replica') DESC, s.id`, [envId])).rows;
  });

  // ---------------------------------------------------------------- platform staff
  app.get('/api/servers', async (req) => {
    requireStaff(me(req));
    return (await serverLoads(ctx)).map(publicServer);
  });

  /** One server. For a secondary server, its live resources and system state come from its agent;
   *  the panel's own host is detailed by /api/server. */
  app.get('/api/servers/:id', async (req) => {
    requireStaff(me(req));
    const sid = id.parse((req.params as any).id);
    const s = (await serverLoads(ctx)).find((x) => x.id === sid);
    if (!s) throw notFound(t('Server'));
    if (s.is_local || !s.agent_ok) return { server: publicServer(s), host: null, system: null, error: null };
    const remote = HostAgent.over((m, args, t) => ctx.hub.call(s.id, s.name, m, args, t));
    const [host, system] = await Promise.allSettled([remote.hostInfo(), remote.systemStatus()]);
    const fail = [host, system].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    return {
      server: publicServer(s),
      host: host.status === 'fulfilled' ? host.value : null,
      dns: host.status === 'fulfilled' ? dnsSummary(host.value) : null,
      system: system.status === 'fulfilled' ? system.value : null,
      error: fail ? (fail.reason as Error).message : null,
    };
  });

  app.get('/api/servers/engine', async (req) => {
    requireStaff(me(req));
    if (!ctx.orch.listServers) return [];
    const linked = new Set((await db.query(`SELECT orchestrator_ref FROM servers WHERE orchestrator_ref IS NOT NULL`)).rows.map((r: any) => r.orchestrator_ref));
    return (await ctx.orch.listServers()).map((s) => ({ ...s, linked: linked.has(s.ref) }));
  });

  const body = z.object({
    name: z.string().trim().min(2).max(60),
    orchestrator_ref: z.string().trim().min(3).max(100).nullable().optional(),
    destination_ref: z.string().trim().min(3).max(100).nullable().optional(),
    capacity_sites: z.number().int().min(1).max(100_000).nullable().optional(),
    capacity_memory_mb: z.number().int().min(256).max(10_000_000).nullable().optional(),
    // Public address DNS records point to (Cloudflare "point to the server"); empty: DNS_TARGET or the agent's address.
    public_ip: z.union([z.ipv4(), z.ipv6()]).nullable().optional(),
    // Where the server is (high-availability groundwork): free text such as eu-central / fsn1-dc14 / hetzner,
    // and labels for later placement rules. Optional, shown only when filled.
    region: z.string().trim().regex(LOCATION_RE).max(60).nullable().optional(),
    zone: z.string().trim().regex(LOCATION_RE).max(60).nullable().optional(),
    provider: z.string().trim().regex(LOCATION_RE).max(60).nullable().optional(),
    labels: z.record(z.string().regex(LABEL_KEY_RE), z.string().trim().max(100))
      .refine((l) => Object.keys(l).length <= 20, { message: 'At most 20 labels' }).optional(),
  });
  const newToken = () => SERVER_TOKEN_PREFIX + randomBytes(30).toString('base64url');
  const joinHelp = (token: string) => ({
    token,
    // The token goes through the environment, never on the command line (it would show in ps and the shell history).
    // Run as root on the new server: the script comes from the panel itself.
    command: `export NAVIRACK_JOIN_TOKEN='${token}'; printf 'header = "Authorization: Bearer %s"\\n' "$NAVIRACK_JOIN_TOKEN" | curl -fsS --config - -o /tmp/navirack-install.sh ${ctx.cfg.publicUrl}/api/agent/install.sh && sh /tmp/navirack-install.sh --join ${ctx.cfg.publicUrl} --panel-key ${panelPublicKey(ctx.cfg.appKey)} --install-docker`,
  });

  app.post('/api/servers', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = body.parse(req.body);
    const token = newToken();
    try {
      const s = (await db.query(`INSERT INTO servers (name, orchestrator_ref, destination_ref, capacity_sites, capacity_memory_mb, agent_token_hash, public_ip, region, zone, provider, labels)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [b.name, b.orchestrator_ref ?? null, b.destination_ref ?? null, b.capacity_sites ?? null, b.capacity_memory_mb ?? null, sha256(token), b.public_ip ?? null,
          b.region ?? null, b.zone ?? null, b.provider ?? null, JSON.stringify(b.labels ?? {})])).rows[0];
      ctx.hub.onServersChanged();
      await audit(db, { actorId: a.id, ip: a.ip, action: 'server.created', details: { name: b.name, orchestrator_ref: b.orchestrator_ref ?? null } });
      return { server: publicServer(s), join: joinHelp(token) };
    } catch (e: any) {
      if (e.code === '23505') throw new HttpError(409, t('Name or Coolify server already in use'));
      throw e;
    }
  });

  app.patch('/api/servers/:id', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const sid = id.parse((req.params as any).id);
    const b = body.partial().extend({ status: z.enum(['active', 'draining', 'disabled']).optional() }).parse(req.body);
    const cur = (await db.query(`SELECT * FROM servers WHERE id=$1`, [sid])).rows[0];
    if (!cur) throw notFound(t('Server'));
    if (b.status === 'disabled' && cur.is_local) throw new HttpError(422, t('The main server cannot be turned off'));
    if (b.status === 'disabled' && (await db.query(`SELECT 1 FROM environments WHERE server_id=$1 LIMIT 1`, [sid])).rows.length) throw new HttpError(409, t('Sites still run on this server: withdraw it then move them'));
    const cols = Object.keys(b) as (keyof typeof b)[];
    if (!cols.length) return publicServer(cur);
    const sets = cols.map((c, i) => `${c}=$${i + 2}`).join(', ');
    try {
      const s = (await db.query(`UPDATE servers SET ${sets} WHERE id=$1 RETURNING *`, [sid, ...cols.map((c) => (c === 'labels' ? JSON.stringify(b.labels ?? {}) : b[c] ?? null))])).rows[0];
      await audit(db, { actorId: a.id, ip: a.ip, action: 'server.updated', details: { id: sid, ...b, ...auditChanges(cur, s, cols) } });
      return publicServer(s);
    } catch (e: any) {
      if (e.code === '23505') throw new HttpError(409, t('Name or Coolify server already in use'));
      throw e;
    }
  });

  app.post('/api/servers/:id/token', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const sid = id.parse((req.params as any).id);
    const token = newToken();
    const s = (await db.query(`UPDATE servers SET agent_token_hash=$2 WHERE id=$1 AND NOT is_local RETURNING id, name`, [sid, sha256(token)])).rows[0];
    if (!s) throw notFound(t('Server'));
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.token_rotated', details: { id: sid, name: s.name } });
    return joinHelp(token);
  });

  /**
   * Installs the server from here, over SSH (address + private key, used once and never stored): Docker,
   * the agent in join mode with a fresh token, the panel's signing key. Answers at once; the outcome
   * and the last lines of output show on the server (install_status, install_log).
   */
  app.post('/api/servers/:id/install', { bodyLimit: 64 * 1024 }, async (req) => {
    const a = me(req); requireSuperadmin(a);
    const sid = id.parse((req.params as any).id);
    const b = z.object({
      host: z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.:\-\[\]]+$/),
      port: z.number().int().min(1).max(65535).default(22),
      username: z.string().trim().min(1).max(32).regex(/^[a-z_][a-z0-9_.-]*$/i).default('root'),
      private_key: z.string().min(64).max(16_384),
      passphrase: z.string().max(1024).optional(),
      host_key_sha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/).optional(),
      install_docker: z.boolean().default(true),
    }).parse(req.body);
    const cur = (await db.query(`SELECT * FROM servers WHERE id=$1`, [sid])).rows[0];
    if (!cur) throw notFound(t('Server'));
    if (cur.is_local) throw new HttpError(422, t('The main server is already installed'));
    if (cur.install_status === 'running') throw new HttpError(409, t('An installation is already running on this server'));
    if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(b.private_key.trim())) throw new HttpError(422, t('Expected a private key in OpenSSH or PEM format'), { private_key: 'format' });
    // A fresh token: the one shown at creation is not kept in clear by the panel.
    const token = newToken();
    await db.query(`UPDATE servers SET agent_token_hash=$2, install_status='running', install_log=NULL, install_host_key=NULL, install_at=now() WHERE id=$1`, [sid, sha256(token)]);
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.install_started', details: { id: sid, name: cur.name, host: b.host, port: b.port, username: b.username } });
    const script = joinScript({ panelUrl: ctx.cfg.publicUrl, token, panelKey: panelPublicKey(ctx.cfg.appKey), installDocker: b.install_docker });
    void installOverSsh(db, sid, { host: b.host, port: b.port, username: b.username, privateKey: b.private_key, passphrase: b.passphrase, hostKeySha256: b.host_key_sha256 }, script)
      .then(async (status) => {
        const r = (await db.query(`SELECT install_host_key FROM servers WHERE id=$1`, [sid])).rows[0];
        await audit(db, { actorId: a.id, ip: a.ip, action: status === 'succeeded' ? 'server.installed' : 'server.install_failed', details: { id: sid, name: cur.name, host: b.host, host_key: r?.install_host_key ?? null } });
      })
      .catch(() => { /* recorded on the server */ });
    return { started: true };
  });

  app.delete('/api/servers/:id', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const sid = id.parse((req.params as any).id);
    const s = (await db.query(`SELECT * FROM servers WHERE id=$1`, [sid])).rows[0];
    if (!s) throw notFound(t('Server'));
    if (s.is_local) throw new HttpError(422, t('The main server cannot be removed'));
    if ((await db.query(`SELECT 1 FROM environments WHERE server_id=$1 LIMIT 1`, [sid])).rows.length) throw new HttpError(409, t('Sites still run on this server'));
    if ((await db.query(`SELECT 1 FROM service_instances WHERE server_id=$1 AND status <> 'removed' LIMIT 1`, [sid])).rows.length) throw new HttpError(409, t('Services still run on this server'));
    await db.query(`DELETE FROM service_instances WHERE server_id=$1`, [sid]);
    await db.query(`DELETE FROM servers WHERE id=$1`, [sid]);
    await db.query(`DELETE FROM navirack_meta WHERE key=$1`, [diskReportKey(sid)]);
    ctx.hub.onServersChanged();
    await audit(db, { actorId: a.id, ip: a.ip, action: 'server.deleted', details: { name: s.name } });
    return { ok: true };
  });
}
