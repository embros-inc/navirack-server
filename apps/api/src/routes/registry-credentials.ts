/**
 * Private container registries: a user name and a password or token per registry host, for a client's sites or for
 * the team. Same ownership rules as Git accesses (routes/git-credentials.ts): clients manage their own (owner only),
 * staff see them and manage the team's.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { hiddenFromStaff, isStaff } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError } from '../lib/core.js';
import { normalizeRegistryHost } from '../lib/image-ref.js';
import { t } from '../lib/i18n.js';
import { publicRegistryCredential, type RegistryCredentialRow } from '../services/registry-credentials.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerRegistryCredentials(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  const ownerOf = async (a: Actor, clientId: number | null | undefined, write: boolean): Promise<number | null> => {
    if (isStaff(a)) {
      if (clientId != null && await hiddenFromStaff(db, a, clientId)) throw new HttpError(404, t('Client'));
      return clientId ?? null;
    }
    if (!a.clientId || (clientId != null && clientId !== a.clientId)) throw new HttpError(404, t('Client'));
    if (write && a.clientRole !== 'owner') throw forbidden(t('Only the account owner manages registry accesses'));
    return a.clientId;
  };

  app.get('/api/registry-credentials', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const owner = await ownerOf(a, q.client_id, false);
    const rows = (await db.query(
      `SELECT r.*, (SELECT count(*)::int FROM environments e WHERE e.registry_credential_id=r.id) AS used_by FROM registry_credentials r
        WHERE ${owner === null ? 'r.client_id IS NULL' : isStaff(a) ? '(r.client_id=$1 OR r.client_id IS NULL)' : 'r.client_id=$1'} ORDER BY r.name, r.id`,
      owner === null ? [] : [owner])).rows;
    return rows.map(publicRegistryCredential);
  });

  app.post('/api/registry-credentials', async (req) => {
    const a = me(req);
    const b = z.object({
      name: z.string().trim().min(1).max(60),
      client_id: id.nullable().optional(),
      host: z.string().min(3).max(260),
      username: z.string().min(1).max(200).regex(/^[^\s:]+$/, t('The user name holds unexpected characters')),
      password: z.string().min(1).max(4096).regex(/^[^\r\n\0]+$/, t('The password holds unexpected characters')),
    }).strict().parse(req.body ?? {});
    const owner = await ownerOf(a, b.client_id, true);
    const host = normalizeRegistryHost(b.host);
    if (!host) throw new HttpError(422, t('Invalid registry address'));
    const row = (await db.query<RegistryCredentialRow>(
      `INSERT INTO registry_credentials (client_id, name, host, username, secret_enc, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [owner, b.name, host, b.username, encryptSecret(ctx.cfg.appKey, b.password), a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: owner, action: 'registry_credential.created', details: { id: row.id, host } });
    return publicRegistryCredential(row);
  });

  app.delete('/api/registry-credentials/:id', async (req) => {
    const a = me(req);
    const row = (await db.query<RegistryCredentialRow>(`SELECT * FROM registry_credentials WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!row) throw new HttpError(404, t('Registry access not found'));
    if (row.client_id === null ? !isStaff(a) : (await ownerOf(a, row.client_id, true)) !== row.client_id) throw new HttpError(404, t('Registry access not found'));
    const used = (await db.query(`SELECT count(*)::int AS n FROM environments WHERE registry_credential_id=$1`, [row.id])).rows[0].n;
    if (used) throw new HttpError(409, t('Used by {n} site(s): change their registry access first', { n: used }));
    await db.query(`DELETE FROM registry_credentials WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: row.client_id, action: 'registry_credential.removed', details: { id: row.id, host: row.host } });
    return { ok: true };
  });
}
