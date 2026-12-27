/**
 * Top bar of the content area: where you are (breadcrumb, with quick switchers on sites and environments) on the
 * left; what is under way and the notifications on the right. A page fills the breadcrumb with <TopbarCrumbs>;
 * otherwise the bar shows the menu group and the page. Under it, in an area, the pages of the subject you are in.
 */
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, ChevronRight, Clock, History, Loader2, XCircle } from 'lucide-react';
import { get } from '../api';
import { NotificationBell } from './Notifications';
import { activeGroup, AreaButton, areaItem, AreaTabs, isActive, type NavGroup } from './Navigation';
import type { Area } from '../areas';
import { ProgressLine, type WorkProgress } from './ui';
import { t } from '../i18n';

const SlotCtx = createContext<HTMLElement | null>(null);

/** Puts a page's own breadcrumb in the top bar. */
export function TopbarCrumbs({ children }: { children: ReactNode }) {
  const slot = useContext(SlotCtx);
  return slot ? createPortal(children, slot) : null;
}

export function TopbarProvider({ children }: { children: (setSlot: (el: HTMLElement | null) => void) => ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <SlotCtx.Provider value={slot}>{children(setSlot)}</SlotCtx.Provider>;
}

/** Separator between breadcrumb levels. */
export const CrumbSep = () => <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-stone-300" />;

function DefaultCrumbs({ groups, area }: { groups: NavGroup[]; area: Area | null }) {
  const { pathname } = useLocation();
  const gid = activeGroup(groups, pathname);
  const group = groups.find((g) => g.id === gid);
  const item = group?.items.find((i) => isActive(i, pathname));
  // The profile is opened from the account menu, not from the side menu.
  if (pathname.startsWith('/profile')) return <div className="truncate text-sm font-medium text-stone-800">{t('My profile')}</div>;
  // Inside an area: what it is (or the list it comes from, then its name), then the page.
  if (area) {
    const page = areaItem(area, pathname);
    const levels = [...(area.back.to === '/' ? [] : [area.back]), { to: area.groups[0].items[0].to, label: area.title }];
    return (
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {levels.map((l) => [<li key={l.to} className="truncate text-stone-500"><Link to={l.to} className="rounded-sm hover:underline">{l.label}</Link></li>, <li key={`${l.to}-sep`} aria-hidden><CrumbSep /></li>])}
        <li className="truncate font-medium text-stone-800" aria-current="page">{page?.label}</li>
      </ol>
    );
  }
  if (!group?.label && !item) return null;
  return (
    <ol className="flex min-w-0 items-center gap-1.5 text-sm">
      {group?.label && <li className="truncate text-stone-500">{group.label}</li>}
      {group?.label && item && <li aria-hidden><CrumbSep /></li>}
      {item && <li className="truncate font-medium text-stone-800"><Link to={item.to} className="rounded-sm hover:underline">{item.label}</Link></li>}
    </ol>
  );
}

export function Topbar({ groups, area, setSlot, onMenu }: { groups: NavGroup[]; area: Area | null; setSlot: (el: HTMLElement | null) => void; onMenu: () => void }) {
  return (
    <div className="z-20 border-b border-stone-200 bg-surface px-4 lg:sticky lg:top-0 lg:bg-surface/85 lg:px-8 lg:backdrop-blur-md">
      <div className="flex min-h-11 items-center gap-3 lg:h-12">
        {/* On phones the indigo bar already holds the activity and the bell; the breadcrumb scrolls sideways. */}
        <nav aria-label={t('Breadcrumb')} className="flex min-w-0 flex-1 items-center overflow-x-auto py-2 [scrollbar-width:none] lg:overflow-visible lg:py-0">
          {/* The page's breadcrumb when it gives one, the menu position otherwise. */}
          <div ref={setSlot} className="peer flex min-w-0 items-center empty:hidden max-lg:shrink-0" />
          <div className="min-w-0 peer-[:not(:empty)]:hidden"><DefaultCrumbs groups={groups} area={area} /></div>
        </nav>
        <div className="hidden items-center gap-1 lg:flex">
          <ActivityIndicator />
          <NotificationBell on="surface" />
        </div>
      </div>
      {area && <><AreaButton area={area} onOpen={onMenu} /><AreaTabs area={area} /></>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- activity
export interface ActivityItem {
  key: string; type: 'operation' | 'service' | 'tool' | 'mail' | 'mail-import' | 'move-app' | 'panel'; kind: string; status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'; error: string | null;
  environment_id: number | null; environment_name: string | null; site_id: number | null; site_name: string | null; client_name: string | null;
  deployment_id: number | null; service_id: number | null; service_name: string | null;
  subject: string | null; target: string | null; progress: WorkProgress | null; busy_until?: string | null;
  created_at: string; started_at: string | null; finished_at: string | null;
}

const KIND: Record<string, string> = {
  deploy: t('Deploy'), start: t('Start'), stop: t('Stop'), restart: t('Restart'), backup: t('Backup'), restore: t('Restore'),
  'restore-path': t('Folder restore'), 'backup-verify': t('Restore test'), 'backup-integrity': t('Integrity check'), 'backup-delete': t('Deletion of backups'), 'restore-revert': t('Restore undone'), scan: t('Antivirus scan'), 'security-fix': t('Security fix'),
  sync: t('Synchronisation'), 'wp-update': t('WordPress update'), 'app-install': t('Application install'), 'platform-backup': t('Platform backup'),
  import: t('Site import'), 'db-import': t('Database import'), 'scan-server': t('Server scan'), 'security-tool': t('Security tool'), 'docker-cleanup': t('Docker cleanup'), 'disk-analysis': t('Disk analysis'), 'disk-clean': t('Disk cleaning'), 'safety-restore': t('Return to the state before the operation'), delete: t('Deletion'),
  'move-prepare': t('Import from another Navirack'), 'move-copy': t('Import from another Navirack'), 'move-switch': t('Switch to this server'),
};
const MAIL_KIND: Record<string, string> = { export: t('Mailbox export'), import_imap: t('Mailbox import'), import_file: t('Mailbox import'), backup: t('Mailbox backup'), restore: t('Mailbox restore'), move: t('Import from another Navirack') };
const PANEL_KIND: Record<string, string> = { update: t('Navirack update'), rollback: t('Navirack rollback'), domain: t('New address of the panel'), 'domain-forget': t('Former address removed') };
export function activityLabel(i: ActivityItem): string {
  switch (i.type) {
    case 'service': return t('Installing {name}', { name: i.service_name ?? '' });
    case 'tool': return t('Installing {name}', { name: i.subject ?? '' });
    case 'mail': return MAIL_KIND[i.kind] ?? i.kind;
    case 'mail-import': return t('Import of mailboxes');
    case 'move-app': return i.kind === 'switch' ? t('Switch to this server') : t('Import from another Navirack');
    case 'panel': return PANEL_KIND[i.kind] ?? i.kind;
    default: return KIND[i.kind] ?? i.kind;
  }
}

/** Where a click on an item lands: the page that follows that operation. */
export function activityHref(i: ActivityItem): string {
  if (i.type === 'panel') return `/updates?run=${i.target}`;
  if (i.type === 'service') return `/services/${i.service_id}`;
  if (i.type === 'tool') return i.target ? `/servers/${i.target}/database-managers` : '/servers';
  if (i.type === 'move-app') return `/settings/import?move=${i.target}&part=apps`;
  if (i.type === 'mail-import') return `/mail/import/${i.target}`;
  if (i.type === 'mail') return i.kind === 'backup' || i.kind === 'restore' ? '/mail/backups' : `/mail/${i.target}`;
  if (['move-prepare', 'move-copy', 'move-switch'].includes(i.kind) && i.target) return `/settings/import?move=${i.target}`;
  if (['docker-cleanup', 'disk-analysis', 'disk-clean'].includes(i.kind)) return i.target ? `/servers/${i.target}/${i.kind === 'docker-cleanup' ? 'disk-cleanup' : 'disk'}` : '/servers';
  const e = i.environment_id ? `/environments/${i.environment_id}` : null;
  if (!e) return i.kind === 'platform-backup' ? '/backups/platform' : i.kind === 'backup-integrity' ? '/backups/tests' : i.kind === 'backup-delete' ? '/backups' : i.kind === 'scan-server' ? '/security/antivirus' : '/security';
  switch (i.kind) {
    case 'deploy': return i.deployment_id ? `${e}/deployments/${i.deployment_id}` : `${e}/deployments`;
    case 'backup': case 'restore': case 'restore-path': case 'restore-revert': case 'backup-verify': return `${e}/backups`;
    case 'scan': case 'security-fix': return `${e}/security`;
    case 'wp-update': case 'app-install': return `${e}/wordpress`;
    case 'import': return `${e}/import`;
    case 'db-import': return `${e}/database/import`;
    default: return e;
  }
}

/** 1.2.0 → v1.2.0 (release); src-<commit> as it is. */
export const releaseName = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? `v${v}` : v);

const hhmm = (d: string | null) => (d ? new Date(d).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '');

/** Why a queued operation has not started, when it can be told. */
const waitReason = (i: ActivityItem, held?: boolean) => (i.status !== 'queued' || i.type !== 'operation' ? null
  : held ? t('Starts as soon as Navirack has restarted')
    : i.busy_until ? t('Waits for the server to be less busy, until {time} at the latest', { time: hhmm(i.busy_until) }) : null);

export function useActivity() {
  return useQuery<{ active: ActivityItem[]; recent: ActivityItem[]; held?: boolean }>({
    queryKey: ['activity'], queryFn: () => get('/activity'), retry: false,
    refetchInterval: (q) => ((q.state.data?.active.length ?? 0) > 0 ? 3000 : 30_000),
  });
}

export function ActivityIndicator({ compact = false }: { compact?: boolean }) {
  const q = useActivity();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const active = q.data?.active ?? [];
  const recent = q.data?.recent ?? [];
  const n = active.length;
  const panel = active.find((i) => i.type === 'panel');
  // The update of the panel is said by its name: it concerns the whole server, and the panel restarts at its end.
  // Work that is alone is said by its name too, with where it is at.
  const named = panel ?? (n === 1 ? active[0] : undefined);
  const at = !named?.progress ? '' : named.progress.total ? `${Math.min(named.progress.done! + 1, named.progress.total)}/${named.progress.total}` : named.progress.percent !== null ? `${named.progress.percent} %` : '';
  const label = named ? (n > 2 ? t('{name} and {n} others', { name: activityLabel(named), n: n - 1 }) : n > 1 ? t('{name} and 1 other', { name: activityLabel(named) }) : activityLabel(named)) : n ? t('{n} in progress', { n }) : '';
  const failedRecently = recent.some((r) => r.status === 'failed');
  const btn = compact
    ? `relative rounded-md p-1.5 text-shell-muted hover:bg-white/10 hover:text-shell-ink`
    : `inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm transition-colors duration-150 ${n ? 'bg-brand-50 font-semibold text-brand-800 ring-1 ring-brand-200 hover:bg-brand-100' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'}`;
  return (
    <div ref={box} className="relative">
      <button type="button" className={`${btn} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500`} aria-haspopup="dialog" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen((o) => !o)} aria-label={named ? t('{name}, in progress', { name: label }) : label || t('Recent activity')}>
        {n ? <Loader2 aria-hidden className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <History aria-hidden className={compact ? 'h-5 w-5' : 'h-4 w-4'} />}
        {!compact && <span>{label || t('Activity')}</span>}
        {!compact && at && <span className="tabular-nums">{at}</span>}
        {compact && n > 0 && <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-brand-600 px-1 text-[10px] font-semibold text-brand-ink">{n}</span>}
        {!n && failedRecently && <span aria-hidden className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-red-600" />}
      </button>
      {open && (
        <div id={id} role="dialog" aria-label={t('Activity')}
          className="fixed inset-x-3 top-14 z-50 origin-top animate-[nv-pop_160ms_cubic-bezier(0.23,1,0.32,1)] overflow-hidden rounded-xl bg-surface text-stone-900 shadow-pop ring-1 ring-stone-200 motion-reduce:animate-none sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-96 sm:origin-top-right">
          <div className="max-h-[min(30rem,calc(100vh-6rem))] overflow-y-auto">
            <Section title={t('In progress')}>
              {active.length === 0 && <li className="px-4 py-3 text-sm text-stone-500">{t('Nothing under way.')}</li>}
              {active.map((i) => <Row key={i.key} i={i} held={q.data?.held} onGo={() => setOpen(false)} />)}
            </Section>
            {recent.length > 0 && <Section title={t('Finished recently')}>{recent.map((i) => <Row key={i.key} i={i} onGo={() => setOpen(false)} />)}</Section>}
          </div>
        </div>
      )}
    </div>
  );
}

const elapsed = (from: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(from).getTime()) / 1000));
  return s < 60 ? t('{n} s', { n: s }) : s < 3600 ? t('{n} min', { n: Math.floor(s / 60) }) : t('{h} h {m} min', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) });
};

