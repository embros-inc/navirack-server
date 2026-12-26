/**
 * Agents of secondary servers run in "join" mode: they long-poll the panel for calls and post the
 * results back (outbound HTTPS only on their side). This hub keeps, per server, the calls waiting to
 * be picked up and those in flight. In memory: a panel restart fails the calls in flight, which the
 * operations that made them report as failed.
 */
import { AgentUnreachable } from '../agent.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { t } from '../lib/i18n.js';
import type { SpooledFile } from '../lib/spool.js';

interface Ticket { serverId: number; resolve: (r: Readable) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
interface Pending { id: string; method: string; args: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

const SERVICE_MOVE_CALLS = new Set(['engineSvcVolumes', 'engineSvcRoutes']);
const MOVE_CALLS = new Set(['moveVolume', 'movePull', 'moveDatabase', 'moveSettle', 'moveDump', 'moveCerts']);

export class AgentHub {
  private queued = new Map<number, Pending[]>();
  private inflight = new Map<string, Pending & { serverId: number }>();
  private waiters = new Map<number, () => void>();
  private lastPoll = new Map<number, number>();
  private features = new Map<number, Set<string>>();
  private tickets = new Map<string, Ticket>();
  private uploads = new Map<string, { serverId: number; file: SpooledFile }>();

  constructor(private offlineAfterMs = 90_000) {}
  /** Set by the agent router; called when servers are added or removed. */
  onServersChanged: () => void = () => {};

  /** The server's agent polled recently. */
  online(serverId: number) { return Date.now() - (this.lastPoll.get(serverId) ?? 0) < this.offlineAfterMs; }

  call(serverId: number, serverName: string, method: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.online(serverId)) return Promise.reject(new AgentUnreachable(t('server “{serverName}” unreachable: its agent has not connected for more than {value} s', { serverName, value: Math.round(this.offlineAfterMs / 1000) })));
    // Files given by people run with the site's own account: an agent that cannot do it yet does not get them.
    if ((method === 'importDatabase' || method === 'importSite') && !this.features.get(serverId)?.has('site-account')) return Promise.reject(new Error(t('update the agent of server “{serverName}” before importing', { serverName })));
    // An older agent does not know what a partial restore is: it would put back the whole site.
    if (method === 'restore' && ((args.scope && args.scope !== 'all') || (args.tables as string[] | undefined)?.length) && !this.features.get(serverId)?.has('partial-restore')) {
      return Promise.reject(new Error(t('update the agent of server “{serverName}” before a partial restore', { serverName })));
    }
    if ((method === 'importCheck' || method === 'uploadStart') && !this.features.get(serverId)?.has('site-import')) return Promise.reject(new Error(t('update the agent of server “{serverName}” before importing', { serverName })));
    // Said before anything is sent or created there.
    if ((method === 'checkDatabase' || method === 'loadDatabase' || (method === 'uploadStart' && args.purpose === 'sql')) && !this.features.get(serverId)?.has('database-load')) return Promise.reject(new Error(t('update the agent of server “{serverName}” before importing', { serverName })));
    if (MOVE_CALLS.has(method) && !this.features.get(serverId)?.has('site-move')) return Promise.reject(new Error(t('update the agent of server “{serverName}” before a transfer', { serverName })));
    if ((SERVICE_MOVE_CALLS.has(method) || (method === 'movePull' && args.svcSlug)) && !this.features.get(serverId)?.has('service-move')) return Promise.reject(new Error(t('update the agent of server “{serverName}” before a transfer', { serverName })));
    return new Promise((resolve, reject) => {
      const p: Pending = { id: randomUUID(), method, args, resolve, reject, timer: setTimeout(() => {
        this.drop(serverId, p.id);
        reject(new Error(t('server “{serverName}”: timed out ({method})', { serverName, method })));
      }, timeoutMs) };
      p.timer.unref?.();
      const q = this.queued.get(serverId) ?? [];
      q.push(p); this.queued.set(serverId, q);
      this.waiters.get(serverId)?.();
    });
  }

  private drop(serverId: number, id: string) {
    this.inflight.delete(id);
    this.queued.set(serverId, (this.queued.get(serverId) ?? []).filter((x) => x.id !== id));
  }

  /** Long poll: returns up to `max` calls, waiting up to waitMs for one to arrive. */
  async poll(serverId: number, waitMs = 25_000, max = 4): Promise<{ id: string; method: string; args: Record<string, unknown> }[]> {
    this.lastPoll.set(serverId, Date.now());
    if (!(this.queued.get(serverId)?.length)) {
      this.waiters.get(serverId)?.(); // a newer poll replaces an older one
      await new Promise<void>((r) => {
        const t = setTimeout(done, waitMs); t.unref?.();
        function done() { clearTimeout(t); r(); }
        this.waiters.set(serverId, done);
      });
      this.waiters.delete(serverId);
      this.lastPoll.set(serverId, Date.now());
    }
    const q = this.queued.get(serverId) ?? [];
    const out = q.splice(0, max);
    for (const p of out) this.inflight.set(p.id, { ...p, serverId });
    return out.map((p) => ({ id: p.id, method: p.method, args: p.args }));
  }

