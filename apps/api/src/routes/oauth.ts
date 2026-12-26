/**
 * OAuth 2.1 for AI assistants (Claude, ChatGPT, Gemini, Mistral, Cursor…), so that a person connects Navirack to their
 * assistant with a click instead of pasting a token. Cloud edition by default (AI_OAUTH=on|off).
 *
 * - Discovery: protected resource metadata (RFC 9728) for /api/mcp and authorization server metadata (RFC 8414).
 * - Clients: dynamic registration (RFC 7591), or a client id that is the https URL of its metadata document (CIMD).
 * - Authorization code with PKCE S256 only, exact redirect URI match, codes valid 10 minutes and usable once.
 * - The consent page (web: /oauth/authorize) is the panel's own: the person signs in there and chooses what the
 *   assistant may do. The approved grant is an AI access (routes/ai-access.ts) bound to the client: same risk levels,
 *   same scope checks, same journal.
 * - Access tokens (nvk_ai_…) live one hour; refresh tokens (nvk_rt_…) rotate on every use and die with the grant.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { isStaff, type Actor, type Ctx } from '../app-context.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { AI_TOKEN_PREFIX } from '../services/auth.js';
import { assertPublicHttps, egressFetcher } from '../services/webhooks.js';
import { aiAccessSchema, createAiAccess } from './ai-access.js';

export const REFRESH_PREFIX = 'nvk_rt_';
export const ACCESS_TTL_S = 3600;
const CODE_TTL_MS = 10 * 60_000;
const CIMD_TTL_MS = 24 * 3_600_000;
const SCOPE = 'mcp';
const REGISTRATIONS_PER_HOUR = 20;

/** What each level lets an assistant touch. Files, SSH, database tools and access management stay human. */
const PERMISSIONS_BY_LEVEL: Record<number, string[]> = {
  0: ['view', 'logs', 'backups.read'],
  1: ['view', 'logs', 'backups.read', 'control', 'deploy', 'settings'],
  2: ['view', 'logs', 'backups.read', 'control', 'deploy', 'settings'],
  3: ['view', 'logs', 'backups.read', 'control', 'deploy', 'settings'],
};

type OAuthError = { error: string; error_description?: string };
const oauthError = (reply: FastifyReply, status: number, error: string, description?: string) =>
  reply.code(status).header('cache-control', 'no-store').send({ error, ...(description ? { error_description: description } : {}) } satisfies OAuthError);

