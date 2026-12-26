/**
 * The update (or rollback, or change of address) of the panel that is under way, or the last one: what the top bar
 * shows to everybody of the team. The run lives on the host; here only its last known state is kept, read again at
 * most once a second. The list of runs is read once per start of the panel: a run restarts the panel, which finds it
 * again that way, and those started later are announced here with followPanelRun.
 */
import type { Ctx } from '../app-context.js';
import type { PanelUpdateRun } from '../agent.js';

const FRESH_MS = 1000;      // several pages open: one read for all
const RETRY_MS = 5000;      // the agent does not answer: an update is replacing it
const NO_INSTALL_MS = 600_000; // no installation on this host, or an agent without updates
const WAIT_MS = 2000;       // an agent slow to answer must not hold the rest of the activity

interface Followed { run: PanelUpdateRun | null; offset: number; listed: boolean; nextRead: number; reading: Promise<void> | null }
const followed = new WeakMap<Ctx, Followed>();

function stateOf(ctx: Ctx): Followed {
  let s = followed.get(ctx);
  if (!s) followed.set(ctx, s = { run: null, offset: 0, listed: false, nextRead: 0, reading: null });
  return s;
}

/** A run has just been started, or was seen running: follow it. */
export function followPanelRun(ctx: Ctx, run: PanelUpdateRun) {
  const s = stateOf(ctx);
  s.listed = true;
  if (s.run?.id === run.id) return;
  s.run = run; s.offset = 0; s.nextRead = 0;
}

async function read(ctx: Ctx, s: Followed) {
  const id = s.run?.id;
  try {
    if (!s.listed) {
      const info = await ctx.agent.panelUpdateInfo();
      if (s.listed) return; // a run was started meanwhile
      s.listed = true;
      s.run = info.running ?? info.runs[0] ?? null;
    } else if (id) {
      // From the end of what was read: the log itself is of no use here.
      const d = await ctx.agent.panelUpdateRun(id, s.offset);
      if (s.run?.id === id) { s.run = d.run; s.offset = d.offset; }
    }
    s.nextRead = Date.now() + FRESH_MS;
  } catch (e) {
    const m = String((e as Error).message ?? e);
    if (s.listed && /not found/.test(m) && s.run?.id === id) s.run = null; // its folder was removed from the host
    s.nextRead = Date.now() + (!s.listed && /not found|unknown (method|action)/.test(m) ? NO_INSTALL_MS : RETRY_MS);
  }
}

/** Last known state of the latest run; null when there is none. Never throws, never waits long. */
export async function latestPanelRun(ctx: Ctx): Promise<PanelUpdateRun | null> {
  const s = stateOf(ctx);
  if ((!s.listed || s.run?.state === 'running') && Date.now() >= s.nextRead) {
    s.reading ??= read(ctx, s).finally(() => { s.reading = null; });
  }
  if (s.reading) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([s.reading, new Promise<void>((r) => { timer = setTimeout(r, WAIT_MS); })]);
    clearTimeout(timer);
  }
  return s.run;
}
