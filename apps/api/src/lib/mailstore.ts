/**
 * Access to the messages of one mailbox, the same way for the hosted server (Stalwart, over IMAP with the
 * master login), a remote server being imported from (IMAP with the user's credentials) and the in-memory
 * store used in development and tests. Messages always travel one at a time (stream or single buffer).
 */
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';

export interface FolderInfo { path: string; delimiter: string; specialUse?: string }
export interface MessageMeta { uid: number; size: number; flags: string[]; internalDate: Date; messageId: string | null }

export interface MailboxSession {
  listFolders(): Promise<FolderInfo[]>;
  ensureFolder(path: string): Promise<void>;
  /** Metadata of every message of a folder (only those past a UID when it is given), in batches (no command is pending while the caller works). */
  listMessages(folder: string, after?: number): AsyncIterable<MessageMeta>;
  /** Where a folder is at, without reading its messages: how many, the next UID, and the value that makes them meaningful. */
  folderStatus(folder: string): Promise<{ messages: number; uidNext: number; uidValidity: string }>;
  /** The UIDs of a folder mean something only for this value: a new one makes every UID known before void. */
  uidValidity(folder: string): Promise<string>;
  /** Raw RFC 5322 source of one message, streamed. Must be fully consumed before the next call. */
  fetchRaw(folder: string, uid: number): Promise<Readable>;
  append(folder: string, raw: Buffer, flags: string[], date?: Date): Promise<void>;
  close(): Promise<void>;
}

/** Connection settings of an IMAP server. The password is held only by the job that uses it. */
export interface ImapSpec { host: string; port: number; tls: boolean; login: string; password: string; servername?: string; trustAnyCertificate?: boolean }

/** Key used to recognise a message already imported: Message-ID + size (date + size when there is no Message-ID). */
export const messageKey = (m: { messageId: string | null; size: number; internalDate?: Date }) =>
  m.messageId ? `${m.messageId.trim().toLowerCase()}|${m.size}` : `nomid|${m.internalDate ? m.internalDate.getTime() : 0}|${m.size}`;

/** Message-ID taken from the header block of a raw message (only the headers are scanned). */
export function headerValue(raw: Buffer, name: string): string | null {
  const end = raw.indexOf('\r\n\r\n') >= 0 ? raw.indexOf('\r\n\r\n') : raw.indexOf('\n\n');
  const head = raw.subarray(0, end >= 0 ? end : Math.min(raw.length, 64 * 1024)).toString('latin1').replace(/\r?\n[ \t]+/g, ' ');
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im');
  const m = head.match(re);
  return m ? m[1].trim() : null;
}
export const messageIdOf = (raw: Buffer) => headerValue(raw, 'Message-ID');

// ---------------------------------------------------------------- in-memory store (development, tests)
export interface StoredMessage { uid: number; raw: Buffer; flags: string[]; date: Date }
export class MemoryStore {
  folders = new Map<string, { specialUse?: string; next: number; validity: number; messages: StoredMessage[] }>();
  constructor(defaults = true) {
    if (defaults) for (const [p, s] of [['INBOX', undefined], ['Sent', '\\Sent'], ['Drafts', '\\Drafts'], ['Junk', '\\Junk'], ['Trash', '\\Trash']] as const) this.folders.set(p, { specialUse: s, next: 1, validity: 1, messages: [] });
  }
  folder(path: string) {
    let f = this.folders.get(path);
    if (!f) this.folders.set(path, (f = { next: 1, validity: 1, messages: [] }));
    return f;
  }
  add(path: string, raw: Buffer | string, flags: string[] = [], date = new Date()) {
    const f = this.folder(path);
    f.messages.push({ uid: f.next++, raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), flags: [...flags], date });
  }
}

