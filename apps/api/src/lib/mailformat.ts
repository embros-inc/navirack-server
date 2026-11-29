/**
 * Message formats used by mailbox export and import: safe archive paths, mbox (mboxrd quoting), header
 * decoding and a streaming attachment extractor. Everything works line by line on files on disk, so memory
 * stays bounded by the longest line, never by the size of a message or a mailbox.
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

/** One path segment safe in a ZIP on every system (no traversal, no reserved characters). */
export function safeSegment(s: string, max = 80): string {
  const out = s.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^\.+/, '_').replace(/[. ]+$/, '').trim().slice(0, max);
  return out || '_';
}
/** IMAP folder path → relative archive path ("Archives.2024" with "." delimiter → "Archives/2024"). */
export function folderToPath(path: string, delimiter: string): string {
  const parts = delimiter ? path.split(delimiter) : [path];
  return parts.map((p) => safeSegment(p)).join('/');
}
/** Archive directory → IMAP folder (the hosted server uses "/" as hierarchy delimiter). */
export function pathToFolder(dir: string): string {
  const parts = dir.split('/').filter((p) => p && p !== '.' && p !== '..').map((p) => p.replace(/[\u0000-\u001f\u007f*%]/g, '_').slice(0, 120));
  if (!parts.length) return 'INBOX';
  if (parts.length === 1 && parts[0].toUpperCase() === 'INBOX') return 'INBOX';
  return parts.join('/');
}

// ---------------------------------------------------------------- header decoding
const decoderFor = (charset: string) => { try { return new TextDecoder(charset.toLowerCase(), { fatal: false }); } catch { return new TextDecoder('utf-8'); } };
/** RFC 2047 encoded words (=?charset?B|Q?...?=). Input is a latin1 string of the raw header bytes. */
export function decodeWords(s: string): string {
  const raw = s.replace(/\?=\s+=\?/g, '?==?');
  const out = raw.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, cs: string, enc: string, data: string) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(data, 'base64')
      : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return decoderFor(cs.split('*')[0]).decode(bytes);
  });
  // Raw 8-bit headers: most often UTF-8.
  return /[\u0080-ÿ]/.test(out) && out === raw ? decoderFor('utf-8').decode(Buffer.from(out, 'latin1')) : out;
}

/** Parameters of a structured header (Content-Type, Content-Disposition), RFC 2231 included. */
export function headerParams(v: string): { value: string; params: Record<string, string> } {
  const [value, ...rest] = splitParams(v);
  const params: Record<string, string> = {};
  const parts: Record<string, { idx: number; enc: boolean; val: string }[]> = {};
  for (const p of rest) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    let k = p.slice(0, i).trim().toLowerCase();
    let val = p.slice(i + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    const m = k.match(/^([^*]+)(?:\*(\d+))?(\*)?$/);
    if (!m) continue;
    k = m[1];
    if (m[2] !== undefined || m[3]) (parts[k] ??= []).push({ idx: Number(m[2] ?? 0), enc: !!m[3], val });
    else params[k] = decodeWords(val);
  }
  for (const [k, ps] of Object.entries(parts)) {
    ps.sort((a, b) => a.idx - b.idx);
    let charset = 'utf-8';
    const bytes: number[] = [];
    ps.forEach((p, n) => {
      let val = p.val;
      if (p.enc && n === 0) { const m = val.match(/^([^']*)'[^']*'(.*)$/); if (m) { charset = m[1] || 'utf-8'; val = m[2]; } }
      if (p.enc) val.replace(/%([0-9A-Fa-f]{2})|[^%]/g, (x, h) => { bytes.push(h ? parseInt(h, 16) : x.charCodeAt(0)); return ''; });
      else for (const c of val) bytes.push(c.charCodeAt(0) & 0xff);
    });
    params[k] = decoderFor(charset).decode(Buffer.from(bytes));
  }
  return { value: value.trim().toLowerCase(), params };
}
function splitParams(v: string): string[] {
  const out: string[] = []; let cur = ''; let quoted = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '"' && v[i - 1] !== '\\') quoted = !quoted;
    if (c === ';' && !quoted) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/** Header block of a raw message read from a file (first 64 KiB at most). */
export async function readHeaders(path: string): Promise<Record<string, string>> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return parseHeaderBlock(buf.subarray(0, bytesRead).toString('latin1'));
  } finally { await fh.close(); }
}
export function parseHeaderBlock(s: string): Record<string, string> {
  const end = s.search(/\r?\n\r?\n/);
  const head = (end >= 0 ? s.slice(0, end) : s).replace(/\r?\n[ \t]+/g, ' ');
  const h: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!(k in h)) h[k] = line.slice(i + 1).trim(); }
  }
  return h;
}

// ---------------------------------------------------------------- mbox (mboxrd)
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function mboxFromLine(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `From MAILER-DAEMON ${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}\n`;
}
/** Appends one message (file on disk) to an open mbox file handle: LF line ends, ">From " quoting. */
export async function appendToMbox(fh: import('node:fs/promises').FileHandle, emlPath: string, date: Date): Promise<number> {
  let written = 0;
  const w = async (s: string) => { const b = Buffer.from(s, 'latin1'); await fh.write(b); written += b.length; };
  await w(mboxFromLine(date));
  const rl = createInterface({ input: createReadStream(emlPath, { encoding: 'latin1' }), crlfDelay: Infinity });
  let pending = '';
  for await (const line of rl) {
    pending += (/^>*From /.test(line) ? `>${line}` : line) + '\n';
    if (pending.length > 64 * 1024) { await w(pending); pending = ''; }
  }
  await w(pending + '\n');
  return written;
}

