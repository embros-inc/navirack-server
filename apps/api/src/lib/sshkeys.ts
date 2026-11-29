/** SSH keys: generation (ed25519, OpenSSH format), comparison and fingerprints. ssh2 is loaded on first use. */
import { createHash } from 'node:crypto';

export async function generateSshKeyPair(comment: string) {
  const { utils } = await (await import('./ssh2.js')).loadSsh2();
  const k = utils.generateKeyPairSync('ed25519', { comment });
  return { publicKey: k.public.trim(), privateKey: k.private };
}

/** "type base64" without the comment, for comparisons. */
export const keyBody = (k: string) => k.trim().split(/\s+/).slice(0, 2).join(' ');

/** OpenSSH-style SHA256 fingerprint of a public key line or of raw key data. */
export function fingerprint(pub: string | Buffer) {
  const data = typeof pub === 'string' ? Buffer.from(pub.trim().split(/\s+/)[1] ?? '', 'base64') : pub;
  return 'SHA256:' + createHash('sha256').update(data).digest('base64').replace(/=+$/, '');
}
