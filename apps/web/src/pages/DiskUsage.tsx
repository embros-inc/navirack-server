import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { ChevronRight, ShieldCheck } from 'lucide-react';
import { get, post, queryClient } from '../api';
import { ErrorBox, fmtBytes, fmtDate, Loading, useToast } from '../components/ui';
import { t } from '../i18n';
import { useMe } from '../me';

interface Line { label: string; detail: string | null; href: string | null; bytes: number }
interface Group { key: string; bytes: number; items: Line[]; more: { count: number; bytes: number } | null }
interface Op { id: number; status: string; error: string | null; result: { freed: number; failed: Record<string, string> } | null; finished_at: string | null }
interface DiskPageData {
  online: boolean; error: string | null; disks: { path: string; total: number; used: number; free: number }[];
  report: { at: string; groups: Group[]; leftover: number; missed: number } | null;
  cleanable: { key: string; bytes: number; count: number }[]; analysis: Op | null; clean: Op | null;
}

/** What each part is and, when there is one, where to make it smaller. */
const GROUPS: Record<string, { label: string; hint: string; to?: string; link?: string }> = {
  sites: { label: t('Files of the sites'), hint: t('Pages, images and extensions of your sites. Delete files from the site itself.') },
  databases: { label: t('Databases'), hint: t('Content of the sites kept in databases: articles, orders, accounts.') },
  mail: { label: t('Mailboxes'), hint: t('Messages and attachments received.'), to: '/mail', link: t('See the mailboxes') },
  apps: { label: t('Applications'), hint: t('Data of the applications of the catalogue.'), to: '/services', link: t('See the applications') },
  backups: { label: t('Backups'), hint: t('Backups kept on this server. Keeping fewer of them, or sending them elsewhere, frees room.'), to: '/backups/settings', link: t('Change how many are kept') },
  images: { label: t('Docker images and builds'), hint: t('The versions of your sites ready to run, with the previous ones kept to go back, and what speeds up the next builds.') },
  logs: { label: t('Logs'), hint: t('What the server, the sites and the applications write down as they run.') },
  navirack: { label: t('Navirack itself'), hint: t('The panel, its database and its working files.') },
  others: { label: t('Other software (Coolify…)'), hint: t('Installed on this server without Navirack. It is only shown: Navirack never deletes it. Manage it from that software.') },
  files: { label: t('Other files'), hint: t('Files placed on the server by hand or by another program. Navirack does not know what they are for and leaves them alone.') },
  system: { label: t('Operating system'), hint: t('Linux and its programs. Needed for the server to work.') },
  rest: { label: t('Not detailed'), hint: t('Room the disk keeps for its own use, files being written, or files that could not be measured.') },
};
const CLEAN: Record<string, { label: string; hint: string }> = {
  'build-cache': { label: t('Build cache'), hint: t('Keeps the steps of past builds. Without it, the next build of each site takes a little longer, once.') },
  images: { label: t('Leftover images'), hint: t('Remains of old builds that no site uses. The previous versions kept to go back stay in place.') },
  'tool-containers': { label: t('Stopped tools'), hint: t('Small tools of Navirack that have finished their work.') },
  packages: { label: t('Downloaded system packages'), hint: t('Installation files of updates already installed.') },
};
/** The groups of the chart. Each keeps its colour, whatever its size. */
const FAMILIES = [
  { label: t('Sites, databases and mail'), color: 'var(--nv-part-1)', groups: ['sites', 'databases', 'mail', 'apps'] },
  { label: t('Docker images and builds'), color: 'var(--nv-part-2)', groups: ['images'] },
  { label: t('Backups'), color: 'var(--nv-part-3)', groups: ['backups'] },
  { label: t('Navirack and logs'), color: 'var(--nv-part-4)', groups: ['navirack', 'logs'] },
  { label: t('System and other software'), color: 'var(--color-stone-400)', groups: ['system', 'others', 'files', 'rest'] },
];
const colorOf = (group: string) => FAMILIES.find((f) => f.groups.includes(group))?.color ?? 'var(--color-stone-400)';
const WORTH = 100 * 1024 * 1024; // under this, an advice is not worth reading
const active = (o: Op | null) => !!o && ['queued', 'running'].includes(o.status);
const percent = (part: number, whole: number) => (whole > 0 ? (100 * part) / whole : 0);
const fmtPct = (n: number) => (n > 0 && n < 1 ? t('less than 1 %') : `${Math.round(n)} %`);

