/**
 * Passkeys (WebAuthn): registration from the profile page, discoverable sign-in, and use as a second factor.
 * Challenges are kept server-side (webauthn_challenges), live 5 minutes and are deleted when used.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { Queryable } from '../db/index.js';
import { audit, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

/** Loaded with the first passkey: the certificate parsers it brings weigh more than any other module of the panel. */
const webauthn = () => import('@simplewebauthn/server');

export interface RelyingParty { id: string; origin: string; name: string; appKey: Buffer }
export type ChallengePurpose = 'register' | 'login' | 'second_factor';

const CHALLENGE_TTL_SECONDS = 300;
export const MAX_PASSKEYS_PER_USER = 20;
// EdDSA, ES256, RS256.
const ALGORITHMS = [-8, -7, -257];

/** RP ID and origin come from the public URL of the panel. */
export function relyingParty(publicUrl: string, appKey: Buffer, name = 'Navirack'): RelyingParty {
  const u = new URL(publicUrl);
  return { id: u.hostname, origin: u.origin, name, appKey };
}

/** Relying party of the panel, from the configuration. */
export const rpFor = (cfg: { publicUrl: string; appKey: Buffer }, name?: string) => relyingParty(cfg.publicUrl, cfg.appKey, name);

/** Opaque, stable WebAuthn user handle: never reveals the numeric user id. */
export function userHandle(rp: RelyingParty, userId: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(createHmac('sha256', rp.appKey).update(`webauthn-user:${userId}`).digest());
}

async function storeChallenge(q: Queryable, challenge: string, purpose: ChallengePurpose, userId: number | null) {
  await q.query(`DELETE FROM webauthn_challenges WHERE created_at < now() - ($1 || ' seconds')::interval`, [String(CHALLENGE_TTL_SECONDS)]);
  await q.query(`INSERT INTO webauthn_challenges (challenge, purpose, user_id) VALUES ($1,$2,$3)`, [challenge, purpose, userId]);
}

/** Consumes the challenge echoed in clientDataJSON (single use). Throws when unknown, expired or for another purpose/user. */
async function takeChallenge(q: Queryable, clientDataJSON: unknown, purpose: ChallengePurpose, userId: number | null): Promise<string> {
  let challenge: unknown;
  try { challenge = JSON.parse(Buffer.from(String(clientDataJSON), 'base64url').toString('utf8')).challenge; } catch { challenge = null; }
  if (typeof challenge !== 'string' || !challenge) throw new HttpError(401, t('Passkey refused'));
  const row = (await q.query(
    `DELETE FROM webauthn_challenges WHERE challenge=$1 RETURNING purpose, user_id, created_at > now() - ($2 || ' seconds')::interval AS fresh`,
    [challenge, String(CHALLENGE_TTL_SECONDS)])).rows[0];
  if (!row || !row.fresh || row.purpose !== purpose || (userId !== null && row.user_id !== userId)) throw new HttpError(401, t('Request expired: start again'));
  return challenge;
}

export async function registrationOptions(q: Queryable, rp: RelyingParty, user: { id: number; email: string; name: string }) {
  const existing = (await q.query(`SELECT credential_id, transports FROM passkeys WHERE user_id=$1`, [user.id])).rows;
  if (existing.length >= MAX_PASSKEYS_PER_USER) throw new HttpError(422, t('{MAX_PASSKEYS_PER_USER} passkeys at most', { MAX_PASSKEYS_PER_USER }));
  const options = await (await webauthn()).generateRegistrationOptions({
    rpName: rp.name, rpID: rp.id, userName: user.email, userDisplayName: user.name, userID: userHandle(rp, user.id),
    attestationType: 'none', supportedAlgorithmIDs: ALGORITHMS, timeout: CHALLENGE_TTL_SECONDS * 1000,
    excludeCredentials: existing.map((c) => ({ id: c.credential_id, transports: c.transports ?? [] })),
    // Discoverable credentials, so that a passkey alone can sign in.
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  });
  await storeChallenge(q, options.challenge, 'register', user.id);
  return options;
}

