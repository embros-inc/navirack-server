/**
 * Mail part of a cPanel backup: a full account backup (backup-*_user.tar.gz, cpmove-user.tar.gz), a "home directory"
 * backup, or a tar made by hand of the folders mail/ and etc/. The archive is read as a stream, entry by entry, and
 * never unpacked: a site of 20 GB next to the mail costs reading time, not disk.
 *
 *   [<backup>/homedir/]mail/<domain>/<user>/{cur,new}/<file>          inbox (Maildir++)
 *   [<backup>/homedir/]mail/<domain>/<user>/.<Folder.Sub>/{cur,new}/  other folders, modified UTF-7 names
 *   [<backup>/homedir/]etc/<domain>/{passwd,shadow,quota}             accounts, password hashes, limits in bytes
 *   [<backup>/]va/<domain>                                            forwarders and default address (full backup only)
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import type { Readable } from 'node:stream';
import { createGunzip, gunzip } from 'node:zlib';
import { extract } from 'tar-stream';
import type { FolderInfo } from './mailstore.js';
import { t } from './i18n.js';

export const MAIL_DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}$/;
export const MAIL_LOCAL = /^[a-z0-9_](?:[a-z0-9._+-]{0,62}[a-z0-9_-])?$/;
/** Hashes the mail server checks as they are (crypt formats used by cPanel): the customer keeps the same password. */
const CRYPT_HASH = /^\$[156]\$[./0-9A-Za-z$=]{20,200}$/;
const CONFIG_MAX = 4 * 1048576;

export type MailEntry =
  | { kind: 'message'; domain: string; user: string; folder: FolderInfo; flags: string[] }
  | { kind: 'account-message' }                                              // mailbox of the cPanel account itself
  | { kind: 'config'; file: 'passwd' | 'shadow' | 'quota' | 'forwarders'; domain: string }
  | { kind: 'mdbox'; domain: string; user: string }                          // Dovecot's mdbox storage: not readable here
  | { kind: 'nested-home' };                                                 // home directory packed as homedir.tar

/** IMAP modified UTF-7 (RFC 3501, 5.1.3), used by Dovecot for folder names on disk. */
export function decodeMutf7(s: string): string {
  return s.replace(/&([A-Za-z0-9+,]*)-/g, (_m, b64: string) => {
    if (!b64) return '&';
    const b = Buffer.from(b64.replace(/,/g, '/'), 'base64');
    return new TextDecoder('utf-16be').decode(b.subarray(0, b.length - (b.length % 2)));
  });
}