/** On the pages of a site: what is under way on it, where it is at, and the way to follow it. */
export function SiteWork({ envId }: { envId: number }) {
  const { pathname } = useLocation();
  // A deploy and an import are followed step by step on their own page, which does not tell why it has not started yet.
  const activity = useActivity().data;
  const work = (activity?.active ?? []).filter((i) => i.environment_id === envId && i.type === 'operation' && !(['deploy', 'import', 'db-import'].includes(i.kind) && pathname.startsWith(activityHref(i)) && !(i.status === 'queued' && activity?.held)));
  // The time elapsed moves on even when the answers of the server do not change.
  const [, tick] = useState(0);
  const running = work.some((i) => i.status === 'running');
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick((n) => n + 1), 5000);
    return () => clearInterval(timer);
  }, [running]);
  if (!work.length) return null;
  return (
    <section aria-label={t('In progress')} className="card mb-4 divide-y divide-stone-100">
      {work.map((i) => (
        <div key={i.key} className="p-4">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            {i.status === 'running' ? <Loader2 aria-hidden className="h-4 w-4 animate-spin text-brand-700 motion-reduce:animate-none" /> : <Clock aria-hidden className="h-4 w-4 text-stone-500" />}
            <span className="font-semibold">{activityLabel(i)}</span>
            <span className="text-stone-500">{i.status === 'running' && i.started_at ? t('for {time}', { time: elapsed(i.started_at) }) : waitReason(i, activity?.held) ?? t('Waiting for its turn')}</span>
            {pathname !== activityHref(i) && <Link to={activityHref(i)} className="ml-auto rounded-sm text-brand-700 hover:underline">{t('Follow the progress')}</Link>}
          </div>
          {i.status === 'running' && i.progress && <ProgressLine p={i.progress} className="mt-2" />}
        </div>
      ))}
      <p className="px-4 py-2 text-xs text-stone-500">{t('You can leave this page: the work goes on, and the top bar leads back here.')}</p>
    </section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="sticky top-0 z-10 border-b border-stone-100 bg-stone-50 px-4 py-1.5 text-xs font-semibold text-stone-500">{title}</h3>
      <ul className="divide-y divide-stone-100">{children}</ul>
    </section>
  );
}