  /** What the server's agent said it can do, at its last poll (absent: an agent from before features). */
  setFeatures(serverId: number, features: string[] | undefined) { this.features.set(serverId, new Set(features ?? [])); }

  private boots = new Map<number, string>();
  /** Which run of the agent is polling. A new one knows nothing of the calls the former was at: they fail now, not at the
   *  end of their time (hours, for an import). */
  setBoot(serverId: number, serverName: string, boot: string | undefined) {
    if (!boot) return;
    const former = this.boots.get(serverId);
    this.boots.set(serverId, boot);
    if (!former || former === boot) return;
    for (const [id, p] of this.inflight) {
      if (p.serverId !== serverId) continue;
      this.inflight.delete(id); clearTimeout(p.timer);
      p.reject(new AgentUnreachable(t('server “{serverName}”: its agent restarted during the operation', { serverName })));
    }
  }

  /**
   * Opens the bytes of a streamable call (file download, database export): the agent posts them to
   * /api/agent/stream/<ticket> and the panel passes them on as they arrive. Null when the agent
   * cannot stream (older version): the caller falls back to a plain call.
   */
  openStream(serverId: number, serverName: string, method: string, args: Record<string, unknown>, waitMs = 120_000): Promise<Readable | null> {
    if (!this.features.get(serverId)?.has('stream')) return Promise.resolve(null);
    const ticket = randomBytes(32).toString('base64url');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.tickets.delete(ticket); reject(new Error(t('server “{serverName}”: timed out ({method})', { serverName, method }))); }, waitMs);
      timer.unref?.();
      this.tickets.set(ticket, { serverId, resolve, reject, timer });
      // The call itself only says whether the bytes were sent; its failure ends a ticket still waiting.
      this.call(serverId, serverName, 'stream', { ticket, method, args }, 6 * 3600_000).catch((e) => {
        const tk = this.tickets.get(ticket);
        if (!tk) return;
        this.tickets.delete(ticket); clearTimeout(tk.timer); reject(e);
      });
    });
  }

  /**
   * Runs a call whose data is a file of the panel: the agent fetches the bytes from /api/agent/upload/<ticket>. Their size
   * and checksum are in the call, which is signed. False when the agent does not know uploads (older version).
   */
  async upload(serverId: number, serverName: string, method: string, args: Record<string, unknown>, file: SpooledFile, timeoutMs: number): Promise<boolean> {
    if (!this.features.get(serverId)?.has('upload')) return false;
    const ticket = randomBytes(32).toString('base64url');
    this.uploads.set(ticket, { serverId, file });
    try {
      await this.call(serverId, serverName, 'upload', { ticket, method, args: { ...args, size: file.size, sha256: file.sha256 } }, timeoutMs);
      return true;
    } finally { this.uploads.delete(ticket); }
  }

  /** The file behind a ticket of this server, given once. */
  takeUpload(serverId: number, ticket: string): SpooledFile | null {
    const u = this.uploads.get(ticket);
    if (!u || u.serverId !== serverId) return null;
    this.uploads.delete(ticket);
    return u.file;
  }

  /** Bytes (or an error) posted by a server for one of its tickets. Settles once the reader is done with
   *  them, so the agent's upload stays open while they are passed on. False: unknown ticket. */
  deliver(serverId: number, ticket: string, body: Readable | null, error?: string): Promise<void> | false {
    const tk = this.tickets.get(ticket);
    if (!tk || tk.serverId !== serverId) return false;
    this.tickets.delete(ticket); clearTimeout(tk.timer);
    if (!body) { tk.reject(new Error(`agent : ${error || t('stream refused')}`)); return Promise.resolve(); }
    return new Promise<void>((done) => {
      body.once('end', () => done()); body.once('close', () => done()); body.once('error', () => done());
      tk.resolve(body);
    });
  }

  /** A result posted by a server; ignored if it is not that server's call (or it already timed out). */
  result(serverId: number, r: { id: string; ok: boolean; result?: unknown; error?: string }): boolean {
    const p = this.inflight.get(r.id);
    if (!p || p.serverId !== serverId) return false;
    this.inflight.delete(r.id);
    clearTimeout(p.timer);
    if (r.ok) p.resolve(r.result ?? null); else p.reject(new Error(`agent : ${r.error ?? 'erreur inconnue'}`));
    return true;
  }
}
