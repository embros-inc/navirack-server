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
  import: { fetch: t('Fetching the archive'), extract: t('Checking the files'), ...SAFETY, files: t('Installing the files'), database: t('Importing the database'), addresses: t('Replacing the addresses'), check: t('Checking the site') },
  'db-import': { check: t('Checking the file'), ...SAFETY, load: t('Loading the tables'), addresses: t('Adapting WordPress') },
  sync: { ...SAFETY, copy: t('Copying the files and the database'), addresses: t('Replacing the addresses'), check: t('Checking the site') },
  'wp-update': { ...SAFETY, update: t('Installing the updates'), check: t('Checking the site') },
  // compare, files, dump, fetch, check, database: phases of the agent (agent/movedest.go).
  'move-copy': { compare: t('Comparing the files of the two servers'), files: t('Copying the files'), dump: t('Export of the database on the old server'), fetch: t('Copying the database'), check: t('Checking the database received'), database: t('Loading the database'), settle: t('Settings of the site'), deploy: t('Starting the site') },
  // The copy steps are named again: they are the last ones, the site is closed on the old server.
  'move-switch': { close: t('Maintenance page on the old server'), compare: t('Comparing the files of the two servers'), files: t('Copying the last changes'), dump: t('Export of the database on the old server'), fetch: t('Copying the database'), check: t('Checking the database received'), database: t('Loading the database'), apps: t('Waiting for its applications'), settle: t('Settings of the site'), open: t('Opening the site on this server'), relay: t('Visitors handed over by the old server'), back: t('Giving the site back to the old server') },
  'disk-analysis': { quick: t('Docker images and build cache'), volumes: t('Sites, applications and databases'), files: t('Rest of the disk') },
  'app-install': { ...SAFETY, install: t('Installing the application'), check: t('Checking the site') },
};

/**
 * Says which phase the operation has reached; the start of the phase is kept while only the percentage moves.
 * Never fails: the progress is a comfort, not a reason to stop (or to undo) the work.
 */
export async function reportPhase(q: Queryable, opId: number, phase: string, percent: number | null = null) {
  await q.query(
    `UPDATE operations SET payload = payload || jsonb_build_object('progress', jsonb_build_object('phase', $2::text, 'percent', $3::int,
            'since', CASE WHEN payload->'progress'->>'phase' = $2::text THEN payload->'progress'->>'since' ELSE $4::text END))
      WHERE id=$1 AND status='running'`, [opId, phase, percent === null ? null : Math.max(0, Math.min(100, Math.round(percent))), new Date().toISOString()]).catch(() => undefined);
}

export function shownPhase(kind: string, p: PhaseProgress | null | undefined): ShownProgress | null {
  if (!p?.phase) return null;
  const phases = OP_PHASES[kind] ?? {};
  const at = Object.keys(phases).indexOf(p.phase);
  return at < 0 ? null : { step: phases[p.phase], percent: p.percent ?? null, done: at, total: Object.keys(phases).length };
}

const POLL_MS = 2000;
/** Answers missed in a row before the agent is left alone. */
const MISSES = 5;
/**
 * Follows a long call of the agent on a site: its phases are read every two seconds and reported on the operation.
 * `as` gives the phase to show for one of the agent's (null: not shown). An agent from before this feature is not asked again.
 */
export async function followSite<T>(ctx: { db: Queryable; agent: Agent }, opId: number | undefined, slug: string, work: Promise<T>, as: (phase: string) => string | null = (p) => p): Promise<T> {
  if (!opId) return work;
  let over = false, last = '', misses = 0;
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> = Promise.resolve();
  const look = async () => {
    try {
      const p = await ctx.agent.siteProgress(slug);
      misses = 0;
      const phase = p.phase ? as(p.phase) : null;
      if (!over && phase && `${phase} ${p.percent}` !== last) {
        last = `${phase} ${p.percent}`;
        await (writing = reportPhase(ctx.db, opId, phase, p.percent));
      }
    } catch (e) {
      if (/unknown method/.test((e as Error).message) || ++misses >= MISSES) return;
    }
    if (!over) timer = setTimeout(look, POLL_MS);
  };
  timer = setTimeout(look, POLL_MS);
  // The end never waits for an answer of the agent, only for a write under way: it must not land after the next phase.
  try { return await work; } finally { over = true; clearTimeout(timer); await writing; }
}
