/**
 * Forge connections (GitHub, GitLab, Gitea/Forgejo, Bitbucket): connect an account with a token, list its repositories,
 * and get one ready for a new site (deploy key added on the forge). Same ownership rules as Git accesses: clients
 * manage their own (owner only), staff the team's.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { hiddenFromStaff, isStaff } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError } from '../lib/core.js';
import { FORGE_DEFAULT_URL, FORGE_PROVIDERS, forgeAccount, forgeRepos, isRepoFullName, normalizeForgeUrl } from '../lib/forges.js';
import { t } from '../lib/i18n.js';
import { accessOf, forgeFetchOf, prepareForgeRepo, publicForgeConnection, usableForge, type ForgeConnectionRow } from '../services/forges.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerForges(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  const ownerOf = async (a: Actor, clientId: number | null | undefined, write: boolean): Promise<number | null> => {
    if (isStaff(a)) {
      if (clientId != null && await hiddenFromStaff(db, a, clientId)) throw new HttpError(404, t('Client'));
      return clientId ?? null;
    }
    if (!a.clientId || (clientId != null && clientId !== a.clientId)) throw new HttpError(404, t('Client'));
    if (write && a.clientRole !== 'owner') throw forbidden(t('Only the account owner manages forge connections'));
    return a.clientId;
  };

  app.get('/api/forge-connections', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const owner = await ownerOf(a, q.client_id, false);
    const rows = (await db.query(
      `SELECT f.*, (SELECT count(*)::int FROM environments e WHERE e.forge_connection_id=f.id) AS used_by FROM forge_connections f
        WHERE ${owner === null ? 'f.client_id IS NULL' : isStaff(a) ? '(f.client_id=$1 OR f.client_id IS NULL)' : 'f.client_id=$1'} ORDER BY f.provider, f.account, f.id`,
      owner === null ? [] : [owner])).rows;
    return rows.map(publicForgeConnection);
  });

  app.post('/api/forge-connections', async (req) => {
    const a = me(req);
    const b = z.object({
      provider: z.enum(FORGE_PROVIDERS as [string, ...string[]]),
      url: z.string().max(300).optional(),
      client_id: id.nullable().optional(),
      token: z.string().min(8).max(500).regex(/^[\x21-\x7e]+$/, t('The token holds unexpected characters')),
      username: z.string().min(1).max(100).regex(/^[A-Za-z0-9._@-]+$/).optional(),
    }).strict().parse(req.body ?? {});
    const owner = await ownerOf(a, b.client_id, true);
    const provider = b.provider as keyof typeof FORGE_DEFAULT_URL;
    const url = b.url ? normalizeForgeUrl(b.url) : FORGE_DEFAULT_URL[provider];
    if (!url) throw new HttpError(422, provider === 'gitea' ? t('Give the address of the Gitea or Forgejo server') : t('Invalid forge address (https:// expected)'));
    if (provider === 'bitbucket' && !b.username) throw new HttpError(422, t('Bitbucket needs the account user name with the token'));
    let account: string;
    try { account = await forgeAccount(forgeFetchOf(ctx), { provider, url, token: b.token, username: b.username ?? null }); }
    catch (e) { throw new HttpError(422, t('Forge {provider}: {value}', { provider, value: (e as Error).message })); }
    const row = (await db.query<ForgeConnectionRow>(
      `INSERT INTO forge_connections (client_id, provider, url, account, username, token_enc, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [owner, provider, url, account, b.username ?? null, encryptSecret(ctx.cfg.appKey, b.token), a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: owner, action: 'forge_connection.created', details: { id: row.id, provider, url, account } });
    return publicForgeConnection(row);
  });

  app.delete('/api/forge-connections/:id', async (req) => {
    const a = me(req);
    const row = (await db.query<ForgeConnectionRow>(`SELECT * FROM forge_connections WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!row) throw new HttpError(404, t('Forge connection not found'));
    if (row.client_id === null ? !isStaff(a) : (await ownerOf(a, row.client_id, true)) !== row.client_id) throw new HttpError(404, t('Forge connection not found'));
    // Sites keep deploying with their own deploy key; only the link to the account goes.
    await db.query(`DELETE FROM forge_connections WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: row.client_id, action: 'forge_connection.removed', details: { id: row.id, provider: row.provider } });
    return { ok: true };
  });

  app.get('/api/forge-connections/:id/repos', async (req) => {
    const a = me(req);
    const q = z.object({ page: z.coerce.number().int().min(1).max(100).default(1), q: z.string().max(100).default(''), client_id: id.optional() }).parse(req.query ?? {});
    const row = (await db.query<ForgeConnectionRow>(`SELECT * FROM forge_connections WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!row) throw new HttpError(404, t('Forge connection not found'));
    const c = await usableForge(db, a, row.id, row.client_id ?? (isStaff(a) ? q.client_id ?? null : a.clientId));
    try { return { repos: await forgeRepos(forgeFetchOf(ctx), accessOf(ctx, c), q.page, q.q.trim()) }; }
    catch (e) { throw new HttpError(422, t('Forge {provider}: {value}', { provider: c.provider, value: (e as Error).message })); }
  });

  app.post('/api/forge-connections/:id/prepare', async (req) => {
    const a = me(req);
    const b = z.object({ full_name: z.string().refine(isRepoFullName, t('Invalid repository name')), client_id: id }).strict().parse(req.body ?? {});
    if (!isStaff(a) && (a.clientId !== b.client_id || a.clientRole !== 'owner')) throw forbidden();
    if (isStaff(a) && await hiddenFromStaff(db, a, b.client_id)) throw new HttpError(404, t('Client'));
    const c = await usableForge(db, a, id.parse((req.params as any).id), b.client_id);
    const r = await prepareForgeRepo(ctx, a, c, b.full_name, b.client_id);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: b.client_id, action: 'forge_connection.repo_prepared', details: { connection: c.id, repo: r.forge_repo, git_credential_id: r.git_credential_id } });
    return r;
  });
}
