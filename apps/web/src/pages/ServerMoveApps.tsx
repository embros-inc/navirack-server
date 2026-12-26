/** The catalogue applications of another Navirack (Settings > Change of server > an import > Applications): what to bring, and with which sites. */
import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleAlert, Info } from 'lucide-react';
import { get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, ProgressLine, Status, useToast, type WorkProgress } from '../components/ui';
import { DnsLines, type DnsLine } from './ServerMoveDns';
import { t } from '../i18n';

export interface AppItem {
  id: number; status: 'queued' | 'copying' | 'waiting' | 'copied' | 'failed' | 'cancelled' | 'switching' | 'switched'; error: string | null; instance_id: number | null; back: boolean;
  copied_at: string | null; switched_at: string | null; progress: WorkProgress | null;
  report: { volumes?: Record<string, { files: number; bytes: number; unreadable: string[] }>; notes?: string[]; relay?: boolean; dns?: string[]; bare?: string[] };
}
export interface MoveApp {
  id: number; name: string; template_id: string | null; client_id: number | null; scope: string; domain: string | null; disk_mb: number | null; sites: number[];
  blocker: string | null; missing_sites: string[]; domain_taken: boolean; here: number | null; item: AppItem | null;
}
export interface MoveApps { known: boolean; apps: MoveApp[] }

export const appBusy = (i: AppItem | null) => !!i && ['queued', 'copying', 'waiting', 'switching'].includes(i.status);

/** What only works together: the applications of these sites, the other sites of these applications, and so on (numbers of the old server). */
export function tiedTo(apps: MoveApp[], sites: number[], start: number[]): { sites: number[]; apps: number[] } {
  const s = new Set(sites), a = new Set(start);
  for (let size = -1; size !== s.size + a.size;) {
    size = s.size + a.size;
    for (const x of apps) if (a.has(x.id) || x.sites.some((n) => s.has(n))) { a.add(x.id); x.sites.forEach((n) => s.add(n)); }
  }
  return { sites: [...s], apps: [...a] };
}

function Line({ warn, children }: { warn?: boolean; children: React.ReactNode }) {
  const I = warn ? CircleAlert : Info;
  return <p className={`flex items-start gap-2 text-xs ${warn ? 'text-amber-800' : 'text-stone-600'}`}><I aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="min-w-0 break-words">{children}</span></p>;
}

function Dns({ moveId, item }: { moveId: number; item: AppItem }) {
  const q = useQuery<DnsLine[]>({ queryKey: ['server-moves', moveId, 'app-dns', item.id], queryFn: () => get(`/server-moves/${moveId}/apps/${item.id}/dns`), refetchInterval: (x) => (x.state.data?.every((d) => d.status === 'ok') ? false : 60_000) });
  return <DnsLines q={q} report={item.report} />;
}

