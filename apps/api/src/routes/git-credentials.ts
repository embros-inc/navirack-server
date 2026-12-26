/**
 * Private Git accesses: deploy keys (SSH) and access tokens (HTTPS), for a client's sites or for the team.
 * Creating a deploy key generates the key pair here and reads the host keys of the Git server once (checked against
 * the published fingerprints of GitHub, GitLab and Bitbucket); the public key is shown to be added to the repository.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { hiddenFromStaff, isStaff } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError } from '../lib/core.js';
import { checkHostKeys, parseGitAddress } from '../lib/git-source.js';
import { isLocalHost } from '../lib/local-host.js';
import { customerHostAllowed } from '../lib/egress.js';
import { generateSshKeyPair } from '../lib/sshkeys.js';
import { t } from '../lib/i18n.js';
import { publicCredential, type GitCredentialRow } from '../services/git-credentials.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerGitCredentials(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  /** The client whose accesses the actor manages: their own (owner only), or any for staff; null = the team's. */
  const ownerOf = async (a: Actor, clientId: number | null | undefined, write: boolean): Promise<number | null> => {
    if (isStaff(a)) {
      if (clientId != null && await hiddenFromStaff(db, a, clientId)) throw new HttpError(404, t('Client'));
      return clientId ?? null;
    }
    if (!a.clientId || (clientId != null && clientId !== a.clientId)) throw new HttpError(404, t('Client'));
    if (write && a.clientRole !== 'owner') throw forbidden(t('Only the account owner manages Git accesses'));
    return a.clientId;
  };

  app.get('/api/git-credentials', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const owner = await ownerOf(a, q.client_id, false);
    const rows = (await db.query(
      `SELECT g.*, (SELECT count(*)::int FROM environments e WHERE e.git_credential_id=g.id) AS used_by FROM git_credentials g
        WHERE ${owner === null ? 'g.client_id IS NULL' : isStaff(a) ? '(g.client_id=$1 OR g.client_id IS NULL)' : 'g.client_id=$1'} ORDER BY g.name, g.id`,
      owner === null ? [] : [owner])).rows;
    return rows.map(publicCredential);
  });

  app.post('/api/git-credentials', async (req) => {
    const a = me(req);
    const b = z.object({
      name: z.string().trim().min(1).max(60),
      kind: z.enum(['ssh_key', 'https_token']),
      client_id: id.nullable().optional(),
      /** Any address of a repository on that host: tells the host (and port) of the access. */
      repo: z.string().min(3).max(500),
      token: z.string().min(8).max(500).regex(/^[\x21-\x7e]+$/, t('The token holds unexpected characters')).optional(),
      username: z.string().min(1).max(100).regex(/^[A-Za-z0-9._@-]+$/).optional(),
    }).strict().parse(req.body ?? {});
    const owner = await ownerOf(a, b.client_id, true);
    const addr = parseGitAddress(b.repo);
    if (!addr) throw new HttpError(422, t('Invalid Git repository address'));
    if (!isStaff(a) && (isLocalHost(addr.host) || !(await customerHostAllowed(addr.host)))) throw new HttpError(422, t('Local or private Git server address refused'));
    let row: GitCredentialRow;
    if (b.kind === 'https_token') {
      if (addr.protocol !== 'https') throw new HttpError(422, t('An access token needs an HTTPS address'));
      if (!b.token) throw new HttpError(422, t('Access token required'));
      row = (await db.query(
        `INSERT INTO git_credentials (client_id, name, kind, host, port, username, secret_enc, created_by) VALUES ($1,$2,'https_token',$3,$4,$5,$6,$7) RETURNING *`,
        [owner, b.name, addr.host, addr.port, b.username ?? null, encryptSecret(ctx.cfg.appKey, b.token), a.id])).rows[0];
    } else {
      if (addr.protocol !== 'ssh') throw new HttpError(422, t('A deploy key needs an SSH address (git@{host}:owner/repo.git)', { host: addr.host }));
      if (b.token) throw new HttpError(422, t('A deploy key is generated here: no token to give'));
      let hosts;
      try { hosts = checkHostKeys(addr.host, addr.port, await ctx.agent.gitHostKeys(addr.host, addr.port)); } catch (e) { throw new HttpError(422, t('Git server {host}: {value}', { host: addr.host, value: (e as Error).message })); }
      const pair = await generateSshKeyPair(`navirack-${b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
      row = (await db.query(
        `INSERT INTO git_credentials (client_id, name, kind, host, port, secret_enc, public_key, known_hosts, fingerprints, pinned, created_by)
         VALUES ($1,$2,'ssh_key',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [owner, b.name, addr.host, addr.port, encryptSecret(ctx.cfg.appKey, pair.privateKey), pair.publicKey, hosts.knownHosts, JSON.stringify(hosts.fingerprints), hosts.pinned, a.id])).rows[0];
    }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: owner, action: 'git_credential.created', details: { id: row.id, kind: row.kind, host: row.host } });
    return publicCredential(row);
  });

  app.delete('/api/git-credentials/:id', async (req) => {
    const a = me(req);
    const row = (await db.query<GitCredentialRow>(`SELECT * FROM git_credentials WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!row) throw new HttpError(404, t('Git access not found'));
    if (row.client_id === null ? !isStaff(a) : (await ownerOf(a, row.client_id, true)) !== row.client_id) throw new HttpError(404, t('Git access not found'));
    const used = (await db.query(`SELECT count(*)::int AS n FROM environments WHERE git_credential_id=$1`, [row.id])).rows[0].n;
    if (used) throw new HttpError(409, t('Used by {n} site(s): change their Git access first', { n: used }));
    await db.query(`DELETE FROM git_credentials WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: row.client_id, action: 'git_credential.removed', details: { id: row.id, host: row.host } });
    return { ok: true };
  });
}
