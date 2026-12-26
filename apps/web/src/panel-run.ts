/**
 * The run of the panel under way (update, rollback, address) as last read: steps and log. Kept outside the window that
 * follows it, so that this window shows the same thing when it is opened again, even while the panel restarts.
 */
import { get } from './api';
import type { Run } from './pages/Updates';

export interface RunRead { run: Run; log: string; offset: number; at: number }
const reads = new Map<string, RunRead>();

/** Last reading of a run that was still under way. */
export const lastRead = (id: string) => reads.get(id);

/** Reads what is new since the last reading. */
export async function readRun(id: string): Promise<RunRead> {
  const before = reads.get(id);
  const r = await get<{ run: Run; log: string; offset: number }>(`/server/update/runs/${id}?offset=${before?.offset ?? 0}`);
  const read = { run: r.run, log: before && r.offset >= before.offset ? before.log + r.log : r.log, offset: r.offset, at: Date.now() };
  if (r.run.state === 'running') reads.set(id, read); else reads.delete(id);
  return read;
}

/** Keeps the reading fresh while no window does it: the panel can stop answering at any moment. Returns the stop. */
export function keepRead(id: string): () => void {
  const timer = setInterval(() => { if (Date.now() - (reads.get(id)?.at ?? 0) > 900) void readRun(id).catch(() => undefined); }, 1000);
  return () => { clearInterval(timer); reads.delete(id); };
}
