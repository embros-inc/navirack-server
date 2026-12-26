/**
 * Private container registries (schema 48): a user name and a password or token for the images a build pulls,
 * owned by a client or by the team. The secret only leaves the panel inside the deploy spec sent to the agent, which
 * writes it to a private Docker configuration for that build alone (agent/registry.go).
 */
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { decryptSecret, HttpError } from '../lib/core.js';
import { imageRegistry } from '../lib/image-ref.js';
import { t } from '../lib/i18n.js';

export interface RegistryCredentialRow {
  id: number; client_id: number | null; name: string; host: string; username: string; secret_enc: string;
  created_at?: string; last_used_at?: string | null;
}

/** What may be shown: never the secret. */
export function publicRegistryCredential(r: RegistryCredentialRow & { used_by?: number }) {
  return { id: r.id, client_id: r.client_id, name: r.name, host: r.host, username: r.username, created_at: r.created_at, last_used_at: r.last_used_at ?? null, used_by: r.used_by ?? 0 };
}

/**
 * Checks that an actor may attach a registry access to a site of `clientId`: it is the client's own (or the team's,
 * for staff only, so a client never pulls with the host's credentials), and with a ready-made image it is for the
 * image's registry.
 */
export async function assertRegistryUsable(q: Queryable, a: Actor, credentialId: number, clientId: number, image: string | null): Promise<RegistryCredentialRow> {
  const c = (await q.query<RegistryCredentialRow>(`SELECT * FROM registry_credentials WHERE id=$1`, [credentialId])).rows[0];
  if (!c || (c.client_id !== null && c.client_id !== clientId) || (c.client_id === null && !isStaff(a))) throw new HttpError(404, t('Registry access not found'));
  if (image && imageRegistry(image) !== c.host) throw new HttpError(422, t('This access is for {host}, the image is on {other}', { host: c.host, other: imageRegistry(image) }));
  return c;
}

/** The registries part of a deploy spec. */
export async function registriesFor(ctx: Ctx, env: { registry_credential_id?: number | null; build_mode?: string | null }) {
  if (!env.registry_credential_id || !env.build_mode || env.build_mode === 'pack') return [];
  const c = (await ctx.db.query<RegistryCredentialRow>(`SELECT * FROM registry_credentials WHERE id=$1`, [env.registry_credential_id])).rows[0];
  if (!c) throw new Error(t('Registry access not found'));
  if (ctx.cfg.orchestrator !== 'native' && ctx.cfg.orchestrator !== 'fake') throw new Error(t('Private registries need the Navirack engine'));
  await ctx.db.query(`UPDATE registry_credentials SET last_used_at=now() WHERE id=$1`, [c.id]);
  return [{ host: c.host, username: c.username, password: decryptSecret(ctx.cfg.appKey, c.secret_enc) }];
}
