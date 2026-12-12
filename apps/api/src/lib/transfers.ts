/**
 * Large transfers (file downloads, database exports) are streamed, so they cost little memory, but each
 * one still holds a connection to an agent and bandwidth. A client gets a few at a time (Resources
 * setting transfersPerClient); one more is answered 429 until one ends.
 */
import { finished, type Readable } from 'node:stream';
import type { Queryable } from '../db/index.js';
import { HttpError } from './core.js';
import { t } from './i18n.js';
import { getResources } from './resources.js';

const active = new Map<number, number>();

/** Takes a transfer slot of the client; the returned function gives it back (once, whatever happens). */
export async function takeTransferSlot(db: Queryable, clientId: number): Promise<(stream?: Readable) => void> {
  const limit = (await getResources(db)).transfersPerClient;
  const n = active.get(clientId) ?? 0;
  if (n >= limit) throw new HttpError(429, t('{value} downloads already running for this client: try again when one ends', { value: n }));
  active.set(clientId, n + 1);
  let given = false;
  const giveBack = () => {
    if (given) return;
    given = true;
    const left = (active.get(clientId) ?? 1) - 1;
    if (left > 0) active.set(clientId, left); else active.delete(clientId);
  };
  /** With a stream: gives the slot back when it ends or breaks. Without: at once. */
  return (stream?: Readable) => { if (stream) finished(stream, giveBack); else giveBack(); };
}

export function activeTransfers(clientId: number) { return active.get(clientId) ?? 0; }
