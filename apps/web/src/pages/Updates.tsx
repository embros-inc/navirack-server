/**
 * Panel updates: the installed version, what an update brings (commits of the followed branch), and the update
 * itself followed live: numbered steps with their durations, the full output of the command, the result.
 * The update restarts the panel: while it does not answer, the page says so and keeps trying, then picks the
 * run up where it was.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight, Check, Tag, CircleAlert, Copy, Download, ExternalLink, GitBranch, History as HistoryIcon, Loader2, RefreshCw, RotateCcw, Sparkles, WifiOff, X } from 'lucide-react';
import { ApiError, get, post, queryClient } from '../api';
import { lastRead, readRun } from '../panel-run';
import { ErrorBox, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';
import { useMe } from '../me';
import { reloadAfterUpdate, reloadPanel } from '../fresh';
import { activityLabel, useActivity } from '../components/Topbar';
import { t } from '../i18n';

type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
interface Step { key: string; title: string; detail?: string; state: StepState; startedAt?: number; endedAt?: number }
type Action = 'update' | 'rollback' | 'domain' | 'domain-forget';
export interface Run { id: string; action: Action; by: string; startedAt: number; finishedAt?: number; from: string; to: string; state: 'running' | 'succeeded' | 'failed' | 'interrupted'; exitCode?: number; message: string; steps: Step[] }
interface Commit { commit: string; subject: string; author: string; date: string }
interface Release { tag: string; version: string; date: string; subject: string }
interface Check { mode: 'source' | 'image'; channel?: 'tags' | 'branch'; releases?: Release[]; branch: string; current: string; latest: string; behind: number; diverged: boolean; rewritten?: boolean; commits: Commit[]; checkedAt: string }
interface Info {
  panel: { version: string; schema: number };
  version: string; previousVersion: string; rollbackAvailable: boolean; mode: 'source' | 'image'; image: string;
  source: { dir: string; channel?: 'tags' | 'branch'; tag?: string; branch: string; remote: string; commit: string; subject: string; date: string } | null;
  running: Run | null; runs: Run[]; check: Check | null; waitMinutes?: number;
}

/** 1.2.0 → v1.2.0 (release); src-<commit> as it is. */
export const fmtVersion = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? `v${v}` : v);
const fmtDur = (s: number) => (s < 60 ? t('{s} s', { s }) : t('{m} min {s} s', { m: Math.floor(s / 60), s: String(s % 60).padStart(2, '0') }));
const fmtWait = (m: number) => (m < 60 ? t('{n} min', { n: m }) : m % 60 ? t('{h} h {m} min', { h: Math.floor(m / 60), m: m % 60 }) : `${m / 60} h`);
const fmtWhen = (unix: number) => new Date(unix * 1000).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
const rtf = new Intl.RelativeTimeFormat('fr', { numeric: 'auto' });
function ago(iso: string) {
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  const [v, u]: [number, Intl.RelativeTimeFormatUnit] = Math.abs(s) < 3600 ? [s / 60, 'minute'] : Math.abs(s) < 86400 ? [s / 3600, 'hour'] : [s / 86400, 'day'];
  return rtf.format(Math.round(v), u);
}
/** The panel did not answer (restarting) rather than refused: keep trying. */
const unreachable = (e: unknown) => !(e instanceof ApiError) || e.status >= 502;

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!active) return; const i = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(i); }, [active]);
  return Math.floor(now / 1000);
}

export type { Info as PanelUpdateInfo };