/** Splits an mbox stream into messages (CRLF line ends restored, ">From " unquoted). Each message ≤ maxBytes. */
export async function* splitMbox(input: Readable, maxBytes: number): AsyncGenerator<{ raw: Buffer } | { tooLarge: number }> {
  const rl = createInterface({ input: input.setEncoding('latin1'), crlfDelay: Infinity });
  let chunks: string[] = []; let size = 0; let started = false; let over = false;
  const flush = function* () {
    if (!started) return;
    while (chunks.length && chunks[chunks.length - 1] === '\r\n') { chunks.pop(); size -= 2; } // separator blank line
    if (over) yield { tooLarge: size }; else if (size > 0) yield { raw: Buffer.from(chunks.join(''), 'latin1') };
  };
  for await (const line of rl) {
    if (line.startsWith('From ')) { yield* flush(); chunks = []; size = 0; started = true; over = false; continue; }
    if (!started) continue;
    const l = (/^>+From /.test(line) ? line.slice(1) : line) + '\r\n';
    size += l.length;
    if (size > maxBytes) { over = true; chunks = []; continue; }
    if (!over) chunks.push(l);
  }
  yield* flush();
}

// ---------------------------------------------------------------- attachments
export interface ExtractedAttachment { filename: string; contentType: string; size: number; sha256: string; tmpPath: string }

/**
 * Streams a message file and writes each attachment (decoded) to its own temporary file; calls `onAttachment`
 * once each is complete (the callback moves or deletes the file). Nested multiparts are followed.
 */
export async function extractAttachments(emlPath: string, tmpPrefix: string, onAttachment: (a: ExtractedAttachment) => Promise<void>): Promise<number> {
  const rl = createInterface({ input: createReadStream(emlPath, { encoding: 'latin1' }), crlfDelay: Infinity });
  const boundaries: string[] = [];
  type Mode = 'headers' | 'body' | 'skip';
  const st: { mode: Mode } = { mode: 'headers' };
  let headers: string[] = [];
  let sink: null | { fh: import('node:fs/promises').FileHandle; hash: ReturnType<typeof createHash>; size: number; enc: string; b64: string; filename: string; contentType: string; path: string } = null;
  let n = 0;
  const write = async (b: Buffer) => { if (!sink || !b.length) return; sink.hash.update(b); sink.size += b.length; await sink.fh.write(b); };
  const closeSink = async () => {
    if (!sink) return;
    const s = sink; sink = null;
    if (s.enc === 'base64' && s.b64) { const b = Buffer.from(s.b64, 'base64'); s.hash.update(b); s.size += b.length; await s.fh.write(b); }
    await s.fh.close();
    await onAttachment({ filename: s.filename, contentType: s.contentType, size: s.size, sha256: s.hash.digest('hex'), tmpPath: s.path });
  };
  const startPart = async () => {
    const h = parseHeaderBlock(headers.join('\r\n'));
    headers = [];
    const ct = headerParams(h['content-type'] ?? 'text/plain');
    if (ct.value.startsWith('multipart/') && ct.params.boundary) { boundaries.push(ct.params.boundary); st.mode = 'skip'; return; }
    const cd = headerParams(h['content-disposition'] ?? '');
    const filename = cd.params.filename ?? ct.params.name ?? '';
    const isAttachment = cd.value === 'attachment' || (!!filename && !(cd.value === 'inline' && ct.value.startsWith('text/')));
    if (!isAttachment || boundaries.length === 0) { st.mode = 'skip'; return; }
    const path = `${tmpPrefix}-${++n}`;
    sink = { fh: await open(path, 'w'), hash: createHash('sha256'), size: 0, enc: (h['content-transfer-encoding'] ?? '7bit').trim().toLowerCase(), b64: '', filename: filename || `piece-jointe-${n}`, contentType: ct.value, path };
    st.mode = 'body';
  };
  for await (const line of rl) {
    if (st.mode === 'headers') {
      if (line === '') { await startPart(); continue; }
      if (/^[ \t]/.test(line) && headers.length) headers[headers.length - 1] += line; else headers.push(line);
      continue;
    }
    if (line.startsWith('--') && boundaries.length) {
      const t = line.trimEnd();
      const i = boundaries.findLastIndex((b) => t === `--${b}` || t === `--${b}--`);
      if (i >= 0) {
        await closeSink();
        const end = t.endsWith('--') && t === `--${boundaries[i]}--`;
        boundaries.length = end ? i : i + 1;
        st.mode = end ? 'skip' : 'headers';
        continue;
      }
    }
    if (st.mode !== 'body' || !sink) continue;
    const s = sink as NonNullable<typeof sink>;
    if (s.enc === 'base64') {
      s.b64 += line.replace(/[^A-Za-z0-9+/=]/g, '');
      const cut = s.b64.length - (s.b64.length % 4);
      if (cut >= 4096) { await write(Buffer.from(s.b64.slice(0, cut), 'base64')); s.b64 = s.b64.slice(cut); }
    } else if (s.enc === 'quoted-printable') {
      const soft = line.endsWith('=');
      const body = (soft ? line.slice(0, -1) : line).replace(/=([0-9A-Fa-f]{2})/g, (_x, h) => String.fromCharCode(parseInt(h, 16)));
      await write(Buffer.from(body + (soft ? '' : '\r\n'), 'latin1'));
    } else {
      await write(Buffer.from(line + '\r\n', 'latin1'));
    }
  }
  await closeSink();
  return n;
}
