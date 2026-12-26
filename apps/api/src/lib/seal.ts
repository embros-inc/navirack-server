/**
 * Sealed messages of a transfer between two Navirack servers: same format as the agents' streams (agent/moveseal.go,
 * where it is described). The panel seals and opens small documents only (requests, inventory, settings of a site);
 * files and databases go from agent to agent and are never opened here.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const CHUNK = 64 * 1024;
const SALT = 16;
const TAG = 16;
const LAST = 0x80000000;

const streamKey = (key: Buffer, salt: Buffer, context: string) => {
  if (key.length !== 32) throw new Error('invalid transfer key');
  return createHmac('sha256', key).update(salt).update(context, 'utf8').digest();
};
const nonce = (n: number) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(BigInt(n), 4); return b; };

export class SealError extends Error { constructor() { super('sealed data refused'); } }

export function seal(key: Buffer, context: string, plain: Buffer): Buffer {
  const salt = randomBytes(SALT);
  const k = streamKey(key, salt, context);
  const out: Buffer[] = [salt];
  for (let i = 0, n = 0; ; i += CHUNK, n++) {
    const part = plain.subarray(i, i + CHUNK);
    const last = i + CHUNK >= plain.length;
    const head = Buffer.alloc(4);
    head.writeUInt32BE(part.length + TAG + (last ? LAST : 0));
    const c = createCipheriv('aes-256-gcm', k, nonce(n), { authTagLength: TAG });
    c.setAAD(head);
    out.push(head, c.update(part), c.final(), c.getAuthTag());
    if (last) return Buffer.concat(out);
  }
}

/** Throws SealError when anything was altered, cut short, or sealed with another key or for another purpose. */
export function open(key: Buffer, context: string, sealed: Buffer): Buffer {
  if (sealed.length < SALT) throw new SealError();
  const k = streamKey(key, sealed.subarray(0, SALT), context);
  const out: Buffer[] = [];
  for (let at = SALT, n = 0; ; n++) {
    if (at + 4 > sealed.length) throw new SealError();
    const head = sealed.subarray(at, at + 4);
    const size = head.readUInt32BE() % LAST, last = head.readUInt32BE() >= LAST;
    at += 4;
    if (size < TAG || size > CHUNK + TAG || at + size > sealed.length) throw new SealError();
    const body = sealed.subarray(at, at + size - TAG);
    const d = createDecipheriv('aes-256-gcm', k, nonce(n), { authTagLength: TAG });
    d.setAAD(head); d.setAuthTag(sealed.subarray(at + size - TAG, at + size));
    try { out.push(d.update(body), d.final()); } catch { throw new SealError(); }
    at += size;
    if (last) { if (at !== sealed.length) throw new SealError(); return Buffer.concat(out); }
  }
}
