/**
 * Agents of secondary servers run in "join" mode: they long-poll the panel for calls and post the
 * results back (outbound HTTPS only on their side). This hub keeps, per server, the calls waiting to
 * be picked up and those in flight. In memory: a panel restart fails the calls in flight, which the
 * operations that made them report as failed.
 */
import { randomUUID } from 'node:crypto';
import { t } from '../lib/i18n.js';

interface Pending { id: string; method: string; args: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export class AgentHub {
  private queued = new Map<number, Pending[]>();
  private inflight = new Map<string, Pending & { serverId: number }>();
  private waiters = new Map<number, () => void>();
  private lastPoll = new Map<number, number>();

  constructor(private offlineAfterMs = 90_000) {}
  /** Set by the agent router; called when servers are added or removed. */
  onServersChanged: () => void = () => {};

  /** The server's agent polled recently. */
  online(serverId: number) { return Date.now() - (this.lastPoll.get(serverId) ?? 0) < this.offlineAfterMs; }

  call(serverId: number, serverName: string, method: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.online(serverId)) return Promise.reject(new Error(t('server “{serverName}” unreachable: its agent has not connected for more than {value} s', { serverName, value: Math.round(this.offlineAfterMs / 1000) })));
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