export async function registerPasskey(q: Queryable, rp: RelyingParty, userId: number, name: string, response: RegistrationResponseJSON) {
  const expectedChallenge = await takeChallenge(q, response?.response?.clientDataJSON, 'register', userId);
  let v;
  try {
    v = await (await webauthn()).verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: false, supportedAlgorithmIDs: ALGORITHMS });
  } catch (e) { throw new HttpError(422, t('Passkey refused: {value}', { value: (e as Error).message })); }
  if (!v.verified) throw new HttpError(422, t('Passkey refused'));
  const info = v.registrationInfo;
  if ((await q.query(`SELECT 1 FROM passkeys WHERE credential_id=$1`, [info.credential.id])).rows.length) throw new HttpError(409, t('This passkey is already registered'));
  const count = Number((await q.query(`SELECT count(*)::int AS n FROM passkeys WHERE user_id=$1`, [userId])).rows[0].n);
  return (await q.query(
    `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name, device_type, backed_up)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name, device_type, backed_up, created_at, last_used_at`,
    [userId, info.credential.id, Buffer.from(info.credential.publicKey).toString('base64url'), info.credential.counter,
      info.credential.transports ?? response.response.transports ?? [], name.trim() || t('Passkey {value}', { value: count + 1 }), info.credentialDeviceType, info.credentialBackedUp])).rows[0];
}

/** Options for a passkey sign-in without an address (discoverable credentials). */
export async function loginOptions(q: Queryable, rp: RelyingParty) {
  const options = await (await webauthn()).generateAuthenticationOptions({ rpID: rp.id, userVerification: 'required', timeout: CHALLENGE_TTL_SECONDS * 1000 });
  await storeChallenge(q, options.challenge, 'login', null);
  return options;
}

/** Options for a passkey used as second factor, once the first factor is verified (lists the user's credentials). */
export async function secondFactorOptions(q: Queryable, rp: RelyingParty, userId: number) {
  const creds = (await q.query(`SELECT credential_id, transports FROM passkeys WHERE user_id=$1`, [userId])).rows;
  const options = await (await webauthn()).generateAuthenticationOptions({
    rpID: rp.id, userVerification: 'preferred', timeout: CHALLENGE_TTL_SECONDS * 1000,
    allowCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports ?? [] })),
  });
  await storeChallenge(q, options.challenge, 'second_factor', userId);
  return options;
}

/**
 * Verifies an assertion: challenge (single use), origin, RP ID, signature, signature counter, and for a sign-in
 * user verification. With expectUserId (second factor) the credential must belong to that user.
 * Returns the user row of the credential's owner.
 */
export async function verifyPasskey(q: Queryable, rp: RelyingParty, response: AuthenticationResponseJSON, purpose: 'login' | 'second_factor', ip: string | null, expectUserId: number | null = null) {
  const expectedChallenge = await takeChallenge(q, response?.response?.clientDataJSON, purpose, expectUserId);
  const pk = (await q.query(`SELECT * FROM passkeys WHERE credential_id=$1`, [String(response?.id ?? '')])).rows[0];
  const user = pk && (await q.query(`SELECT * FROM users WHERE id=$1`, [pk.user_id])).rows[0];
  if (!pk || !user || user.disabled || user.is_service || (expectUserId !== null && user.id !== expectUserId)) throw new HttpError(401, t('Unknown passkey'));
  // A discoverable credential returns the user handle: it must be the one we issued.
  if (response.response.userHandle) {
    const got = Buffer.from(response.response.userHandle, 'base64url');
    const want = Buffer.from(userHandle(rp, user.id));
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, t('Unknown passkey'));
  }
  let v;
  try {
    v = await (await webauthn()).verifyAuthenticationResponse({
      response, expectedChallenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: purpose === 'login',
      credential: { id: pk.credential_id, publicKey: new Uint8Array(Buffer.from(pk.public_key, 'base64url')), counter: Number(pk.counter), transports: pk.transports ?? [] },
    });
  } catch { v = { verified: false } as const; }
  if (!v.verified) {
    await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.passkey_failed', details: { passkey: pk.name, purpose }, ip });
    throw new HttpError(401, t('Passkey refused'));
  }
  await q.query(`UPDATE passkeys SET counter=$2, last_used_at=now() WHERE id=$1`, [pk.id, v.authenticationInfo.newCounter]);
  return { user, passkey: { id: pk.id, name: pk.name } };
}