function Row({ moveId, a, siteName, checked, free, closed, onToggle, onStop, stopping, onSwitch, onBack }: {
  moveId: number; a: MoveApp; siteName: (n: number) => string; checked: boolean; free: boolean; closed: boolean; stopping: boolean;
  onToggle: (on: boolean) => void; onStop: () => void; onSwitch: () => void; onBack: () => void;
}) {
  const i = a.item, id = `move-app-${a.id}`, served = i?.status === 'switched' || i?.status === 'switching';
  const status = i && { queued: 'pending', copying: 'in_progress', waiting: 'pending', copied: 'succeeded', failed: 'failed', cancelled: 'cancelled', switching: 'in_progress', switched: 'active' }[i.status];
  const volumes = Object.values(i?.report.volumes ?? {}), files = volumes.reduce((n, v) => n + v.files, 0), bytes = volumes.reduce((n, v) => n + v.bytes, 0), unreadable = volumes.flatMap((v) => v.unreadable);
  return (
    <li className="flex items-start gap-3 px-5 py-3 text-sm">
      {!closed && <input id={id} type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-brand-600" checked={checked} disabled={!free} onChange={(e) => onToggle(e.target.checked)} />}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor={closed ? undefined : id} className="min-w-0 break-words font-medium">{a.name}</label>
          {status && <Status value={status} />}
        </div>
        <p className="break-words text-xs text-stone-500">{[a.template_id, a.disk_mb ? fmtBytes(a.disk_mb * 1e6) : null, a.domain].filter(Boolean).join(' · ')}</p>
        {a.sites.length > 0 && !served && <Line>{t('Used by {sites}: they go in service together.', { sites: a.sites.map(siteName).join(', ') })}</Line>}
        {a.blocker && !served && <Line warn>{a.blocker}</Line>}
        {!a.blocker && !served && a.missing_sites.length > 0 && <Line warn>{t('Copy first, in the “Sites” tab: {sites}', { sites: a.missing_sites.join(', ') })}</Line>}
        {a.domain_taken && !served && <Line warn>{t('Already used on this server: {names}. The application can be copied, but not put in service with this name.', { names: a.domain! })}</Line>}
        {i?.status === 'copying' && <ProgressLine p={i.progress ?? { step: t('Preparing the application'), percent: null, done: null, total: null }} className="max-w-md pt-1" />}
        {i?.status === 'switching' && <ProgressLine p={i.progress ?? { step: i.back ? t('Giving the application back to the old server') : t('Putting the application in service here'), percent: null, done: null, total: null }} className="max-w-md pt-1" />}
        {i?.status === 'switching' && i.error && <Line warn>{i.error}</Line>}
        {i?.status === 'waiting' && <Line warn>{t('One of the two servers does not answer. The copy tries again by itself and goes on where it stopped.')} {i.error}</Line>}
        {['failed', 'copied', 'switched'].includes(i?.status ?? '') && i!.error && <p role="alert" className="break-words text-xs text-red-700">{i!.error}</p>}
        {i?.status === 'copied' && <p className="text-xs text-stone-600">{t('Copied on {date}', { date: fmtDate(i.copied_at) })}{volumes.length > 0 && ` · ${t('{n} file(s)', { n: files })}`}{bytes >= 1e5 && `, ${fmtBytes(bytes)}`}{' · '}{t('stopped until it is put in service')}</p>}
        {i?.status === 'switched' && <p className="text-xs text-stone-600">{t('In service here since {date}', { date: fmtDate(i.switched_at) })}</p>}
        {i?.status === 'switched' && a.domain && <Dns moveId={moveId} item={i} />}
        {(i?.status === 'copied' || (a.here && !i)) && checked && <Line warn>{t('The copy will be brought up to date: what was changed on it here is replaced by what is on the old server.')}</Line>}
        {i?.report.notes?.map((n) => <Line key={n}>{n}</Line>)}
        {unreadable.length > 0 && <Line warn>{t('Files the old server could not read: {names}', { names: unreadable.slice(0, 5).join(', ') })}</Line>}
        {i && (i.instance_id || appBusy(i)) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
            {i.instance_id && <Link className="text-brand-700 hover:underline" to={`/services/${i.instance_id}`}>{t('Open the application here')}</Link>}
            {i.status === 'copied' && !closed && <button className="font-medium text-brand-700 hover:underline" onClick={onSwitch}>{t('Put in service here')}</button>}
            {i.status === 'switched' && !closed && <button className="text-red-700 hover:underline" onClick={onBack}>{t('Give back to the old server')}</button>}
            {appBusy(i) && i.status !== 'switching' && <button className="text-red-700 hover:underline disabled:opacity-50" disabled={stopping} onClick={onStop}>{t('Stop the copy')}</button>}
          </div>
        )}
      </div>
    </li>
  );
}

