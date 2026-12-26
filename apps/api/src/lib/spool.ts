/**
 * Files on their way to a site or a database (uploads, SQL imports): written to the disk as they arrive, with their size
 * and checksum worked out on the way, then read back as a stream. The panel never holds one in memory.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './core.js';
import { t } from './i18n.js';

export interface SpooledFile {
  size: number;
  sha256: string;
  /** First bytes (4 KB at most), to recognise the kind of file. */
  head: Buffer;
  open(): Readable;
  /** The whole content: only for small files. */
  read(): Promise<Buffer>;
  remove(): Promise<void>;
}

const HEAD = 4096;
/** Space an upload always leaves on the panel's disk. */
const DISK_MARGIN = 256 * 1024 * 1024;
const spoolDir = () => process.env.UPLOAD_DIR ?? join(tmpdir(), 'navirack-uploads');

let swept = false;
/** Files left by a panel that stopped in the middle of an upload. */
async function sweep(dir: string) {
  if (swept) return;
  swept = true;
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    const s = await stat(join(dir, f)).catch(() => null);
    if (s && Date.now() - s.mtimeMs > 24 * 3600_000) await rm(join(dir, f), { force: true });
  }
}

const tooLarge = (maxBytes: number) => new HttpError(413, t('File over {value} MB: use SFTP, or raise the limit in the Resources settings', { value: Math.floor(maxBytes / 1048576) }));

export async function spool(source: Readable, maxBytes: number, announced = 0): Promise<SpooledFile> {
  if (announced > maxBytes) throw tooLarge(maxBytes);
  const dir = spoolDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await sweep(dir);
  const disk = await statfs(dir).catch(() => null);
  const room = disk ? disk.bavail * disk.bsize - DISK_MARGIN : Infinity;
  const full = () => new HttpError(507, t('Not enough free disk space on the panel for this file'));
  if (announced > room) throw full();
  const path = join(dir, randomBytes(16).toString('hex'));
  const hash = createHash('sha256');
  const first: Buffer[] = [];
  let size = 0, kept = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      if (size > maxBytes) return done(tooLarge(maxBytes));
      if (size > room) return done(full());
      hash.update(chunk);
      if (kept < HEAD) { const part = Buffer.from(chunk.subarray(0, HEAD - kept)); first.push(part); kept += part.length; }
      done(null, chunk);
    },
  });
  try { await pipeline(source, meter, createWriteStream(path, { mode: 0o600, flags: 'wx' })); } catch (e) { await rm(path, { force: true }); throw e; }
  return {
    size, sha256: hash.digest('hex'), head: Buffer.concat(first),
    open: () => createReadStream(path),
    async read() { const out: Buffer[] = []; for await (const c of createReadStream(path)) out.push(c as Buffer); return Buffer.concat(out); },
    remove: () => rm(path, { force: true }),
  };
}

/** The body of an application/octet-stream request, or the content of an older JSON call ({dataBase64}). */
export async function spoolRequest(raw: IncomingMessage, body: Readable | Buffer, maxBytes: number): Promise<SpooledFile> {
  if (Buffer.isBuffer(body)) return spool(Readable.from(body.length ? [body] : []), maxBytes, body.length);
  // A sender that stops for 5 minutes is cut.
  raw.socket?.setTimeout?.(300_000, () => raw.destroy(new Error('idle upload')));
  try { return await spool(body, maxBytes, Number(raw.headers['content-length'] ?? 0) || 0); } finally { raw.socket?.setTimeout?.(0); }
}