export function UpdatesPage() {
  const me = useMe();
  const admin = me.role === 'superadmin';
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [confirm, setConfirm] = useState<null | 'update' | 'rollback'>(null);
  const q = useQuery<Info>({ queryKey: ['panel-update'], queryFn: () => get('/server/update'), refetchInterval: (query) => (!query.state.data ? 3000 : query.state.data.running ? 10_000 : 60_000), retry: false });
  const check = useMutation<Check>({
    mutationFn: () => post('/server/update/check'),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['panel-update'] }); queryClient.invalidateQueries({ queryKey: ['panel-update-badge'] }); },
    onError: (e: Error) => toast(e.message, 'error'),
  });
  // A first visit checks the branch if the last check is older than an hour.
  const autoChecked = useRef(false);
  useEffect(() => {
    if (!q.data || autoChecked.current || q.data.running) return;
    autoChecked.current = true;
    const c = q.data.check;
    if (q.data.mode === 'source' && (!c || Date.now() - new Date(c.checkedAt).getTime() > 3600_000)) check.mutate();
  }, [q.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const runId = params.get('run') ?? q.data?.running?.id ?? null;
  // Opened on a run while the panel restarts: the run is followed all the same.
  if (!q.data && params.get('run') && !(q.error && !unreachable(q.error))) return <><PageHeader title={t('Updates')} /><RunPanel key={params.get('run')} id={params.get('run')!} admin={admin} /></>;
  if (!q.data) return q.error && !unreachable(q.error) ? <><PageHeader title={t('Updates')} /><ErrorBox error={q.error} /></> : <Loading error={q.error} />;
  const d = q.data;
  const c = d.check;
  const behind = d.mode === 'source' ? c?.behind ?? 0 : 0;
  const busy = !!d.running;

  return (
    <>
      <PageHeader title={t('Updates')} subtitle={t('Installed version, what is new on the followed branch, and every update with its full log.')}
        actions={<button className="btn-ghost" onClick={() => check.mutate()} disabled={check.isPending || d.mode !== 'source'}>
          <RefreshCw aria-hidden className={`h-4 w-4 ${check.isPending ? 'animate-spin motion-reduce:animate-none' : ''}`} />{check.isPending ? t('Checking…') : t('Check now')}
        </button>} />

      <section className="card mb-6 overflow-hidden" aria-label={t('Installed version')}>
        <div className="grid gap-0 md:grid-cols-[minmax(0,1fr)_auto]">
          <div className="p-5">
            <div className="text-[13px] font-semibold text-stone-500">{t('Installed version')}</div>
            <div className="mt-1 font-mono text-2xl font-semibold tracking-tight md:text-[28px]">{fmtVersion(d.version || d.panel.version)}</div>
            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              {d.source && d.source.channel === 'tags' && <>
                <dt className="text-stone-500">{t('Channel')}</dt>
                <dd><span className="inline-flex items-center gap-1 rounded-sm bg-stone-100 px-1.5 py-px font-mono text-[13px] text-stone-800"><Tag aria-hidden className="h-3.5 w-3.5" />{d.source.tag || t('no tag')}</span>
                  <span className="ml-2 text-stone-500">{t('published versions (production)')}</span></dd>
              </>}
              {d.source && d.source.channel !== 'tags' && <>
                <dt className="text-stone-500">{t('Branch')}</dt>
                <dd><span className="inline-flex items-center gap-1 rounded-sm bg-stone-100 px-1.5 py-px font-mono text-[13px] text-stone-800"><GitBranch aria-hidden className="h-3.5 w-3.5" />{d.source.branch}</span>
                  <span className="ml-2 text-stone-500">{d.source.branch === 'main' ? t('stable versions') : t('development versions (test server)')}</span></dd>
              </>}
              {d.source && <>
                <dt className="text-stone-500">{t('Commit')}</dt>
                <dd><span className="font-mono text-[13px]">{d.source.commit}</span> · {d.source.subject} <span className="text-stone-500">· {d.source.date ? ago(d.source.date) : ''}</span></dd>
                <dt className="text-stone-500">{t('Repository')}</dt><dd className="font-mono text-[13px] text-stone-700">{d.source.remote || d.source.dir}</dd>
              </>}
              {!d.source && <><dt className="text-stone-500">{t('Image')}</dt><dd className="font-mono text-[13px]">{d.image}:{d.version}</dd></>}
              <dt className="text-stone-500">{t('Database schema')}</dt><dd>{d.panel.schema}</dd>
            </dl>
          </div>
          <div className="flex flex-col justify-center gap-3 border-t border-stone-200 bg-stone-50/60 p-5 md:w-80 md:border-l md:border-t-0">
            <UpdateState d={d} checking={check.isPending} />
            {admin && (
              <div className="flex flex-wrap gap-2">
                <button className="btn-primary" disabled={busy || (d.mode === 'source' && (behind === 0 || !!c?.diverged))} onClick={() => setConfirm('update')}>
                  <Sparkles aria-hidden className="h-4 w-4" />{d.mode !== 'source' ? t('Update to the latest image') : c?.channel === 'tags' && behind > 0 ? t('Update to {v}', { v: fmtVersion(c.latest) }) : t('Update now')}
                </button>
                {d.rollbackAvailable && <button className="btn-ghost" disabled={busy} onClick={() => setConfirm('rollback')}><RotateCcw aria-hidden className="h-4 w-4" />{t('Go back to {v}', { v: d.previousVersion })}</button>}
              </div>
            )}
            {!admin && <p className="text-xs text-stone-500">{t('Only a super administrator can start an update.')}</p>}
          </div>
        </div>
      </section>

      {runId && <RunPanel key={runId} id={runId} admin={admin} onDone={(ok) => { if (ok && d.mode === 'source') check.mutate(); }} onClose={params.get('run') ? () => setParams({}) : undefined} />}

      {d.mode === 'source' && behind > 0 && c && !runId && (
        <section className="card mb-6 p-5" aria-label={t('What the update brings')}>
          <h2 className="text-base font-semibold">{t('What the update brings')}</h2>
          {!!c.releases?.length && <Releases releases={c.releases} />}
          <p className="mt-4 text-sm text-stone-500">{c.channel === 'tags' ? t('{n} change(s) since the installed version, newest first.', { n: c.commits.length }) : t('{n} change(s) on {branch} since the installed version, newest first.', { n: behind, branch: c.branch })}{behind > c.commits.length && ' ' + t('The {n} most recent are listed.', { n: c.commits.length })}</p>
          <ol className="mt-4 divide-y divide-stone-100">
            {c.commits.map((x) => (
              <li key={x.commit} className="flex items-baseline gap-3 py-2 text-sm">
                <span className="w-16 shrink-0 font-mono text-[12.5px] text-stone-500">{x.commit}</span>
                <span className="min-w-0 flex-1">{x.subject}</span>
                <span className="hidden shrink-0 text-xs text-stone-500 sm:block">{x.author} · {ago(x.date)}</span>
              </li>
            ))}
          </ol>
        </section>
      )}

      <History runs={d.runs} current={runId} onOpen={(id) => setParams({ run: id })} />

      <UpdateDialog action={confirm} d={d} onClose={() => setConfirm(null)} onStarted={(r) => { setConfirm(null); setParams({ run: r.id }); }} />
    </>
  );
}

function UpdateState({ d, checking }: { d: Info; checking: boolean }) {
  const c = d.check;
  if (d.running) return <div className="flex items-center gap-2 text-sm font-semibold text-amber-700"><Loader2 aria-hidden className="h-4 w-4 animate-spin motion-reduce:animate-none" />{d.running.action === 'rollback' ? t('Rollback in progress') : d.running.action === 'update' ? t('Update in progress') : runName(d.running.action)}</div>;
  if (d.mode !== 'source') return <p className="text-sm text-stone-600">{t('This server runs a published image: the update downloads the latest one. The list of changes is only shown for an installation from the sources.')}</p>;
  if (!c) return <p className="text-sm text-stone-600">{checking ? t('Checking the branch…') : t('Not checked yet.')}</p>;
  const when = <>
    <span className="block text-xs font-normal text-stone-500">{t('Checked {when}', { when: ago(c.checkedAt) })}</span>
    {c.rewritten && <span className="block text-xs font-normal text-stone-600">{t('The branch was rewritten on the repository: the update realigns the sources on it and keeps their former position.')}</span>}
  </>;
  if (c.diverged) return <div className="text-sm font-semibold text-red-700"><CircleAlert aria-hidden className="mr-1 inline h-4 w-4" />{t('The sources on the server were changed by hand: the update cannot apply them.')}{when}</div>;
  if (c.behind === 0) return <div className="text-sm font-semibold text-emerald-700"><Check aria-hidden className="mr-1 inline h-4 w-4" />{t('Up to date')}{when}</div>;
  if (c.channel === 'tags') return <div className="text-sm font-semibold text-stone-900"><Sparkles aria-hidden className="mr-1.5 inline h-4 w-4 text-brand-700" />{t('Version {v} available', { v: fmtVersion(c.latest) })}{when}</div>;
  return <div className="text-sm font-semibold text-stone-900"><span className="mr-1.5 inline-grid h-5 min-w-5 place-items-center rounded-full bg-brand-600 px-1.5 text-xs text-brand-ink">{c.behind}</span>{c.behind > 1 ? t('new changes available') : t('new change available')}{when}</div>;
}

function Releases({ releases }: { releases: Release[] }) {
  return (
    <ol className="mt-3 space-y-1.5">
      {releases.map((r, i) => (
        <li key={r.tag} className="flex items-baseline gap-3 text-sm">
          <span className={`inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-px font-mono text-[12.5px] ${i === 0 ? 'bg-brand-100 font-semibold text-brand-800' : 'bg-stone-100 text-stone-700'}`}><Tag aria-hidden className="h-3 w-3" />{fmtVersion(r.version)}</span>
          <span className="min-w-0 flex-1 truncate">{r.subject}</span>
          <span className="shrink-0 text-xs text-stone-500">{r.date ? ago(r.date) : ''}</span>
        </li>
      ))}
    </ol>
  );
}

/**
 * Update (or rollback) dialog: says what will happen, starts the run, then follows it in place (onStarted absent)
 * or hands it to the page. Used by the Updates page and by the version button at the top of the menu.
 * When a run is already under way (started here before, by a colleague, from Navirack Cloud), it is followed at once.
 */
export function UpdateDialog({ action, d, running, onClose, onStarted }: { action: null | 'update' | 'rollback'; d?: Info; running?: string | null; onClose: () => void; onStarted?: (r: Run) => void }) {
  const me = useMe();
  const [runId, setRunId] = useState<string | null>(running ?? null);
  const start = useMutation<Run, Error, 'update' | 'rollback'>({
    mutationFn: (a) => post('/server/update', { action: a }),
    onSuccess: (r) => { queryClient.invalidateQueries({ queryKey: ['panel-update'] }); queryClient.invalidateQueries({ queryKey: ['activity'] }); if (onStarted) onStarted(r); else setRunId(r.id); },
    // Refused because one is already under way: the fresh state below leads to it.
    onError: () => { queryClient.invalidateQueries({ queryKey: ['panel-update'] }); queryClient.invalidateQueries({ queryKey: ['activity'] }); },
  });
  useEffect(() => { if (!action) { setRunId(null); start.reset(); } }, [action]); // eslint-disable-line react-hooks/exhaustive-deps
  // Kept once known: the dialog stays on the run it follows until it is closed.
  const under = running ?? d?.running?.id ?? null;
  useEffect(() => { if (action && !runId && under) { if (onStarted && d?.running) onStarted(d.running); else setRunId(under); } }, [action, runId, under]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!action) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [action, onClose]);
  if (!action || (!d && !runId)) return null;
  const rollback = action === 'rollback';
  const c = d?.check;
  const tags = c?.channel === 'tags';
  const behind = c?.behind ?? 0;
  const title = runId ? (rollback ? t('Rollback') : t('Version update')) : rollback ? t('Go back to {v}?', { v: fmtVersion(d?.previousVersion ?? '') }) : tags && c ? t('Update to {v}?', { v: fmtVersion(c.latest) }) : t('Update Navirack?');
  // In a portal: opened from the menu, it must not inherit the menu's colours or stacking.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-scrim backdrop-blur-[2px] sm:items-start sm:p-4 sm:pt-16" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}
        className={`card relative max-h-[92vh] w-full overflow-y-auto rounded-b-none text-stone-900 shadow-pop transition-[max-width] duration-300 ease-out-quick motion-safe:animate-[nv-pop_180ms_var(--ease-out-quick)] sm:rounded-xl ${runId ? 'max-w-5xl' : 'max-w-xl'}`}>
        <div className={`flex items-start justify-between gap-3 p-5 pb-0 ${runId ? 'absolute right-0 top-0 z-10' : ''}`}>
          <div>
            <h2 className={runId ? 'sr-only' : 'text-lg font-semibold'}>{title}</h2>
            {!runId && d && <p className="mt-0.5 font-mono text-[13px] text-stone-500">{fmtVersion(d.version)} → {rollback ? fmtVersion(d.previousVersion) : tags && c ? fmtVersion(c.latest) : d.mode === 'source' ? t('{n} change(s)', { n: behind }) : t('latest image')}</p>}
          </div>
          <button className="rounded-md p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900" onClick={onClose} aria-label={t('Close')}><X className="h-4 w-4" /></button>
        </div>
        {runId ? (
          <div className="pt-2"><RunPanel id={runId} admin={me.role === 'superadmin'} bare onDone={(ok) => { if (ok && d?.mode !== 'image') post('/server/update/check').finally(() => { queryClient.invalidateQueries({ queryKey: ['panel-update'] }); queryClient.invalidateQueries({ queryKey: ['panel-update-badge'] }); }); }} /></div>
        ) : d && (
          <div className="p-5">
            <div className="space-y-3 text-sm text-stone-700">
              {rollback ? (
                <>
                  <p>{t('The panel goes back to {v} with its data as it was just before the last update.', { v: fmtVersion(d.previousVersion) })}</p>
                  <p className="rounded-md bg-amber-50 p-3 text-amber-900">{t('What was changed in the panel since that update is lost (a copy of today\'s data is kept). The sites themselves are not touched.')}</p>
                </>
              ) : (
                <>
                  {tags && c?.releases?.length ? <><p>{t('New versions since {v}:', { v: fmtVersion(d.version) })}</p><Releases releases={c.releases} /></>
                    : <p>{d.mode === 'source' ? t('{n} change(s) of the {branch} branch will be installed.', { n: behind, branch: c?.branch ?? d.source?.branch ?? '' }) : t('The latest image will be downloaded and installed.')}</p>}
                  <ul className="space-y-1.5 pt-1">
                    {[t('The panel database is saved first.'), t('Running deploys, backups and imports are allowed to finish: the update waits for them, up to {d} (set in the background work of the server).', { d: fmtWait(d.waitMinutes ?? 120) }), t('The panel restarts: it is unreachable for one or two minutes. Sites stay online.'), t('If the new version does not start, the previous one comes back automatically with its data.')].map((x) => (
                      <li key={x} className="flex gap-2"><Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />{x}</li>
                    ))}
                  </ul>
                </>
              )}
              <p className="text-stone-500">{t('You can follow every step and the full log here, even while the panel restarts.')}</p>
              {start.error && <ErrorBox error={start.error} />}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
              <button className={rollback ? 'btn-danger' : 'btn-primary'} disabled={start.isPending} onClick={() => start.mutate(action)} autoFocus>
                {start.isPending ? <Loader2 aria-hidden className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : rollback ? <RotateCcw aria-hidden className="h-4 w-4" /> : <Sparkles aria-hidden className="h-4 w-4" />}
                {rollback ? t('Go back') : t('Start the update')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  , document.body);
}

/** One run, followed live: steps, log, result. Keeps polling through the panel's own restart. */
/** Name of a run, in the panel that follows it and in the history. */
const runName = (a: Action) => (({ update: t('Version update'), rollback: t('Rollback'), domain: t('New address of the panel'), 'domain-forget': t('Former address removed') } as const)[a] ?? a);

export function RunPanel({ id, admin, onClose, onDone, bare }: { id: string; admin: boolean; onClose?: () => void; onDone?: (ok: boolean) => void; bare?: boolean }) {
  // Opened again on a run under way: at once as it was last read, whether the panel answers or not.
  const [read, setRead] = useState(() => lastRead(id) ?? null);
  const run = read?.run ?? null;
  const log = read?.log ?? '';
  const [lost, setLost] = useState<number | null>(null); // since when the panel does not answer
  const [error, setError] = useState<unknown>(null);
  const [follow, setFollow] = useState(true);
  const sawRunning = useRef(!!read);
  const box = useRef<HTMLPreElement>(null);
  const toast = useToast();
  const running = !run || run.state === 'running';
  const now = useNow(running || lost !== null);

  useEffect(() => {
    let stop = false, timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await readRun(id);
        if (stop) return;
        setLost(null); setError(null);
        setRead(r);
        if (r.run.state === 'running') sawRunning.current = true;
        if (r.run.state !== 'running') { if (sawRunning.current) { onDone?.(r.run.state === 'succeeded'); if (r.run.state === 'succeeded') setTimeout(reloadAfterUpdate, 4000); } queryClient.invalidateQueries({ queryKey: ['panel-update'] }); queryClient.invalidateQueries({ queryKey: ['panel-update-badge'] }); return; }
        timer = setTimeout(tick, 1000);
      } catch (e) {
        if (stop) return;
        if (unreachable(e)) { setLost((x) => x ?? Math.floor(Date.now() / 1000)); timer = setTimeout(tick, 2000); }
        else setError(e);
      }
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [id]);
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [log, follow]);

  if (error) return <div className="mb-6"><ErrorBox error={error} /></div>;
  if (!run) return <div className="card mb-6 p-5"><Loading /></div>;
  const end = run.finishedAt ?? now;
  const total = Math.max(0, end - run.startedAt);
  const counted = run.steps.filter((s) => s.state !== 'skipped');
  const done = counted.filter((s) => s.state === 'done').length;
  const pct = run.state === 'succeeded' ? 100 : counted.length ? Math.round((done / counted.length) * 100) : 0;
  const address = run.action === 'domain' || run.action === 'domain-forget';
  const title = run.state !== 'running' || address ? runName(run.action) : run.action === 'rollback' ? t('Rollback in progress') : t('Update in progress');
  const copy = () => navigator.clipboard?.writeText(log).then(() => toast(t('Log copied')));
  const download = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([log], { type: 'text/plain' })); a.download = `navirack-${run.action}-${run.id}.log`; a.click(); URL.revokeObjectURL(a.href); };

  return (
    <section data-update-run className={bare ? '' : 'card mb-6 overflow-hidden'} aria-label={title} aria-busy={run.state === 'running'}>
      <div className={`flex flex-wrap items-start justify-between gap-3 p-5 pb-4 ${bare ? 'pr-14' : ''}`}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{title}</h2>
            <Status task value={run.state === 'interrupted' ? 'failed' : run.state} />
          </div>
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-sm text-stone-600">
            {(!address || run.to) && <><span className="font-mono text-[13px]">{run.from ? fmtVersion(run.from) : '—'}</span><ArrowRight aria-label={t('to')} className="h-3.5 w-3.5 text-stone-400" /><span className="font-mono text-[13px]">{run.to ? fmtVersion(run.to) : t('(being determined)')}</span>
            <span className="text-stone-400">·</span></>}{t('started by {who} on {when}', { who: run.by || t('the system'), when: fmtWhen(run.startedAt) })}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="text-right"><div className="text-[13px] text-stone-500">{run.state === 'running' ? t('Elapsed') : t('Duration')}</div><div className="text-lg font-semibold tabular-nums">{fmtDur(total)}</div></div>
          {onClose && run.state !== 'running' && <button className="rounded-md p-1.5 text-stone-500 hover:bg-stone-100 hover:text-stone-900" onClick={onClose} aria-label={t('Close')}><X className="h-4 w-4" /></button>}
        </div>
      </div>

      <div className="px-5" aria-hidden>
        <div className="h-1.5 overflow-hidden rounded-full bg-stone-100">
          <div className={`h-full rounded-full transition-[width] duration-500 ease-out-quick ${run.state === 'failed' || run.state === 'interrupted' ? 'bg-red-700' : run.state === 'succeeded' ? 'bg-emerald-700' : 'bg-brand-600'}`} style={{ width: `${Math.max(pct, run.state === 'running' ? 4 : 0)}%` }} />
        </div>
      </div>

      {lost !== null && (
        <div role="status" className="mx-5 mt-4 flex items-start gap-2.5 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
          <WifiOff aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          <div><b>{t('The panel is restarting.')}</b> {address ? t('This is expected: the page reconnects by itself and picks the progress up again.') : t('This is expected during an update: the page reconnects by itself and picks the progress up again.')} <span className="tabular-nums text-amber-800">{t('No answer for {d}.', { d: fmtDur(Math.max(0, now - lost)) })}</span></div>
        </div>
      )}

      <div className="grid gap-0 lg:grid-cols-[minmax(0,19rem)_minmax(0,1fr)]">
        <ol className="space-y-0 p-5" aria-label={t('Steps')}>
          {run.steps.map((s, i) => <StepRow key={s.key} s={s} n={i + 1} last={i === run.steps.length - 1} now={now} />)}
          {run.steps.length === 0 && <li className="text-sm text-stone-500">{t('Waiting for the first step…')}</li>}
        </ol>
        <div className="min-w-0 border-t border-stone-200 p-5 lg:border-l lg:border-t-0">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">{t('Full log')}</h3>
            <div className="flex items-center gap-1">
              <label className="mr-2 flex items-center gap-1.5 text-xs text-stone-600"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />{t('Follow')}</label>
              <button className="rounded-md p-1.5 text-stone-500 hover:bg-stone-100 hover:text-stone-900" onClick={copy} aria-label={t('Copy the log')} title={t('Copy the log')}><Copy className="h-4 w-4" /></button>
              <button className="rounded-md p-1.5 text-stone-500 hover:bg-stone-100 hover:text-stone-900" onClick={download} aria-label={t('Download the log')} title={t('Download the log')}><Download className="h-4 w-4" /></button>
            </div>
          </div>
          <pre ref={box} tabIndex={0} aria-label={t('Full log')} className="h-[26rem] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code p-4 font-mono text-[11.5px] leading-5 text-code-ink">
            {log ? log.replace(/^\n+/, '') : <span className="text-stone-500">{t('Waiting for the first lines…')}</span>}
          </pre>
          <p className="mt-2 text-xs text-stone-500">{t('Also on the server: {path}', { path: `/var/lib/navirack/updates/${run.id}/output.log` })}</p>
        </div>
      </div>

      {run.state !== 'running' && <RunResult run={run} admin={admin} total={total} versionChanged={run.state === 'succeeded' && !address} />}
    </section>
  );
}

