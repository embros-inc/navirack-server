/**
 * Browser ⇄ panel ⇄ agent, for the terminals the agent opens itself: the root terminal of a server and the terminal
 * of a site. The agent answers short calls (local socket, or join mode's signed calls), so no port is opened anywhere.
 *
 * Two loops per session: one reads (termIO waiting up to 15 s for output, the only one that takes
 * output, so it arrives in order), one writes (input and size changes, in order, one call at a time).
 */
import type { WebSocket } from 'ws';
import type { Agent } from '../agent.js';
import { IDLE_LIMIT_MS, MAX_DURATION_MS } from './terminal.js';
import { t } from '../lib/i18n.js';

/** How often the rights behind an open terminal are checked again (shortened by the tests). */
export const CHECK = { ms: 30_000 };

/** Asks whether a terminal may stay open; one that can no longer be checked (3 failures in a row) is closed too. */
export function stillAllowedCheck(ask: () => Promise<string | null>, refuse: (reason: string) => void) {
  let failures = 0;
  return async () => {
    try {
      const reason = await ask();
      failures = 0;
      if (reason) refuse(reason);
    } catch { if (++failures >= 3) refuse(t('connection error')); }
  };
}

/**
 * Records the end of a terminal. The database may be what is down: the terminal is closed all the same, the panel goes on,
 * and it is tried again later, since a session left open would keep counting in the limits.
 */
export async function recordEnd(session: string, record: () => Promise<unknown>, retries = [5_000, 30_000, 120_000]) {
  try { await record(); } catch (e) {
    const [wait, ...left] = retries;
    if (wait === undefined) return console.error(`terminal ${session}: its end was not recorded: ${(e as Error).message}`);
    setTimeout(() => void recordEnd(session, record, left), wait).unref();
  }
}

export interface AgentTerminal {
  agent: Agent;
  session: string;
  open: { method: 'termOpen' | 'termOpenSite'; args?: Record<string, unknown> };
  /** Tells the browser why the terminal cannot go on, then closes the socket. */
  fail: (message: string) => void;
  onOpen: () => Promise<unknown>;
  /** Asked every 30 s while the terminal is open: a reason to close it, or null. */
  stillAllowed: () => Promise<string | null>;
  onOutput?: (chunk: Buffer) => void;
  onClose: (reason: string, bytesIn: number, bytesOut: number) => Promise<unknown>;
}

export async function relayAgentTerminal(socket: WebSocket, s: AgentTerminal): Promise<void> {
  const { agent, session, fail } = s;
  let bytesIn = 0, bytesOut = 0, closed = false, last = Date.now();
  const started = Date.now();
  let cols = 100, rows = 30;
  const inputs: { input?: string; cols?: number; rows?: number }[] = [];
  let writing = false;
  const finish = async (reason: string) => {
    if (closed) return; closed = true;
    clearInterval(timer);
    await agent.termCall('termClose', { session }, 30_000).catch(() => {});
    try { socket.close(1000, reason.slice(0, 100)); } catch { /* closed */ }
    await recordEnd(session, () => s.onClose(reason, bytesIn, bytesOut));
  };
  const check = stillAllowedCheck(s.stillAllowed, (reason) => { if (!closed) { fail(reason); void finish(reason); } });
  const timer = setInterval(() => {
    if (Date.now() - last > IDLE_LIMIT_MS) void finish(t('inactivity (15 min)'));
    else if (Date.now() - started > MAX_DURATION_MS) void finish(t('maximum duration (4 h)'));
    else void check();
  }, CHECK.ms);
  socket.on('close', () => void finish(t('closed by the user')));
  const write = async () => {
    if (writing) return; writing = true;
    try {
      while (inputs.length && !closed) {
        // Consecutive keystrokes go in one call.
        let input = ''; let size: { cols?: number; rows?: number } = {};
        while (inputs.length) { const x = inputs.shift()!; if (x.input) input += x.input; if (x.cols) size = { cols: x.cols, rows: x.rows }; }
        await agent.termCall('termIO', { session, writeOnly: true, input: input ? Buffer.from(input).toString('base64') : '', ...size }, 30_000);
      }
    } catch (e) { fail((e as Error).message); void finish(t('connection error')); } finally { writing = false; }
  };
  try {
    await agent.termCall(s.open.method, { ...s.open.args, session, cols, rows }, 60_000);
  } catch (e) {
    const message = (e as Error).message.replace(/^agent : /, '');
    fail(/unknown method/.test(message) ? t("This server's agent is too old for this: update it first") : message);
    return finish(t('refused by the server'));
  }
  // Closed by the browser while the agent was opening it: the first termClose found nothing to close.
  if (closed) { await agent.termCall('termClose', { session }, 30_000).catch(() => {}); return; }
  await s.onOpen();
  socket.send(JSON.stringify({ t: 'ready' }));
  socket.on('message', (raw: Buffer, isBinary: boolean) => {
    last = Date.now();
    if (isBinary) { bytesIn += raw.length; inputs.push({ input: raw.toString() }); return void write(); }
    try {
      const m = JSON.parse(raw.toString());
      if (m.t === 'd' && typeof m.d === 'string') { bytesIn += m.d.length; inputs.push({ input: m.d }); }
      else if (m.t === 'r') { cols = Math.min(Math.max(Number(m.c) || 80, 20), 400); rows = Math.min(Math.max(Number(m.r) || 24, 5), 200); inputs.push({ cols, rows }); }
      void write();
    } catch { /* ignore malformed */ }
  });
  // Reading loop.
  while (!closed) {
    let r: { output: string; closed: boolean; code: number };
    try { r = await agent.termCall('termIO', { session, waitMs: 15_000 }, 45_000); }
    catch (e) { if (!closed) { fail((e as Error).message); await finish(t('connection error')); } break; }
    if (r.output) {
      const b = Buffer.from(r.output, 'base64');
      bytesOut += b.length; last = Date.now();
      s.onOutput?.(b);
      if (socket.readyState === 1) socket.send(b);
    }
    if (r.closed) { await finish(t('session ended')); break; }
  }
}
