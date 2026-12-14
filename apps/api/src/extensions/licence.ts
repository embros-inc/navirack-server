/**
 * Licences of the private extension modules (e.g. the hosting providers module).
 *
 * File format (JSON, at most 16 KB):
 *   { "format": "navirack-licence-1", "kid": "<key id>", "payload": "<base64url(JSON)>", "signature": "<base64url(Ed25519)>" }
 * The signature covers the ASCII bytes of the format followed by a dot (`navirack-licence-1.`), then the payload string exactly as written, so no JSON
 * canonicalisation is involved. Licences issued before the rename to Navirack carry the former format name
 * (LEGACY_LICENCE_FORMAT) and stay valid until they expire. The payload JSON is described by LicencePayload. Verification is offline, with the
 * public keys embedded in this build (licence-keys.ts); the matching private keys are never in any repository.
 *
 * An expired or over-limit licence never stops, slows or changes a hosted site: after a grace period it only
 * disables the module's administration actions (state "restricted").
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { t } from '../lib/i18n.js';

export const LICENCE_FORMAT = 'navirack-licence-1';
export const LEGACY_LICENCE_FORMAT = 'gsm-licence-1';
export const GRACE_DAYS = 14;
const DAY = 86_400_000;
const MAX_SIZE = 16 * 1024;
const META_KEY = 'licence';
const OVER_SINCE_KEY = 'licence_over_limit_since';

const payloadSchema = z.object({
  v: z.literal(1),
  id: z.string().min(1).max(80),
  licensee: z.string().min(1).max(200),
  edition: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  max_servers: z.number().int().min(1).max(100_000),
  features: z.array(z.string().regex(/^[a-z][a-z0-9_.-]{0,40}$/)).max(64),
  issued_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
});
export type LicencePayload = z.infer<typeof payloadSchema>;

const fileSchema = z.object({
  format: z.enum([LICENCE_FORMAT, LEGACY_LICENCE_FORMAT]),
  kid: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  payload: z.string().regex(/^[A-Za-z0-9_-]+$/).max(MAX_SIZE),
  signature: z.string().regex(/^[A-Za-z0-9_-]+$/).max(200),
});

/** Public keys by key id: PEM (SPKI) or base64 of the raw 32-byte Ed25519 key. */
export type LicenceKeys = Record<string, string>;

export type VerifyResult = { ok: true; licence: LicencePayload; kid: string } | { ok: false; error: string };

function toKey(k: string): KeyObject {
  if (k.includes('BEGIN PUBLIC KEY')) return createPublicKey(k);
  const raw = Buffer.from(k, 'base64');
  if (raw.length !== 32) throw new Error('bad raw key');
  // SPKI DER prefix of an Ed25519 public key, followed by the 32 raw bytes.
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
}

/** Checks the signature and the fields of a licence file. Never throws; errors are in French (shown as-is). */
export function verifyLicence(text: string, keys: LicenceKeys, now = new Date()): VerifyResult {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: t('Empty licence file') };
  if (Buffer.byteLength(text) > MAX_SIZE) return { ok: false, error: t('Licence file too large') };
  let file: z.infer<typeof fileSchema>;
  try {
    const f = fileSchema.safeParse(JSON.parse(text));
    if (!f.success) return { ok: false, error: t('Unreadable licence file (unexpected format)') };
    file = f.data;
  } catch { return { ok: false, error: t('Unreadable licence file (invalid JSON)') }; }
  const pem = Object.prototype.hasOwnProperty.call(keys, file.kid) ? keys[file.kid] : undefined;
  if (!pem) return { ok: false, error: t('Licence signed by a key unknown to this Navirack version') };
  let good = false;
  try {
    good = verify(null, Buffer.from(`${file.format}.${file.payload}`, 'ascii'), toKey(pem), Buffer.from(file.signature, 'base64url'));
  } catch { good = false; }
  if (!good) return { ok: false, error: t('Invalid licence signature') };
  let payload: LicencePayload;
  try {
    const p = payloadSchema.safeParse(JSON.parse(Buffer.from(file.payload, 'base64url').toString('utf8')));
    if (!p.success) return { ok: false, error: t('Invalid licence content') };
    payload = p.data;
  } catch { return { ok: false, error: t('Invalid licence content') }; }
  if (Date.parse(payload.expires_at) <= Date.parse(payload.issued_at)) return { ok: false, error: t('Inconsistent licence (expiry before issue)') };
  // A licence issued in the future (beyond clock skew) is refused: it usually means a wrong server clock.
  if (Date.parse(payload.issued_at) > now.getTime() + DAY) return { ok: false, error: t('Licence not valid yet: check the server clock') };
  return { ok: true, licence: payload, kid: file.kid };
}

export type LicenceState = 'none' | 'invalid' | 'valid' | 'grace' | 'restricted';

export interface LicenceStatus {
  state: LicenceState;
  /** Module administration actions allowed (valid or grace). */
  adminAllowed: boolean;
  error?: string;
  licence?: LicencePayload & { kid: string };
  servers_used: number;
  expired: boolean;
  over_limit: boolean;
  /** End of the grace period when one is running (expiry or server limit). */
  grace_until: string | null;
  /** French message for the interface (null when everything is fine). */
  message: string | null;
}