export function MoveAppsPart({ moveId, data, clients, siteName, closed, onChange, onSwitch, onBack }: {
  moveId: number; data: MoveApps; clients: { id: number; name: string }[]; siteName: (n: number) => string; closed: boolean; onChange: () => void; onSwitch: (a: MoveApp) => void; onBack: (a: MoveApp) => void;
}) {
  const toast = useToast();
  // What was never brought is ticked at first; only what the person changes is kept here.
  const [choice, setChoice] = useState<Record<number, boolean>>({});
  const done = () => { onChange(); queryClient.invalidateQueries({ queryKey: ['activity'] }); };
  const start = useMutation({ mutationFn: (apps: number[]) => post(`/server-moves/${moveId}/apps`, { apps }), onSuccess: () => { setChoice({}); done(); toast(t('The copy starts. You can leave this page.')); } });
  const stop = useMutation({ mutationFn: (i: AppItem) => post(`/server-moves/${moveId}/apps/${i.id}/stop`), onSuccess: done });
  if (!data.known) return <Empty>{t('The list of this import does not say which applications the old server holds: update the old server if needed, then read the list again.')}</Empty>;
  if (!data.apps.length) return <Empty>{t('This server has no application to take.')}</Empty>;
  const free = (a: MoveApp) => !a.blocker && !a.missing_sites.length && !appBusy(a.item) && a.item?.status !== 'switched';
  const ticked = (a: MoveApp) => free(a) && (choice[a.id] ?? (!a.item && !a.here));
  const chosen = data.apps.filter(ticked);
  const tick = (list: MoveApp[], on: boolean) => setChoice((c) => ({ ...c, ...Object.fromEntries(list.filter(free).map((a) => [a.id, on])) }));
  const groups = [...clients.map((c) => ({ ...c, apps: data.apps.filter((a) => a.client_id === c.id) })), { id: 0, name: t('Shared by the whole server'), apps: data.apps.filter((a) => a.client_id === null) }].filter((g) => g.apps.length);
  const size = chosen.reduce((n, a) => n + (a.disk_mb ?? 0), 0) * 1e6;
  return (
    <div className="space-y-6">
      <section className="card p-5 text-sm text-stone-600" aria-labelledby="apps-how">
        <h2 id="apps-how" className="text-base font-semibold text-stone-900">{t('How the applications come here')}</h2>
        <ol className="mt-2 max-w-prose list-decimal space-y-1.5 pl-5">
          <li>{t('Bring the sites first, then the applications they use. An application keeps its settings, its passwords and all its data.')}</li>
          <li>{t('During the copy it keeps running on the old server. The copy here stays stopped, so that nothing is done twice: it cannot be tried before the switch.')}</li>
          <li>{t('An application and the sites that use it are put in service together. If one of them does not start here, all of them open again on the old server.')}</li>
        </ol>
      </section>
      <section className="card" aria-labelledby="move-apps">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 px-5 py-3">
          <h2 id="move-apps" className="text-base font-semibold">{t('Applications')}</h2>
          {!closed && data.apps.some(free) && (
            <div className="flex gap-4 text-sm"><button className="text-brand-700 hover:underline" onClick={() => tick(data.apps, true)}>{t('Tick all')}</button>
              <button className="text-brand-700 hover:underline" onClick={() => tick(data.apps, false)}>{t('Untick all')}</button></div>
          )}
        </div>
        {groups.map((g) => (
          <div key={g.id} role="group" aria-label={g.name} className="border-b border-stone-100 last:border-b-0">
            <p className="break-words bg-stone-50 px-5 py-2 text-sm font-semibold">{g.name}</p>
            <ul className="divide-y divide-stone-100">{g.apps.map((a) => (
              <Row key={a.id} moveId={moveId} a={a} siteName={siteName} checked={ticked(a)} free={free(a)} closed={closed} onToggle={(v) => tick([a], v)} onStop={() => stop.mutate(a.item!)} stopping={stop.isPending} onSwitch={() => onSwitch(a)} onBack={() => onBack(a)} />))}</ul>
          </div>
        ))}
        {!closed && (
          <div className="sticky bottom-0 space-y-3 rounded-b-xl border-t border-stone-200 bg-surface px-5 py-3">
            <ErrorBox error={start.error ?? stop.error} />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-stone-600">{chosen.length ? t('{n} application(s) chosen', { n: chosen.length }) + (size ? ` · ${t('about {size}', { size: fmtBytes(size) })}` : '') : t('No application chosen')}</p>
              <button className="btn-primary" disabled={!chosen.length || start.isPending} onClick={() => start.mutate(chosen.map((a) => a.id))}>{t('Copy {n} application(s)', { n: chosen.length })}</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
