/**
 * The panel signs the calls it hands to the agents of secondary servers (Ed25519). An agent that knows
 * the panel's public key (written at join time) runs only signed calls meant for its own token, recent,
 * and never twice: a man in the middle, even with a valid certificate for the panel's domain, cannot
 * make a server run anything. The key is derived from APP_KEY, so it survives restarts and needs no
 * storage; certificate renewals do not touch it.
 */
import { createPrivateKey, createPublicKey, hkdfSync, sign, type KeyObject } from 'node:crypto';

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const cache = new WeakMap<Buffer, { priv: KeyObject; pub: string }>();

function keys(appKey: Buffer) {
  let k = cache.get(appKey);
  if (!k) {
    // 'gsm-agent-calls-v1': fixed derivation label from before the rename to Navirack. Changing it would change the
    // panel's key, which every secondary server has pinned (they would refuse the panel's calls until joined again).
    const seed = Buffer.from(hkdfSync('sha256', appKey, Buffer.alloc(0), 'gsm-agent-calls-v1', 32));
    const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
    const pub = (createPublicKey(priv).export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('base64url');
    cache.set(appKey, (k = { priv, pub }));
  }
  return k;
}

/** The public key agents pin (base64url, 32 bytes). */
export function panelPublicKey(appKey: Buffer): string { return keys(appKey).pub; }

/** Signed envelope of a batch of calls for the server whose token hash is tokenHash (hex sha256). */
export function signCalls(appKey: Buffer, tokenHash: string, calls: unknown[]): { signed: string; sig: string } {
  const signed = JSON.stringify({ to: tokenHash, at: Date.now(), calls });
  return { signed, sig: sign(null, Buffer.from(signed), keys(appKey).priv).toString('base64url') };
}