function Row({ i, held, onGo }: { i: ActivityItem; held?: boolean; onGo: () => void }) {
  const where = [i.site_name, i.environment_name].filter(Boolean).join(' · ') || [i.type === 'tool' ? null : i.type === 'panel' && i.subject ? releaseName(i.subject) : i.subject, i.client_name].filter(Boolean).join(' · ');
  const state = {
    running: [t('In progress'), 'text-amber-700', Loader2],
    queued: [t('Waiting'), 'text-stone-500', Clock],
    succeeded: [t('Succeeded'), 'text-emerald-700', CheckCircle2],
    failed: [t('Failed'), 'text-red-700', XCircle],
    cancelled: [t('Cancelled'), 'text-stone-500', XCircle],
  }[i.status] as [string, string, typeof Clock];
  const [label, tone, Icon] = state;
  const when = i.finished_at ? t('Ended at {time}', { time: hhmm(i.finished_at) }) : i.started_at ? t('Started at {time}', { time: hhmm(i.started_at) }) : t('Requested at {time}', { time: hhmm(i.created_at) });
  return (
    <li>
      <Link to={activityHref(i)} onClick={onGo} className="flex items-start gap-3 px-4 py-2.5 transition-colors duration-150 hover:bg-stone-50 focus-visible:bg-stone-50 focus-visible:outline-none">
        <Icon aria-hidden className={`mt-0.5 h-4 w-4 shrink-0 ${tone} ${i.status === 'running' ? 'animate-spin motion-reduce:animate-none' : ''}`} />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium leading-snug">{activityLabel(i)}</span>
          {where && <span className="block truncate text-xs text-stone-500">{where}</span>}
          <span className="mt-0.5 block text-xs"><span className={`font-semibold ${tone}`}>{label}</span><span className="text-stone-500"> · {when}</span></span>
          {i.status === 'running' && i.progress && <ProgressLine p={i.progress} className="mt-1.5" />}
          {waitReason(i, held) && <span className="mt-0.5 block text-xs text-stone-600">{waitReason(i, held)}</span>}
          {i.status === 'failed' && i.error && <span className="mt-0.5 block line-clamp-2 text-xs text-red-700">{i.error}</span>}
        </span>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-stone-300" />
      </Link>
    </li>
  );
}