/** A redirect URI an assistant may register: https, a loopback http address (desktop apps), or an app's own scheme. */
export function acceptableRedirect(uri: string): boolean {
  if (uri.length > 2000 || /[\s#]/.test(uri)) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  if (scheme === 'https') return !!u.hostname;
  if (scheme === 'http') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  return /^[a-z][a-z0-9+.-]*$/.test(scheme) && !['javascript', 'data', 'file', 'vbscript', 'ftp', 'ws', 'wss', 'blob', 'about'].includes(scheme);
}

const verifierOk = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
const safeEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

interface AuthorizeQuery { response_type?: string; client_id?: string; redirect_uri?: string; code_challenge?: string; code_challenge_method?: string; state?: string; scope?: string; resource?: string }

export function registerOAuth(app: FastifyInstance, ctx: Ctx, opts: { fetchMetadata?: typeof fetch } = {}) {
  const { db, cfg } = ctx;
  const issuer = cfg.publicUrl.replace(/\/+$/, '');
  const resource = `${issuer}/api/mcp`;
  const resourceMetadataUrl = `${issuer}/.well-known/oauth-protected-resource/api/mcp`;
  const enabled = () => cfg.aiOAuth && cfg.aiAccess;
  const registrations = new Map<string, number[]>();
  const fetchMetadata = opts.fetchMetadata ?? egressFetcher('customer');

  // ---------------------------------------------------------------- CORS for the endpoints browsers and inspectors call
  const CORS_PATHS = /^\/(\.well-known\/oauth-(protected-resource|authorization-server)(\/.*)?|oauth\/(token|register|revoke)|api\/mcp)$/;
  app.addHook('onSend', async (req, reply, payload) => {
    const path = req.url.split('?')[0];
    if (!enabled()) return payload;
    if (CORS_PATHS.test(path)) {
      // No cookie is ever honoured on these paths (bearer tokens only), so any origin may call them.
      reply.header('access-control-allow-origin', '*');
      reply.header('access-control-expose-headers', 'mcp-session-id, www-authenticate');
    }
    // A 401 from the MCP server tells the assistant where to start the OAuth dance.
    if (path === '/api/mcp' && reply.statusCode === 401) reply.header('www-authenticate', `Bearer resource_metadata="${resourceMetadataUrl}"`);
    return payload;
  });
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-authorization-server', '/oauth/token', '/oauth/register', '/oauth/revoke', '/api/mcp']) {
    app.options(path, async (_req, reply) => {
      if (!enabled()) return reply.code(404).send();
      return reply.code(204)
        .header('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
        .header('access-control-allow-headers', 'authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id')
        .header('access-control-max-age', '86400').send();
    });
  }

  // ---------------------------------------------------------------- discovery
  const protectedResource = async (_req: FastifyRequest, reply: FastifyReply) => {
    if (!enabled()) return reply.code(404).send({ error: 'Introuvable' });
    return { resource, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'Navirack' };
  };
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/api/mcp', protectedResource);
  app.get('/.well-known/oauth-authorization-server', async (_req, reply) => {
    if (!enabled()) return reply.code(404).send({ error: 'Introuvable' });
    return {
      issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`, revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [SCOPE], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    };
  });

  // ---------------------------------------------------------------- clients
  /** A registered client, or one described by the document at its client_id URL (fetched, checked, cached a day). */
  async function resolveClient(clientId: string | undefined): Promise<{ client_id: string; name: string; redirect_uris: string[]; secret_hash: string | null } | null> {
    if (!clientId || clientId.length > 500) return null;
    const known = (await db.query(`SELECT client_id, name, redirect_uris, secret_hash, metadata_url, fetched_at FROM oauth_clients WHERE client_id=$1`, [clientId])).rows[0];
    if (known && (!known.metadata_url || Date.now() - new Date(known.fetched_at).getTime() < CIMD_TTL_MS)) return known;
    if (!/^https:\/\/[^/]+\/./.test(clientId)) return known ?? null;
    try {
      await assertPublicHttps(clientId);
      const r = await fetchMetadata(clientId, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
      const text = await r.text();
      if (!r.ok || text.length > 64_000) return null;
      const doc = JSON.parse(text);
      const uris: string[] = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter((u: unknown) => typeof u === 'string') : [];
      if (doc.client_id !== clientId || !uris.length || uris.length > 20 || !uris.every(acceptableRedirect)) return null;
      const name = String(doc.client_name ?? new URL(clientId).hostname).replace(/[^\p{L}\p{N} ._\-()]/gu, '').trim().slice(0, 80) || new URL(clientId).hostname;
      const row = (await db.query(
        `INSERT INTO oauth_clients (client_id, name, redirect_uris, metadata_url, fetched_at) VALUES ($1,$2,$3,TRUE,now())
         ON CONFLICT (client_id) DO UPDATE SET name=EXCLUDED.name, redirect_uris=EXCLUDED.redirect_uris, fetched_at=now()
         RETURNING client_id, name, redirect_uris, secret_hash`, [clientId, name, uris])).rows[0];
      return row;
    } catch { return known ?? null; }
  }

  app.register(async (scope) => {
    // Token, registration and revocation requests are form-encoded (RFC 6749); JSON is accepted too.
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16_384 }, (_req, body, done) => {
      try { done(null, Object.fromEntries(new URLSearchParams(body as string))); } catch (e) { done(e as Error, undefined); }
    });

    scope.post('/oauth/register', { bodyLimit: 16_384 }, async (req, reply) => {
      if (!enabled()) return reply.code(404).send({ error: 'Introuvable' });
      const now = Date.now(), ip = req.ip ?? '';
      const recent = (registrations.get(ip) ?? []).filter((x) => now - x < 3_600_000);
      if (recent.length >= REGISTRATIONS_PER_HOUR) return oauthError(reply, 429, 'invalid_request', t('Too many registrations from this address: try again later'));
      registrations.set(ip, [...recent, now]);
      if (registrations.size > 10_000) registrations.clear();
      const b = (req.body ?? {}) as Record<string, any>;
      const uris: unknown[] = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
      if (!uris.length || uris.length > 20 || !uris.every((u) => typeof u === 'string' && acceptableRedirect(u))) {
        return oauthError(reply, 400, 'invalid_redirect_uri', t('Redirect addresses must be https, a local http address or an application scheme'));
      }
      const grants: unknown[] = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code', 'refresh_token'];
      if (grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) return oauthError(reply, 400, 'invalid_client_metadata', t('Only the authorization_code and refresh_token grants are supported'));
      const method = String(b.token_endpoint_auth_method ?? 'none');
      if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) return oauthError(reply, 400, 'invalid_client_metadata', t('Unsupported token_endpoint_auth_method'));
      const name = String(b.client_name ?? '').replace(/[^\p{L}\p{N} ._\-()]/gu, '').trim().slice(0, 80) || t('AI assistant');
      // Registered clients that never got a grant are forgotten after a week, so that open registration cannot fill the table.
      await db.query(`DELETE FROM oauth_clients c WHERE NOT c.metadata_url AND c.created_at < now() - interval '7 days'
                        AND NOT EXISTS (SELECT 1 FROM api_tokens tk WHERE tk.oauth_client_id = c.client_id)`);
      const clientId = 'nvk_client_' + randomBytes(16).toString('base64url');
      const secret = method === 'none' ? null : 'nvk_cs_' + randomBytes(32).toString('base64url');
      await db.query(`INSERT INTO oauth_clients (client_id, name, redirect_uris, secret_hash, created_ip) VALUES ($1,$2,$3,$4,$5)`,
        [clientId, name, uris, secret ? sha256(secret) : null, ip || null]);
      return reply.code(201).header('cache-control', 'no-store').send({
        client_id: clientId, client_id_issued_at: Math.floor(now / 1000), client_name: name, redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method,
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      });
    });

    /** Client authentication at the token and revocation endpoints: none for public clients, the secret otherwise. */
    const authenticate = async (req: FastifyRequest, b: Record<string, any>) => {
      let id = typeof b.client_id === 'string' ? b.client_id : undefined, secret = typeof b.client_secret === 'string' ? b.client_secret : undefined;
      const basic = /^Basic\s+(.+)$/i.exec(String(req.headers.authorization ?? ''));
      if (basic) {
        const [u, p] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
        id = decodeURIComponent(u ?? ''); secret = decodeURIComponent(p ?? '');
      }
      const client = await resolveClient(id);
      if (!client) return null;
      if (client.secret_hash && (!secret || !safeEqual(sha256(secret), client.secret_hash))) return null;
      return client;
    };

    const issue = async (tokenId: number) => {
      const access = AI_TOKEN_PREFIX + randomBytes(24).toString('base64url');
      const refresh = REFRESH_PREFIX + randomBytes(32).toString('base64url');
      await db.query(`UPDATE api_tokens SET token_hash=$2, prefix=$3, refresh_hash=$4, access_expires_at = now() + ($5::int || ' seconds')::interval WHERE id=$1`,
        [tokenId, sha256(access), access.slice(0, 12), sha256(refresh), ACCESS_TTL_S]);
      // Rate limits and the daily budget are counted per grant (the row id): a new access token does not reset them.
      return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
    };

    scope.post('/oauth/token', async (req, reply) => {
      if (!enabled()) return reply.code(404).send({ error: 'Introuvable' });
      const b = (req.body ?? {}) as Record<string, any>;
      const client = await authenticate(req, b);
      if (!client) return oauthError(reply, 401, 'invalid_client', t('Unknown client or wrong secret'));
      if (b.resource !== undefined && b.resource !== resource) return oauthError(reply, 400, 'invalid_target', t('This server only issues tokens for {resource}', { resource }));

      if (b.grant_type === 'authorization_code') {
        if (typeof b.code !== 'string' || !verifierOk(b.code_verifier)) return oauthError(reply, 400, 'invalid_request', t('code and code_verifier are required'));
        // The code is spent by this very statement: a second use finds nothing.
        const code = (await db.query(
          `UPDATE oauth_codes SET used_at=now() WHERE code_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING *`, [sha256(b.code)])).rows[0];
        if (!code || code.client_id !== client.client_id || code.redirect_uri !== b.redirect_uri || !safeEqual(s256(b.code_verifier), code.code_challenge)) {
          if (code) await db.query(`DELETE FROM api_tokens WHERE id=$1 AND refresh_hash IS NULL`, [code.token_id]);
          return oauthError(reply, 400, 'invalid_grant', t('Invalid, expired or already used authorization code'));
        }
        const grant = (await db.query(`SELECT id, user_id, name FROM api_tokens WHERE id=$1 AND kind='ai' AND expires_at > now()`, [code.token_id])).rows[0];
        if (!grant) return oauthError(reply, 400, 'invalid_grant', t('This access was revoked'));
        // Connecting the same assistant again replaces its previous grant.
        await db.query(`DELETE FROM api_tokens WHERE user_id=$1 AND oauth_client_id=$2 AND id<>$3`, [grant.user_id, client.client_id, grant.id]);
        const out = await issue(grant.id);
        await audit(db, { actorId: grant.user_id, ip: req.ip, action: 'ai.oauth_connected', details: { access: grant.name, token: grant.id, client: client.name } });
        return reply.header('cache-control', 'no-store').send(out);
      }

      if (b.grant_type === 'refresh_token') {
        if (typeof b.refresh_token !== 'string' || !b.refresh_token.startsWith(REFRESH_PREFIX)) return oauthError(reply, 400, 'invalid_grant', t('Invalid refresh token'));
        const grant = (await db.query(
          `SELECT id, oauth_client_id, suspended_at FROM api_tokens WHERE refresh_hash=$1 AND kind='ai' AND expires_at > now()`, [sha256(b.refresh_token)])).rows[0];
        if (!grant || grant.oauth_client_id !== client.client_id) return oauthError(reply, 400, 'invalid_grant', t('Invalid refresh token'));
        if (grant.suspended_at) return oauthError(reply, 400, 'invalid_grant', t('This access is suspended: its owner can reactivate it from the “AI agents” page'));
        return reply.header('cache-control', 'no-store').send(await issue(grant.id));
      }
      return oauthError(reply, 400, 'unsupported_grant_type', t('Only authorization_code and refresh_token are supported'));
    });

    scope.post('/oauth/revoke', async (req, reply) => {
      if (!enabled()) return reply.code(404).send({ error: 'Introuvable' });
      const b = (req.body ?? {}) as Record<string, any>;
      const client = await authenticate(req, b);
      if (!client) return oauthError(reply, 401, 'invalid_client', t('Unknown client or wrong secret'));
      // RFC 7009: revoking either token ends the whole grant; an unknown token is not an error.
      if (typeof b.token === 'string' && b.token) {
        const h = sha256(b.token);
        const { rows } = await db.query(`DELETE FROM api_tokens WHERE oauth_client_id=$1 AND (token_hash=$2 OR refresh_hash=$2) RETURNING id, user_id, name`, [client.client_id, h]);
        for (const r of rows) {
          ctx.tokenGuard.forget(r.id);
          await audit(db, { actorId: r.user_id, ip: req.ip, action: 'ai.access_revoked', details: { name: r.name, token: r.id, by: 'oauth_client' } });
        }
      }
      return reply.code(200).header('cache-control', 'no-store').send({});
    });
  });

  // ---------------------------------------------------------------- consent (called by the panel's /oauth/authorize page)
  const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
  /** Checks an authorization request. Errors before the redirect URI is trusted are shown on the page, never redirected. */
  async function check(q: AuthorizeQuery) {
    if (!enabled()) throw new HttpError(404, t('Connecting AI assistants is not available on this platform'));
    const client = await resolveClient(q.client_id);
    if (!client) throw new HttpError(400, t('Unknown application: ask your assistant to connect again'));
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) throw new HttpError(400, t('This return address is not registered for this application'));
    if (q.response_type !== 'code') throw new HttpError(400, t('Unsupported response_type (code expected)'));
    if (q.code_challenge_method !== 'S256' || !q.code_challenge || !/^[A-Za-z0-9\-_]{43}$/.test(q.code_challenge)) throw new HttpError(400, t('PKCE (S256) is required'));
    if (q.resource !== undefined && q.resource !== '' && q.resource !== resource && q.resource !== issuer) throw new HttpError(400, t('This server only issues tokens for {resource}', { resource }));
    if (q.state !== undefined && q.state.length > 1000) throw new HttpError(400, t('state is too long'));
    return client;
  }
  const back = (q: AuthorizeQuery, params: Record<string, string>) => {
    const u = new URL(q.redirect_uri!);
    for (const [k, v] of Object.entries({ ...params, ...(q.state !== undefined ? { state: q.state } : {}), iss: issuer })) u.searchParams.set(k, v);
    return u.toString();
  };

  app.get('/api/oauth/request', async (req) => {
    const a = me(req);
    const q = req.query as AuthorizeQuery;
    const client = await check(q);
    const staff = isStaff(a);
    const sites = (await db.query(
      staff ? `SELECT s.id, s.name, s.client_id, c.name AS client_name FROM sites s JOIN clients c ON c.id=s.client_id WHERE NOT c.private ORDER BY c.name, s.name LIMIT 500`
        : `SELECT s.id, s.name, s.client_id FROM sites s WHERE s.client_id=$1 AND ($2 OR EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id=s.id AND sp.user_id=$3)) ORDER BY s.name`,
      staff ? [] : [a.clientId ?? 0, a.clientRole === 'owner', a.id])).rows;
    let redirectHost = q.redirect_uri!;
    try { const u = new URL(q.redirect_uri!); redirectHost = u.host || `${u.protocol}//`; } catch { /* checked above */ }
    return { client: { name: client.name, client_id: client.client_id, redirect_host: redirectHost, verified_url: client.client_id.startsWith('https://') },
      user: { name: a.name, email: a.email }, staff, sites, maxDays: staff ? 30 : 90 };
  });

  const consentSchema = z.object({
    level: z.number().int().min(0).max(3),
    site_ids: z.array(z.number().int().positive()).max(500).default([]),
    client_ids: z.array(z.number().int().positive()).max(200).default([]),
    non_production: z.boolean().default(false),
    expires_days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
  });

  app.post('/api/oauth/approve', async (req) => {
    const a = me(req);
    const body = (req.body ?? {}) as { request?: AuthorizeQuery; consent?: unknown };
    const q = body.request ?? {};
    const client = await check(q);
    const c = consentSchema.parse(body.consent);
    const { row } = await createAiAccess(db, a, aiAccessSchema.parse({
      name: client.name.slice(0, 60).padEnd(2, '.'), max_level: c.level, permissions: PERMISSIONS_BY_LEVEL[c.level], site_ids: c.site_ids, client_ids: c.client_ids,
      non_production: c.non_production, daily_budget: 50, expires_days: c.expires_days,
    }), { clientId: client.client_id, allSites: true });
    const code = randomBytes(32).toString('base64url');
    await db.query(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, token_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8::int || ' milliseconds')::interval)`,
      [sha256(code), client.client_id, a.id, q.redirect_uri, q.code_challenge, q.resource || null, row.id, CODE_TTL_MS]);
    await db.query(`DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 day'`);
    return { redirect: back(q, { code }) };
  });

  app.post('/api/oauth/deny', async (req) => {
    me(req);
    const q = ((req.body ?? {}) as { request?: AuthorizeQuery }).request ?? {};
    await check(q);
    return { redirect: back(q, { error: 'access_denied', error_description: t('The user refused the connection') }) };
  });
}