const SPECIAL: Record<string, string> = { sent: '\\Sent', drafts: '\\Drafts', junk: '\\Junk', spam: '\\Junk', trash: '\\Trash', archive: '\\Archive' };
/** ".Archives.2024" → { path: "Archives/2024" }; the usual cPanel folders carry their special use. */
export function maildirFolder(dir: string | null): FolderInfo {
  if (!dir) return { path: 'INBOX', delimiter: '/' };
  let parts = dir.replace(/^\./, '').split('.').filter(Boolean).map((p) => decodeMutf7(p).replace(/\//g, '_'));
  if (parts.length > 1 && parts[0].toUpperCase() === 'INBOX') parts = parts.slice(1);
  if (!parts.length) return { path: 'INBOX', delimiter: '/' };
  const specialUse = parts.length === 1 ? SPECIAL[parts[0].toLowerCase()] : undefined;
  return { path: parts.join('/'), delimiter: '/', ...(specialUse ? { specialUse } : {}) };
}

const FLAGS: Record<string, string> = { S: '\\Seen', R: '\\Answered', F: '\\Flagged', D: '\\Draft', T: '\\Deleted' };
/** Flags in a Maildir file name: "1700000000.M1P2.host,S=1234:2,RS". */
export function maildirFlags(file: string): string[] {
  const m = /[:;!]2,([A-Za-z]*)$/.exec(file);
  return m ? [...m[1]].map((c) => FLAGS[c]).filter(Boolean) : [];
}

/** What an archive path is, for the mail import; null for everything else (site files, databases, indexes…). */
export function classify(name: string): MailEntry | null {
  const p = name.replace(/^(?:\.\/)+/, '').split('/');
  if (p.includes('..')) return null;
  // Path inside the backup, without the backup's own directory, and inside the home directory.
  let home: string[] | null = null, root: string[] = p;
  if (p[0] === 'homedir') home = p.slice(1);
  else if (p[1] === 'homedir') { home = p.slice(2); root = p.slice(1); }
  else if (p[0] === 'mail' || p[0] === 'etc') home = p;
  if (p.length <= 2 && /^homedir\.tar(\.gz)?$/.test(p[p.length - 1])) return { kind: 'nested-home' };
  if (!home) {
    const va = root[0] === 'va' ? root : root[1] === 'va' ? root.slice(1) : null;
    if (va && va.length === 2 && MAIL_DOMAIN.test(va[1])) return { kind: 'config', file: 'forwarders', domain: va[1] };
    return null;
  }
  if (home[0] === 'etc' && home.length === 3 && MAIL_DOMAIN.test(home[1]) && ['passwd', 'shadow', 'quota'].includes(home[2])) {
    return { kind: 'config', file: home[2] as 'passwd', domain: home[1] };
  }
  if (home[0] !== 'mail') return null;
  const file = home[home.length - 1], sub = home[home.length - 2];
  if (home.length >= 5 && MAIL_DOMAIN.test(home[1]) && !home[2].startsWith('.')) {
    const user = home[2].toLowerCase();
    if (!MAIL_LOCAL.test(user)) return null;
    if (home[3] === 'storage' && /^m\.\d+$/.test(file)) return { kind: 'mdbox', domain: home[1], user };
    if ((sub !== 'cur' && sub !== 'new') || !file) return null;
    const dirs = home.slice(3, -2);
    if (dirs.length > 1 || (dirs.length === 1 && !dirs[0].startsWith('.'))) return null;
    return { kind: 'message', domain: home[1], user, folder: maildirFolder(dirs[0] ?? null), flags: maildirFlags(file) };
  }
  if ((sub === 'cur' || sub === 'new') && file && (home.length === 3 || (home.length === 4 && home[1].startsWith('.')))) return { kind: 'account-message' };
  return null;
}

export interface WalkedEntry { entry: MailEntry; name: string; size: number; date?: Date; read(max: number): Promise<Buffer> }

/**
 * Reads the archive from start to end and hands over each mail entry; what the callback does not read is skipped.
 * `onEach` runs for every entry, site files included (progress, cancellation).
 * A cut archive (interrupted upload or download) fails with a clear message instead of ending early.
 */
export async function walkCpanelArchive(path: string, onEntry: (e: WalkedEntry) => Promise<void>, onBytes?: (n: number) => void, onEach?: () => Promise<void>): Promise<void> {
  const fh = await open(path, 'r');
  const head = Buffer.alloc(262);
  try { await fh.read(head, 0, 262, 0); } finally { await fh.close(); }
  const gz = head[0] === 0x1f && head[1] === 0x8b;
  if (!gz && head.subarray(257, 262).toString('latin1') !== 'ustar') throw new Error(t('Unknown archive format: a cPanel backup is a .tar.gz file'));
  const src = createReadStream(path, { highWaterMark: 256 * 1024 });
  if (onBytes) src.on('data', (c) => onBytes(c.length));
  const tar = extract();
  let failure: Error | null = null;
  const failed = (e: Error | null | undefined) => { if (e) failure ??= e; };
  if (gz) pipeline(src, createGunzip(), tar, failed); else pipeline(src, tar, failed);
  try {
    for await (const e of tar) {
      const h = e.header;
      await onEach?.();
      const entry = h.type === 'file' || h.type === 'contiguous-file' ? classify(h.name) : null;
      if (entry) {
        const size = h.size ?? 0;
        await onEntry({
          entry, name: h.name, size, date: h.mtime && h.mtime.getTime() > 0 ? new Date(Math.floor(h.mtime.getTime() / 1000) * 1000) : undefined,
          read: (max) => readBounded(e as unknown as Readable, size, max),
        });
      }
      e.resume();
    }
  } catch (err) {
    const cause = failure as Error | null;
    if (cause && (err === cause || /premature|aborted|closed/i.test((err as Error).message))) throw archiveError(cause);
    throw archiveError(err as Error);
  } finally { src.destroy(); }
  if (failure) throw archiveError(failure);
}
function archiveError(e: Error): Error {
  return /unexpected end|incorrect (data|header) check|invalid (block|distance|stored|code|literal)|invalid tar|premature close/i.test(e.message)
    ? new Error(t('The archive is cut or damaged: transfer it again')) : e;
}
async function readBounded(s: Readable, size: number, max: number): Promise<Buffer> {
  if (size > max) throw new Error(t('message too large, skipped'));
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** A message file as sent over IMAP: unpacked when Dovecot compressed it, CRLF line ends (Maildir files use LF). */
export async function messageSource(raw: Buffer, max: number): Promise<Buffer> {
  let b = raw;
  if (b[0] === 0x1f && b[1] === 0x8b) {
    b = await new Promise<Buffer>((res, rej) => gunzip(raw, { maxOutputLength: max }, (e, out) => (e ? rej((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? new Error(t('message too large, skipped')) : e) : res(out))));
  }
  let bare = 0;
  for (let i = b.indexOf(10); i !== -1; i = b.indexOf(10, i + 1)) if (i === 0 || b[i - 1] !== 13) bare++;
  if (!bare) return b;
  const out = Buffer.allocUnsafe(b.length + bare);
  let from = 0, to = 0;
  for (let i = b.indexOf(10); i !== -1; i = b.indexOf(10, i + 1)) {
    if (i !== 0 && b[i - 1] === 13) continue;
    to += b.copy(out, to, from, i);
    out[to++] = 13;
    from = i;
  }
  b.copy(out, to, from);
  return out;
}

// ---------------------------------------------------------------- analysis
export interface FoundMailbox { user: string; messages: number; bytes: number; folders: number; quota_mb: number | null; password: boolean; account: boolean; mdbox: boolean }
export interface FoundForwarder { local: string; targets: string[]; possible: boolean; reason?: string }
export interface FoundDomain { domain: string; mailboxes: FoundMailbox[]; forwarders: FoundForwarder[]; catch_all: string | null }
export interface Analysis { domains: FoundDomain[]; account_messages: number; forwarders_included: boolean }
export type Hashes = Record<string, string>;

const lines = (b: string) => b.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** Forwarders of a domain (Exim alias file): "info@site.ci: a@site.ci,b@site.ci", "*: contact@site.ci". */
export function parseForwarders(domain: string, text: string, users: Set<string>): { forwarders: FoundForwarder[]; catch_all: string | null } {
  const forwarders: FoundForwarder[] = [];
  let catchAll: string | null = null;
  for (const l of lines(text)) {
    const m = /^("[^"]*"|[^:\s]+)\s*:\s*(.*)$/.exec(l);
    if (!m) continue;
    const key = m[1].replace(/"/g, '').toLowerCase();
    const targets = m[2].match(/"[^"]*"|[^,]+/g)?.map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean) ?? [];
    if (key === '*') {
      const [to, d] = (targets[0] ?? '').toLowerCase().split('@');
      if (targets.length === 1 && d === domain && users.has(to)) catchAll = to;
      continue;
    }
    const local = key.split('@')[0];
    // ":fail:" and ":blackhole:" lines are not forwarders; a mailbox that only delivers to itself is not one either.
    const real = targets.filter((x) => !x.startsWith(':') && x.toLowerCase() !== `${local}@${domain}`);
    if (!real.length || !MAIL_LOCAL.test(local)) continue;
    const reason = real.some((x) => x.startsWith('|') || x.startsWith('/')) ? t('autoresponder or script: set it up again on the mailbox')
      : users.has(local) ? t('copy of a mailbox that exists: add a forwarding filter on it')
      : real.some((x) => { const [u, d] = x.toLowerCase().split('@'); return d !== domain || !users.has(u); }) ? t('sent to an address outside the domain') : undefined;
    forwarders.push({ local, targets: real.map((x) => (x.startsWith('|') ? 'script' : x.toLowerCase())), possible: !reason, ...(reason ? { reason } : {}) });
  }
  return { forwarders, catch_all: catchAll };
}

/** Lists the domains, mailboxes, sizes, forwarders and password hashes (returned apart: they are secrets). */
export async function analyseCpanelArchive(path: string, onProgress?: (messages: number, bytesRead: number) => Promise<void>): Promise<{ analysis: Analysis; hashes: Hashes }> {
  const boxes = new Map<string, { messages: number; bytes: number; folders: Set<string>; mdbox: boolean }>();
  const config = new Map<string, Partial<Record<'passwd' | 'shadow' | 'quota' | 'forwarders', string>>>();
  let accountMessages = 0, messages = 0, bytesRead = 0, nested = false;
  const box = (k: string) => { let b = boxes.get(k); if (!b) boxes.set(k, (b = { messages: 0, bytes: 0, folders: new Set(), mdbox: false })); return b; };
  await walkCpanelArchive(path, async ({ entry, size, read }) => {
    if (entry.kind === 'message') { const b = box(`${entry.user}@${entry.domain}`); b.messages++; b.bytes += size; b.folders.add(entry.folder.path); messages++; }
    else if (entry.kind === 'mdbox') { const b = box(`${entry.user}@${entry.domain}`); b.mdbox = true; b.bytes += size; }
    else if (entry.kind === 'account-message') accountMessages++;
    else if (entry.kind === 'nested-home') nested = true;
    else { const c = config.get(entry.domain) ?? {}; c[entry.file] = (await read(CONFIG_MAX)).toString('utf8'); config.set(entry.domain, c); }
  }, (n) => { bytesRead += n; }, onProgress && (() => onProgress(messages, bytesRead)));
  if (!boxes.size && nested) throw new Error(t('The home directory of this backup is packed in a second archive (homedir.tar): send that file instead'));

  const hashes: Hashes = {};
  const domains: FoundDomain[] = [];
  const names = new Set([...config.keys(), ...[...boxes.keys()].map((k) => k.slice(k.indexOf('@') + 1))]);
  for (const domain of [...names].sort()) {
    const c = config.get(domain) ?? {};
    const field = (s: string | undefined, i: number) => new Map(lines(s ?? '').map((l) => l.split(':')).filter((x) => MAIL_LOCAL.test(x[0].toLowerCase())).map((x) => [x[0].toLowerCase(), x[i] ?? '']));
    const accounts = field(c.passwd, 0), shadow = field(c.shadow, 1), quota = field(c.quota, 1);
    const listed = new Set([...accounts.keys(), ...shadow.keys()]);
    const users = new Set([...listed, ...[...boxes.keys()].filter((k) => k.endsWith(`@${domain}`)).map((k) => k.slice(0, k.indexOf('@')))]);
    const mailboxes = [...users].sort().map((user): FoundMailbox => {
      const b = boxes.get(`${user}@${domain}`);
      // A leading "!" is how a suspended sign-in is stored: the hash behind it is not taken (it would reopen the access).
      const hash = shadow.get(user) ?? '';
      const ok = CRYPT_HASH.test(hash);
      if (ok) hashes[`${user}@${domain}`] = hash;
      const q = Number(quota.get(user) ?? 0);
      return { user, messages: b?.messages ?? 0, bytes: b?.bytes ?? 0, folders: b?.folders.size ?? 0, quota_mb: q > 0 ? Math.ceil(q / 1048576) : null, password: ok, account: listed.size === 0 || listed.has(user), mdbox: !!b?.mdbox && !b.messages };
    });
    const f = parseForwarders(domain, c.forwarders ?? '', users);
    if (mailboxes.length || f.forwarders.length) domains.push({ domain, mailboxes, ...f });
  }
  if (!domains.length) throw new Error(t('No mailbox found in this archive: it must hold the folders mail and etc of the cPanel account'));
  return { analysis: { domains, account_messages: accountMessages, forwarders_included: [...config.values()].some((c) => c.forwarders !== undefined) }, hashes };
}
