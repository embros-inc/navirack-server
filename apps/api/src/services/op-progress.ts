/**
 * Where an operation is at: operations.payload.progress = { phase, percent, since }. The phases of each kind are listed
 * here, in the order they happen: they give « Step 2 of 6: … » in the top bar and on the page of the site (routes/activity.ts).
 */
import type { Agent } from '../agent.js';
import type { Queryable } from '../db/index.js';
import { t } from '../lib/i18n.js';

/** percent: of the phase, 0 to 100, null when it cannot be told. since: when the phase started. */
export interface PhaseProgress { phase: string; percent: number | null; since: string }
/** What the interface shows. percent: of the step under way; done/total: steps, null when the work has no steps. */
export interface ShownProgress { step: string; percent: number | null; done: number | null; total: number | null }

const SAFETY = { safety: t('Safety backup of the current state') };
const RESTORE = { ...SAFETY, read: t('Reading the backup'), files: t('Putting the files back'), database: t('Putting the database back') };
export const OP_PHASES: Record<string, Record<string, string>> = {
  backup: { dump: t('Copy of the database'), store: t('Saving the files and the database') },
  restore: RESTORE,
  'restore-revert': RESTORE,
  'restore-path': { ...SAFETY, files: t('Putting the files back') },
  import: { ...SAFETY, fetch: t('Fetching the archive'), extract: t('Unpacking the archive'), files: t('Installing the files'), database: t('Importing the database'), addresses: t('Replacing the addresses'), check: t('Checking the site') },
  sync: { ...SAFETY, copy: t('Copying the files and the database'), addresses: t('Replacing the addresses'), check: t('Checking the site') },
  'wp-update': { ...SAFETY, update: t('Installing the updates'), check: t('Checking the site') },
  'app-install': { ...SAFETY, install: t('Installing the application'), check: t('Checking the site') },
};

/** Says which phase the operation has reached; the start of the phase is kept while only the percentage moves. */
export async function reportPhase(q: Queryable, opId: number, phase: string, percent: number | null = null) {
  await q.query(
    `UPDATE operations SET payload = payload || jsonb_build_object('progress', jsonb_build_object('phase', $2::text, 'percent', $3::int,
            'since', CASE WHEN payload->'progress'->>'phase' = $2::text THEN payload->'progress'->>'since' ELSE $4::text END))
      WHERE id=$1 AND status='running'`, [opId, phase, percent === null ? null : Math.max(0, Math.min(100, Math.round(percent))), new Date().toISOString()]);
}

export function shownPhase(kind: string, p: PhaseProgress | null | undefined): ShownProgress | null {
  if (!p?.phase) return null;
  const phases = OP_PHASES[kind] ?? {};
  const at = Object.keys(phases).indexOf(p.phase);
  return at < 0 ? null : { step: phases[p.phase], percent: p.percent ?? null, done: at, total: Object.keys(phases).length };
}

const POLL_MS = 2000;
/**
 * Follows a long call of the agent on a site: its phases are read every two seconds and reported on the operation.
 * `as` gives the phase to show for one of the agent's (null: not shown). An agent from before this feature is not asked again.
 */
export async function followSite<T>(ctx: { db: Queryable; agent: Agent }, opId: number | undefined, slug: string, work: Promise<T>, as: (phase: string) => string | null = (p) => p): Promise<T> {
  if (!opId) return work;
  let over = false, last = '';
  let wake: () => void = () => undefined;
  const watch = (async () => {
    while (!over) {
      await new Promise<void>((r) => { const timer = setTimeout(r, POLL_MS); wake = () => { clearTimeout(timer); r(); }; });
      if (over) return;
      const p = await ctx.agent.siteProgress(slug);
      const phase = p.phase ? as(p.phase) : null;
      if (over || !phase || `${phase} ${p.percent}` === last) continue;
      last = `${phase} ${p.percent}`;
      await reportPhase(ctx.db, opId, phase, p.percent);
    }
  })().catch(() => undefined); // the progress is a comfort: never a reason to stop the work
  try { return await work; } finally { over = true; wake(); await watch; }
}
