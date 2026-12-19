/**
 * Forge connections: access checks, the HTTP client (public HTTPS hosts only), and the two things done on the forge
 * for a site: a read-only deploy key (prepareForgeRepo) and a push webhook (attachForgeWebhook).
 */
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { decryptSecret, encryptSecret, HttpError } from '../lib/core.js';
import { forgeAddDeployKey, forgeAddWebhook, forgeRepos, type ForgeAccess, type ForgeFetch, type ForgeProvider } from '../lib/forges.js';
import { checkHostKeys, parseGitAddress } from '../lib/git-source.js';
import { generateSshKeyPair } from '../lib/sshkeys.js';
import { t } from '../lib/i18n.js';
import { assertPublicHttps } from './webhooks.js';
import { newWebhookSecret } from './automation.js';

export interface ForgeConnectionRow {
  id: number; client_id: number | null; provider: ForgeProvider; url: string; account: string; username: string | null; token_enc: string;
  created_at?: string; last_used_at?: string | null;
}

export function publicForgeConnection(r: ForgeConnectionRow & { used_by?: number }) {
  return { id: r.id, client_id: r.client_id, provider: r.provider, url: r.url, account: r.account, username: r.username, created_at: r.created_at, last_used_at: r.last_used_at ?? null, used_by: r.used_by ?? 0 };
}

/** Real HTTP client: every address is checked (HTTPS, public host) and redirects are refused. */
export const publicForgeFetch: ForgeFetch = async (url, init) => {
  await assertPublicHttps(url);
  return fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
};

export const forgeFetchOf = (ctx: Ctx): ForgeFetch => ctx.forgeFetch ?? publicForgeFetch;
export const accessOf = (ctx: Ctx, c: ForgeConnectionRow): ForgeAccess => ({ provider: c.provider, url: c.url, token: decryptSecret(ctx.cfg.appKey, c.token_enc), username: c.username });

/** A connection the actor may use for a site of `clientId`: the client's own, or the team's for staff. */
export async function usableForge(q: Queryable, a: Actor, connectionId: number, clientId: number | null): Promise<ForgeConnectionRow> {
  const c = (await q.query<ForgeConnectionRow>(`SELECT * FROM forge_connections WHERE id=$1`, [connectionId])).rows[0];
  if (!c) throw new HttpError(404, t('Forge connection not found'));
  if (c.client_id === null ? !isStaff(a) : (c.client_id !== clientId || (!isStaff(a) && a.clientId !== c.client_id))) throw new HttpError(404, t('Forge connection not found'));
  return c;
}

/**
 * Gets a repository ready for a site of `clientId`: generates a deploy key, checks the Git server's host keys, stores the
 * key as a Git access of that client, and adds its public half to the repository (read-only). Returns what New site needs.
 */
export async function prepareForgeRepo(ctx: Ctx, a: Actor, c: ForgeConnectionRow, fullName: string, clientId: number) {
  const f = forgeFetchOf(ctx); const access = accessOf(ctx, c);
  let repo;
  try { repo = (await forgeRepos(f, access, 1, fullName.split('/').pop() ?? '')).find((r) => r.full_name.toLowerCase() === fullName.toLowerCase()); }
  catch (e) { throw new HttpError(422, t('Forge {provider}: {value}', { provider: c.provider, value: (e as Error).message })); }
  if (!repo) throw new HttpError(404, t('Repository not found in this account'));
  const addr = parseGitAddress(repo.ssh_url);
  if (!addr || addr.protocol !== 'ssh') throw new HttpError(422, t('The forge gave no SSH address for this repository'));
  let hosts;
  try { hosts = checkHostKeys(addr.host, addr.port, await ctx.agent.gitHostKeys(addr.host, addr.port)); }
  catch (e) { throw new HttpError(422, t('Git server {host}: {value}', { host: addr.host, value: (e as Error).message })); }
  const label = `navirack-${repo.full_name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 60);
  const pair = await generateSshKeyPair(label);
  try { await forgeAddDeployKey(f, access, repo.full_name, label, pair.publicKey); }
  catch (e) { throw new HttpError(422, t('Forge {provider}: {value}', { provider: c.provider, value: (e as Error).message })); }
  const cred = (await ctx.db.query(
    `INSERT INTO git_credentials (client_id, name, kind, host, port, secret_enc, public_key, known_hosts, fingerprints, pinned, created_by)
     VALUES ($1,$2,'ssh_key',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [clientId, repo.full_name.slice(0, 60), addr.host, addr.port, encryptSecret(ctx.cfg.appKey, pair.privateKey), pair.publicKey, hosts.knownHosts, JSON.stringify(hosts.fingerprints), hosts.pinned, a.id])).rows[0];
  await ctx.db.query(`UPDATE forge_connections SET last_used_at=now() WHERE id=$1`, [c.id]);
  return { git_repo: repo.ssh_url, git_branch: repo.default_branch, git_credential_id: cred.id as number, forge_connection_id: c.id, forge_repo: repo.full_name, private: repo.private };
}

/** Adds the push webhook of an environment to its repository. Returns null when done, else the reason (shown, not fatal). */
export async function attachForgeWebhook(ctx: Ctx, env: { id: number; slug: string; webhook_secret?: string | null; forge_connection_id: number | null; forge_repo: string | null }): Promise<string | null> {
  if (!env.forge_connection_id || !env.forge_repo) return null;
  const c = (await ctx.db.query<ForgeConnectionRow>(`SELECT * FROM forge_connections WHERE id=$1`, [env.forge_connection_id])).rows[0];
  if (!c) return t('Forge connection not found');
  let secret = env.webhook_secret;
  if (!secret) { secret = newWebhookSecret(); await ctx.db.query(`UPDATE environments SET webhook_secret=$2 WHERE id=$1`, [env.id, secret]); }
  try {
    await forgeAddWebhook(forgeFetchOf(ctx), accessOf(ctx, c), env.forge_repo, `${ctx.cfg.publicUrl.replace(/\/$/, '')}/hooks/git/${env.slug}`, secret);
    return null;
  } catch (e) { return (e as Error).message; }
}