function StepRow({ s, n, last, now }: { s: Step; n: number; last: boolean; now: number }) {
  const dur = s.startedAt ? (s.endedAt ?? (s.state === 'running' ? now : s.startedAt)) - s.startedAt : null;
  const dot = {
    done: <span className="grid h-6 w-6 place-items-center rounded-full bg-inverse text-on-inverse"><Check aria-hidden className="h-3.5 w-3.5" strokeWidth={3} /></span>,
    running: <span className="grid h-6 w-6 place-items-center rounded-full bg-brand-600 text-brand-ink ring-4 ring-brand-100"><Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" /></span>,
    failed: <span className="grid h-6 w-6 place-items-center rounded-full bg-red-700 text-on-status"><X aria-hidden className="h-3.5 w-3.5" strokeWidth={3} /></span>,
    pending: <span className="grid h-6 w-6 place-items-center rounded-full border border-line-strong text-[11px] font-semibold text-stone-600">{n}</span>,
    skipped: <span className="grid h-6 w-6 place-items-center rounded-full border border-dashed border-stone-300 text-[11px] text-stone-400">{n}</span>,
  }[s.state];
  const label = { done: t('done'), running: t('in progress'), failed: t('failed'), pending: t('to come'), skipped: t('not needed') }[s.state];
  return (
    <li className="relative flex gap-3 pb-4 last:pb-0">
      {!last && <span aria-hidden className={`absolute left-3 top-7 -bottom-0 w-px ${s.state === 'done' ? 'bg-stone-400' : 'bg-stone-200'}`} />}
      <span className="relative z-10 shrink-0">{dot}</span>
      <div className="min-w-0 flex-1 pt-0.5">
        <div className={`text-sm leading-5 ${s.state === 'running' ? 'font-semibold text-stone-900' : s.state === 'skipped' || s.state === 'pending' ? 'text-stone-500' : 'text-stone-800'}`}>
          <span className="sr-only">{t('Step {n}', { n })}, {label} : </span><span title={s.detail}>{s.title}</span>
        </div>
        <div className="text-xs tabular-nums text-stone-500">{s.state === 'skipped' ? t('not needed this time') : dur !== null ? fmtDur(dur) : ' '}</div>
        {s.key === 'wait' && s.state === 'running' && <WaitedFor />}
      </div>
    </li>
  );
}