const fmt = (d: Date) => d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Pure state computation. Expiry: grace until expires_at + 14 days. Server limit: grace until the first time the
 * limit was seen exceeded + 14 days. The worst of the two wins.
 */
export function computeState(lic: LicencePayload, now: Date, serversUsed: number, overSince: Date | null): Omit<LicenceStatus, 'licence' | 'error'> {
  const exp = new Date(lic.expires_at);
  const expired = now.getTime() > exp.getTime();
  const overLimit = serversUsed > lic.max_servers;
  const ends: Date[] = [];
  if (expired) ends.push(new Date(exp.getTime() + GRACE_DAYS * DAY));
  if (overLimit) ends.push(new Date((overSince ?? now).getTime() + GRACE_DAYS * DAY));
  const end = ends.length ? new Date(Math.min(...ends.map((d) => d.getTime()))) : null;
  const restricted = !!end && now.getTime() > end.getTime();
  const state: LicenceState = !end ? 'valid' : restricted ? 'restricted' : 'grace';
  const why = [
    expired ? t('the licence expired on {value}', { value: fmt(exp) }) : null,
    overLimit ? t('{serversUsed} servers are used for {max_servers} allowed', { serversUsed, max_servers: lic.max_servers }) : null,
  ].filter(Boolean).join(' et ');
  let message: string | null = null;
  if (state === 'grace') message = t('Warning: {why}. The module\'s admin actions will stay available until {value}, then will be turned off. Hosted sites are never stopped or slowed down.', { why, value: fmt(end!) });
  if (state === 'restricted') message = t('Invalid licence: {why}. Since {value}, the module\'s admin actions are turned off (read-only). Hosted sites keep running normally. Install an up-to-date licence to restore them.', { why, value: fmt(end!) });
  if (state === 'valid' && exp.getTime() - now.getTime() < 30 * DAY) message = t('The licence expires on {value}: remember to renew it.', { value: fmt(exp) });
  return { state, adminAllowed: state !== 'restricted', servers_used: serversUsed, expired, over_limit: overLimit, grace_until: end?.toISOString() ?? null, message };
}

/** The installed licence of a panel (stored in navirack_meta), with a short cache: checked on every module write. */
export class LicenceManager {
  private cache: { at: number; status: LicenceStatus } | null = null;
  constructor(private db: Db, private keys: LicenceKeys, private now: () => Date = () => new Date(), private ttlMs = 60_000) {}

  /** Number of servers billed: every server that is not disabled (the panel's own host included). */
  async serversUsed(): Promise<number> {
    return (await this.db.query(`SELECT count(*)::int AS n FROM servers WHERE status <> 'disabled'`)).rows[0]?.n ?? 0;
  }

  async raw(): Promise<string | null> {
    return (await this.db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [META_KEY])).rows[0]?.value ?? null;
  }

  /** Verifies then stores a licence. Returns the error (French) when it is refused; nothing is stored then. */
  async install(text: string): Promise<{ ok: true; status: LicenceStatus } | { ok: false; error: string }> {
    const v = verifyLicence(text, this.keys, this.now());
    if (!v.ok) return v;
    await this.db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [META_KEY, text.trim()]);
    await this.db.query(`DELETE FROM navirack_meta WHERE key=$1`, [OVER_SINCE_KEY]);
    this.cache = null;
    return { ok: true, status: await this.status() };
  }

  async remove() {
    await this.db.query(`DELETE FROM navirack_meta WHERE key IN ($1,$2)`, [META_KEY, OVER_SINCE_KEY]);
    this.cache = null;
  }

  invalidate() { this.cache = null; }

  async status(): Promise<LicenceStatus> {
    const t = Date.now();
    if (this.cache && t - this.cache.at < this.ttlMs) return this.cache.status;
    const status = await this.compute();
    this.cache = { at: t, status };
    return status;
  }

  private async compute(): Promise<LicenceStatus> {
    const servers = await this.serversUsed();
    const text = await this.raw();
    const base = { servers_used: servers, expired: false, over_limit: false, grace_until: null };
    if (!text) return { ...base, state: 'none', adminAllowed: false, message: null };
    const now = this.now();
    const v = verifyLicence(text, this.keys, now);
    if (!v.ok) return { ...base, state: 'invalid', adminAllowed: false, error: v.error, message: t('Installed licence refused: {error}.', { error: v.error }) };
    // Remember when the server limit was first exceeded: the grace period starts there, restarts after a fix.
    let since: Date | null = null;
    if (servers > v.licence.max_servers) {
      const row = (await this.db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [OVER_SINCE_KEY])).rows[0];
      if (row) since = new Date(row.value);
      else {
        since = now;
        await this.db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING`, [OVER_SINCE_KEY, now.toISOString()]);
      }
    } else {
      await this.db.query(`DELETE FROM navirack_meta WHERE key=$1`, [OVER_SINCE_KEY]);
    }
    return { ...computeState(v.licence, now, servers, since), licence: { ...v.licence, kid: v.kid } };
  }
}