/** What takes the room on the disks of a server, and what can go without losing anything. */
export function DiskUsage({ serverId, canEdit }: { serverId: number; canEdit: boolean }) {
  const toast = useToast();
  const key = ['servers', serverId, 'disk'];
  const q = useQuery<DiskPageData>({
    queryKey: key, queryFn: () => get(`/servers/${serverId}/disk`),
    refetchInterval: (query) => (active(query.state.data?.analysis ?? null) || active(query.state.data?.clean ?? null) ? 3_000 : false),
  });
  const refresh = () => { queryClient.invalidateQueries({ queryKey: key }); queryClient.invalidateQueries({ queryKey: ['activity'] }); };
  const analyse = useMutation({ mutationFn: () => post(`/servers/${serverId}/disk/analysis`), onSuccess: refresh, onError: (e: any) => toast(e.message, 'error') });
  // Says how much was freed once a cleaning seen under way is over.
  const watched = useRef<number | null>(null);
  const clean = q.data?.clean ?? null;
  useEffect(() => {
    if (!clean) return;
    if (active(clean)) watched.current = clean.id;
    else if (watched.current === clean.id) {
      watched.current = null;
      if (clean.status === 'succeeded') toast(t('{size} freed', { size: fmtBytes(clean.result?.freed ?? 0) }));
    }
  }, [clean?.id, clean?.status]);
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  const measuring = active(d.analysis);
  return (
    <>
      <section className="card mb-6 p-4" aria-labelledby="disk-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="disk-title" className="text-sm font-semibold">{t('Disk space')}</h3>
            <p className="text-sm text-stone-600">{measuring ? t('Analysis under way: you can leave this page, it goes on by itself.')
              : d.report ? t('Analysed on {at}', { at: fmtDate(d.report.at) }) : t('Run an analysis to see what takes the room. It does not slow the sites down and takes from a few seconds to several minutes, depending on the number of files.')}</p>
          </div>
          {canEdit && <button type="button" className={d.report ? 'btn-ghost' : 'btn-primary'} disabled={measuring || analyse.isPending || !d.online || !!d.error} onClick={() => analyse.mutate()}>
            {measuring ? t('Analysis under way…') : d.report ? t('Analyse again') : t('Analyse the disk')}</button>}
        </div>
        {d.error && <div className="mt-3"><ErrorBox error={{ message: d.error }} /></div>}
        {d.analysis?.status === 'failed' && <div className="mt-3"><ErrorBox error={{ message: t('The last analysis failed: {error}', { error: d.analysis.error ?? '' }) }} /></div>}
        <div className="mt-4 space-y-4">
          {d.disks.map((x) => {
            const pct = percent(x.used, x.total);
            return (
              <div key={x.path}>
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <p className="font-display text-xl font-semibold tabular-nums">{t('{size} free', { size: fmtBytes(x.free) })}</p>
                  <p className="text-sm tabular-nums text-stone-600">{d.disks.length > 1 && <span className="font-mono text-xs">{x.path} · </span>}{t('{used} used of {total}', { used: fmtBytes(x.used), total: fmtBytes(x.total) })} ({fmtPct(pct)})</p>
                </div>
                <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-stone-100" role="meter" aria-label={t('Disk used')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
                  <div className={`h-full rounded-full ${pct >= 90 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
        {d.report && <Shares groups={d.report.groups} />}
      </section>
      {d.report && <CleanSafely serverId={serverId} canEdit={canEdit && d.online && !d.error} items={d.cleanable} last={d.clean} busy={active(d.clean)} onStarted={refresh} />}
      {d.report && canEdit && <Advice serverId={serverId} report={d.report} />}
      {d.report && <Breakdown report={d.report} />}
    </>
  );
}

function CleanSafely({ serverId, canEdit, items, last, busy, onStarted }: { serverId: number; canEdit: boolean; items: DiskPageData['cleanable']; last: Op | null; busy: boolean; onStarted: () => void }) {
  const toast = useToast();
  const [off, setOff] = useState<string[]>([]);
  const chosen = items.filter((c) => !off.includes(c.key));
  const total = chosen.reduce((n, c) => n + c.bytes, 0);
  const run = useMutation({ mutationFn: () => post(`/servers/${serverId}/disk/clean`, { items: chosen.map((c) => c.key) }), onSuccess: onStarted, onError: (e: any) => toast(e.message, 'error') });
  const failed = !busy && last ? Object.keys(last.result?.failed ?? {}) : [];
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="disk-clean-title">
      <h3 id="disk-clean-title" className="flex items-center gap-1.5 font-semibold"><ShieldCheck aria-hidden className="h-4 w-4 text-emerald-700" />{t('Can be deleted safely')}</h3>
      <p className="mt-0.5 text-stone-600">{t('No site, no database, no message and no backup is touched: all of this is made again by itself when needed.')}</p>
      {items.length === 0 ? <p className="mt-3 text-stone-600">{t('Nothing to delete at the moment.')}</p> : (
        <ul className="mt-3 divide-y divide-stone-100 border-y border-stone-100">
          {items.map((c) => (
            <li key={c.key}>
              <label className="flex items-start gap-3 py-2.5">
                {canEdit && <input type="checkbox" className="mt-0.5" disabled={busy} checked={!off.includes(c.key)} onChange={(e) => setOff(e.target.checked ? off.filter((k) => k !== c.key) : [...off, c.key])} />}
                <span className="min-w-0 flex-1"><span className="font-medium">{CLEAN[c.key]?.label ?? c.key}</span><span className="block text-xs text-stone-500">{CLEAN[c.key]?.hint}</span></span>
                <span className="shrink-0 tabular-nums">{fmtBytes(c.bytes)}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {!busy && last?.status === 'failed' && <div className="mt-3"><ErrorBox error={{ message: t('The last cleaning failed: {error}', { error: last.error ?? '' }) }} /></div>}
      {last?.status === 'succeeded' && failed.length > 0 && <p className="mt-3 text-amber-800">{t('Could not be deleted: {list}. Try again in a few minutes.', { list: failed.map((k) => CLEAN[k]?.label ?? k).join(', ') })}</p>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <Link className="text-brand-700 hover:underline" to={`/servers/${serverId}/disk-cleanup`}>{t('Automatic cleaning and volumes left without a site')}</Link>
        {canEdit && items.length > 0 && <button type="button" className="btn-primary" disabled={busy || run.isPending || !chosen.length} onClick={() => run.mutate()}>{busy ? t('Cleaning…') : t('Free {size}', { size: fmtBytes(total) })}</button>}
      </div>
    </section>
  );
}

/** What only the owner can decide about: Navirack says where the room is and opens the right page, it deletes nothing here. */
function Advice({ serverId, report }: { serverId: number; report: NonNullable<DiskPageData['report']> }) {
  const owner = useMe().role === 'superadmin';
  const group = (key: string) => report.groups.find((g) => g.key === key);
  const site = group('sites')?.items.find((l) => l.href);
  const list = [
    { label: t('Volumes left without a site'), hint: t('Files of sites that were deleted. Check them, then delete them one by one.'), bytes: report.leftover, to: `/servers/${serverId}/disk-cleanup`, link: t('Check them') },
    { label: t('Backups kept on this server'), hint: t('Delete the ones you no longer need, keep fewer of them, or send them to another place.'), bytes: group('backups')?.bytes ?? 0,
      to: owner ? '/backups/stored' : '/backups/settings', link: owner ? t('Choose the backups to delete') : t('Change how many are kept') },
    { label: t('Largest site: {site}', { site: site?.label ?? '' }), hint: t('Large images, videos and old exports are often what weighs the most.'), bytes: site?.bytes ?? 0, to: site?.href ?? '', link: t('Open the site') },
    { label: t('Mailboxes'), hint: t('Old messages with attachments, trash and junk mail.'), bytes: group('mail')?.bytes ?? 0, to: '/mail', link: t('See the mailboxes') },
  ].filter((a) => a.bytes >= WORTH).sort((a, b) => b.bytes - a.bytes);
  if (!list.length) return null;
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="disk-advice-title">
      <h3 id="disk-advice-title" className="font-semibold">{t('To free more room')}</h3>
      <p className="mt-0.5 text-stone-600">{t('This is up to you: nothing here is deleted without you choosing it.')}</p>
      <ul className="mt-3 divide-y divide-stone-100 border-t border-stone-100">
        {list.map((a) => (
          <li key={a.label} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2.5">
            <span className="min-w-0 flex-1 basis-60"><span className="font-medium">{a.label}</span><span className="block text-xs text-stone-500">{a.hint}</span>
              <Link className="mt-1 inline-block text-brand-700 hover:underline" to={a.to}>{a.link}</Link></span>
            <span className="shrink-0 tabular-nums">{fmtBytes(a.bytes)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The used room in one bar; the legend carries the figures. */
function Shares({ groups }: { groups: Group[] }) {
  const used = groups.reduce((n, g) => n + g.bytes, 0);
  const parts = FAMILIES.map((f) => ({ ...f, bytes: groups.filter((g) => f.groups.includes(g.key)).reduce((n, g) => n + g.bytes, 0) })).filter((p) => p.bytes > 0);
  return (
    <div className="mt-6 text-sm">
      <h4 className="font-semibold">{t('Share of the used room')}</h4>
      <div aria-hidden className="mt-2 flex h-6 gap-0.5 overflow-hidden rounded">
        {parts.map((p) => <span key={p.label} title={`${p.label} · ${fmtBytes(p.bytes)} · ${fmtPct(percent(p.bytes, used))}`} className="block min-w-1" style={{ flex: `${p.bytes} 1 0`, background: p.color }} />)}
      </div>
      <ul className="mt-3 grid gap-x-6 gap-y-1.5 sm:grid-cols-2 xl:grid-cols-3">
        {parts.map((p) => (
          <li key={p.label} className="flex items-baseline gap-2">
            <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: p.color }} />
            <span className="min-w-0 flex-1">{p.label}</span>
            <span className="shrink-0 tabular-nums">{fmtBytes(p.bytes)} <span className="text-xs text-stone-500">· {fmtPct(percent(p.bytes, used))}</span></span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Breakdown({ report }: { report: NonNullable<DiskPageData['report']> }) {
  const used = report.groups.reduce((n, g) => n + g.bytes, 0);
  const largest = report.groups[0]?.bytes ?? 0;
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="disk-parts-title">
      <h3 id="disk-parts-title" className="font-semibold">{t('What takes the room')}</h3>
      <p className="mt-0.5 text-stone-600">{t('From the largest to the smallest. Open a line to see what it is made of.')}</p>
      {report.missed > 0 && <p className="mt-2 text-amber-800">{t('{n} item(s) could not be measured: they are counted in “Not detailed”.', { n: report.missed })}</p>}
      <ul className="mt-3 divide-y divide-stone-100">
        {report.groups.map((g) => {
          const info = GROUPS[g.key] ?? { label: g.key, hint: '' };
          return (
            <li key={g.key}>
              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-3 rounded-md py-2.5 hover:bg-stone-50 focus-visible:outline-2 focus-visible:outline-brand-500 [&::-webkit-details-marker]:hidden">
                  <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-stone-400 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none" />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="font-medium">{info.label}</span>
                      <span className="tabular-nums">{fmtBytes(g.bytes)} <span className="text-xs text-stone-500">· {fmtPct(percent(g.bytes, used))}</span></span>
                    </span>
                    <span aria-hidden className="mt-1.5 block h-2 rounded-r bg-stone-100"><span className="block h-full rounded-r" style={{ background: colorOf(g.key), width: `max(2px, ${percent(g.bytes, largest)}%)` }} /></span>
                  </span>
                </summary>
                <div className="pb-4 pl-7">
                  <p className="text-stone-600">{info.hint}{info.to && <> <Link className="text-brand-700 hover:underline" to={info.to}>{info.link}</Link></>}</p>
                  {g.items.length > 0 && <ul className="mt-2 space-y-1.5">
                    {g.items.map((l, i) => (
                      <li key={i} className="flex items-baseline justify-between gap-4">
                        <span className="min-w-0 break-words">{l.href ? <Link className="text-brand-700 hover:underline" to={l.href}>{l.label}</Link> : l.label}{l.detail && <span className="block break-all text-xs text-stone-500">{l.detail}</span>}</span>
                        <span className="shrink-0 tabular-nums text-stone-700">{fmtBytes(l.bytes)}</span>
                      </li>
                    ))}
                    {g.more && <li className="flex justify-between gap-4 text-stone-500"><span>{t('{n} smaller item(s)', { n: g.more.count })}</span><span className="tabular-nums">{fmtBytes(g.more.bytes)}</span></li>}
                  </ul>}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