/** Under the step that waits for them: the operations the update lets finish, and where they are at. */
function WaitedFor() {
  const work = (useActivity().data?.active ?? []).filter((i) => i.type === 'operation' && i.status === 'running');
  if (!work.length) return null;
  return (
    <div className="mt-1.5 text-xs text-stone-600">
      <ul className="space-y-0.5">
        {work.map((i) => <li key={i.key} className="tabular-nums">{[activityLabel(i), i.site_name].filter(Boolean).join(' · ')}{i.progress?.step ? ` : ${i.progress.step}` : ''}{i.progress?.percent != null ? ` (${i.progress.percent} %)` : ''}</li>)}
      </ul>
      <p className="mt-1 text-stone-500">{t('The update goes on by itself as soon as they are finished.')}</p>
    </div>
  );
}

function RunResult({ run, admin, total, versionChanged }: { run: Run; admin: boolean; total: number; versionChanged: boolean }) {
  if (run.state === 'succeeded') {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-emerald-700/20 bg-emerald-50 px-5 py-4 text-sm text-emerald-900">
        <div className="flex items-start gap-2.5"><Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /><div><b>{run.message || t('Done.')}</b> <span className="text-emerald-800">{t('In {d}.', { d: fmtDur(total) })}</span>
          {run.action === 'update' && <div className="text-emerald-800">{t('If something is wrong in the coming days, the previous version can be put back from this page.')}</div>}</div></div>
        {versionChanged && <button className="btn-primary" onClick={() => void reloadPanel(true)}><RefreshCw aria-hidden className="h-4 w-4" />{t('Reload the page')}</button>}
        {run.action === 'domain' && <a className="btn-primary" href={`https://${run.to}/login`}><ExternalLink aria-hidden className="h-4 w-4" />{t('Open {host}', { host: run.to })}</a>}
      </div>
    );
  }
  return (
    <div className="border-t border-red-700/20 bg-red-50 px-5 py-4 text-sm text-red-900">
      <div className="flex items-start gap-2.5"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          <b>{run.state === 'interrupted' ? t('The run stopped without finishing (server restarted or process stopped).') : run.message || t('The update failed.')}</b>
          <div className="text-red-800">{run.action === 'update' ? t('The version in place keeps running: nothing was lost. The log above shows where it stopped.') : t('The log above shows where it stopped.')}
            {admin && (run.action === 'update' || run.action === 'rollback') && ' ' + t('You can start again once the cause is fixed, or run "navirack update" on the server.')}</div>
        </div>
      </div>
    </div>
  );
}