export class MemoryMailboxSession implements MailboxSession {
  closed = false;
  constructor(private store: MemoryStore, private opts: { failOn?: (folder: string, uid: number) => boolean } = {}) {}
  async listFolders() { return [...this.store.folders].map(([path, f]) => ({ path, delimiter: '/', specialUse: f.specialUse })); }
  async ensureFolder(path: string) { this.store.folder(path); }
  async folderStatus(folder: string) { const f = this.store.folder(folder); return { messages: f.messages.length, uidNext: f.next, uidValidity: String(f.validity) }; }
  async *listMessages(folder: string, after = 0): AsyncIterable<MessageMeta> {
    const f = this.store.folders.get(folder);
    if (!f) return;
    for (const m of f.messages.filter((x) => x.uid > after)) yield { uid: m.uid, size: m.raw.length, flags: [...m.flags], internalDate: m.date, messageId: messageIdOf(m.raw) };
  }
  async uidValidity(folder: string) { return String(this.store.folder(folder).validity); }
  async fetchRaw(folder: string, uid: number) {
    if (this.opts.failOn?.(folder, uid)) throw new Error(`message ${uid} illisible`);
    const m = this.store.folders.get(folder)?.messages.find((x) => x.uid === uid);
    if (!m) throw new Error(`message ${uid} introuvable`);
    return Readable.from([m.raw]);
  }
  async append(folder: string, raw: Buffer, flags: string[], date?: Date) { this.store.add(folder, Buffer.from(raw), flags.filter((f) => f !== '\\Recent'), date ?? new Date()); }
  async close() { this.closed = true; }
}

// ---------------------------------------------------------------- IMAP (imapflow)
export class ImapMailboxSession implements MailboxSession {
  private constructor(private client: import('imapflow').ImapFlow) {}

  static async connect(spec: ImapSpec): Promise<ImapMailboxSession> {
    const { ImapFlow } = await import('imapflow');
    const client = new ImapFlow({
      host: spec.host, port: spec.port, secure: spec.tls, servername: spec.servername,
      auth: { user: spec.login, pass: spec.password },
      // Never log: protocol traces would carry the credentials and message content.
      logger: false, emitLogs: false, disableAutoIdle: true,
      // STARTTLS is required on a non-TLS port: plaintext login is refused.
      ...(spec.tls ? {} : { doSTARTTLS: true }),
      ...(spec.trustAnyCertificate ? { tls: { rejectUnauthorized: false } } : {}),
    } as import('imapflow').ImapFlowOptions);
    client.on('error', () => { /* reported by the pending command */ });
    await client.connect();
    return new ImapMailboxSession(client);
  }

  private async open(folder: string) {
    if (this.client.mailbox && (this.client.mailbox as { path?: string }).path === folder) return;
    await this.client.mailboxOpen(folder);
  }
  async listFolders() {
    const list = await this.client.list();
    return list.filter((f) => ![...f.flags].some((x) => /^\\(noselect|nonexistent)$/i.test(x))).map((f) => ({ path: f.path, delimiter: f.delimiter || '/', specialUse: f.specialUse }));
  }
  async ensureFolder(path: string) {
    try { await this.client.mailboxCreate(path); } catch { /* already exists */ }
  }
  async folderStatus(folder: string) {
    const s = await this.client.status(folder, { messages: true, uidNext: true, uidValidity: true });
    if (!s) throw new Error(`dossier ${folder} illisible`);
    return { messages: s.messages ?? 0, uidNext: Number(s.uidNext ?? 0), uidValidity: String(s.uidValidity ?? '') };
  }
  async *listMessages(folder: string, after = 0): AsyncIterable<MessageMeta> {
    await this.open(folder);
    // "n:*" always holds the last message, even below n.
    const uids = (((await this.client.search(after ? { uid: `${after + 1}:*` } : { all: true }, { uid: true })) || []) as number[]).filter((u) => u > after).sort((a, b) => a - b);
    for (let i = 0; i < uids.length; i += 200) {
      const batch: MessageMeta[] = [];
      for await (const m of this.client.fetch(uids.slice(i, i + 200).join(','), { uid: true, size: true, flags: true, internalDate: true, envelope: true }, { uid: true })) {
        batch.push({ uid: m.uid, size: m.size ?? 0, flags: [...(m.flags ?? [])], internalDate: m.internalDate ? new Date(m.internalDate) : new Date(0), messageId: m.envelope?.messageId ?? null });
      }
      for (const b of batch) yield b;
      await this.open(folder); // the consumer may have switched folder in between
    }
  }
  async uidValidity(folder: string) {
    await this.open(folder);
    return String((this.client.mailbox as { uidValidity?: bigint }).uidValidity ?? '');
  }
  async fetchRaw(folder: string, uid: number) {
    await this.open(folder);
    const d = await this.client.download(String(uid), undefined, { uid: true });
    if (!d || !('content' in d) || !d.content) throw new Error(`message ${uid} introuvable`);
    return d.content as Readable;
  }
  async append(folder: string, raw: Buffer, flags: string[], date?: Date) {
    await this.client.append(folder, raw, flags.filter((f) => f !== '\\Recent'), date);
  }
  async close() { try { await this.client.logout(); } catch { this.client.close(); } }
}

export const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');
