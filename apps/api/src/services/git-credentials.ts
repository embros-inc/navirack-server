/**
 * Private Git accesses (schema 46): deploy keys over SSH and access tokens over HTTPS, owned by a client or by the
 * team. Secrets never leave the panel except inside the deploy spec sent to the agent for one fetch.
 */
import type { Ctx, Actor } from '../app-context.js';
import { isStaff } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { decryptSecret, HttpError } from '../lib/core.js';
import { parseGitAddress, withToken } from '../lib/git-source.js';
import { t } from '../lib/i18n.js';

export interface GitCredentialRow {
  id: number; client_id: number | null; name: string; kind: 'ssh_key' | 'https_token'; host: string; port: number;
  username: string | null; secret_enc: string; public_key: string | null; known_hosts: string | null; fingerprints: string[]; pinned: boolean;
}

/** What may be shown: never the secret. */
export function publicCredential(r: GitCredentialRow & { created_at?: string; last_used_at?: string | null; used_by?: number }) {
  return {
    id: r.id, client_id: r.client_id, name: r.name, kind: r.kind, host: r.host, port: r.port, username: r.username,
    public_key: r.public_key, fingerprints: r.fingerprints, pinned: r.pinned, created_at: r.created_at, last_used_at: r.last_used_at ?? null, used_by: r.used_by ?? 0,
  };
}

/**
 * Checks that an actor may attach an access to a site of `clientId` with this repository address: the access is the
 * client's own (or the team's, for staff), it is for the same host, and its kind matches the address (a deploy key
 * needs an SSH address, a token an HTTPS one).
 */
export async function assertCredentialUsable(q: Queryable, a: Actor, credentialId: number, clientId: number, repo: string | null): Promise<GitCredentialRow> {
  const c = (await q.query<GitCredentialRow>(`SELECT * FROM git_credentials WHERE id=$1`, [credentialId])).rows[0];
  if (!c || (c.client_id !== null && c.client_id !== clientId) || (c.client_id === null && !isStaff(a))) throw new HttpError(404, t('Git access not found'));
  if (!repo) throw new HttpError(422, t('A Git access needs a repository address'));
  const addr = parseGitAddress(repo);
  if (!addr) throw new HttpError(422, t('Invalid Git repository address'));
  if (addr.host !== c.host) throw new HttpError(422, t('This access is for {host}, the repository is on {other}', { host: c.host, other: addr.host }));
  if (c.kind === 'ssh_key' && addr.protocol !== 'ssh') throw new HttpError(422, t('A deploy key needs an SSH address (git@{host}:owner/repo.git)', { host: c.host }));
  if (c.kind === 'https_token' && addr.protocol !== 'https') throw new HttpError(422, t('An access token needs an HTTPS address'));
  if (c.kind === 'ssh_key' && addr.port !== c.port) throw new HttpError(422, t('This access is for port {port}', { port: c.port }));
  return c;
}

/** The git part of a deploy spec: the address and reference, plus the access when the site uses one. */
export async function gitSpecFor(ctx: Ctx, env: { id: number; git_repo: string | null; git_credential_id?: number | null }, ref: string) {
  if (!env.git_repo) return null;
  if (!env.git_credential_id) return { repo: env.git_repo, ref };
  const c = (await ctx.db.query<GitCredentialRow>(`SELECT * FROM git_credentials WHERE id=$1`, [env.git_credential_id])).rows[0];
  if (!c) throw new Error(t('Git access not found'));
  await ctx.db.query(`UPDATE git_credentials SET last_used_at=now() WHERE id=$1`, [c.id]);
  const secret = decryptSecret(ctx.cfg.appKey, c.secret_enc);
  if (c.kind === 'https_token') return { repo: withToken(env.git_repo, secret, c.username), ref };
  if (ctx.cfg.orchestrator !== 'native' && ctx.cfg.orchestrator !== 'fake') throw new Error(t('Deploy keys need the Navirack engine'));
  return { repo: env.git_repo, ref, sshKey: secret, knownHosts: c.known_hosts ?? '' };
}