function History({ runs, current, onOpen }: { runs: Run[]; current: string | null; onOpen: (id: string) => void }) {
  const rows = useMemo(() => runs.filter((r) => r.state !== 'running'), [runs]);
  return (
    <section className="card overflow-hidden" aria-label={t('History')}>
      <div className="flex items-center gap-2 p-5 pb-3"><HistoryIcon aria-hidden className="h-4 w-4 text-stone-500" /><h2 className="text-base font-semibold">{t('History')}</h2></div>
      {rows.length === 0 ? <p className="px-5 pb-5 text-sm text-stone-500">{t('No update has been run from the panel yet.')}</p> : (
        <div className="relative overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">{t('Date')}</th><th className="th">{t('Action')}</th><th className="th">{t('Versions')}</th><th className="th">{t('By')}</th><th className="th">{t('Duration')}</th><th className="th">{t('Result')}</th><th className="th"><span className="sr-only">{t('Log')}</span></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className={current === r.id ? 'bg-brand-50/60' : ''}>
                  <td className="td whitespace-nowrap">{fmtWhen(r.startedAt)}</td>
                  <td className="td">{runName(r.action)}</td>
                  <td className="td whitespace-nowrap font-mono text-[12.5px]">{r.from || r.to ? <>{r.from ? fmtVersion(r.from) : '—'} → {r.to ? fmtVersion(r.to) : '—'}</> : '—'}</td>
                  <td className="td">{r.by || '—'}</td>
                  <td className="td tabular-nums">{r.finishedAt ? fmtDur(r.finishedAt - r.startedAt) : '—'}</td>
                  <td className="td"><Status task value={r.state === 'interrupted' ? 'failed' : r.state} /></td>
                  <td className="td text-right"><button className="text-sm font-semibold text-brand-700 hover:underline" onClick={() => onOpen(r.id)}>{t('View the log')}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
