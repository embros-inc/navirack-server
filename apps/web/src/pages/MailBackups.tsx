/**
 * Backups of the mailboxes, apart from those of the sites: list by customer (/mail/backups), one mailbox with its
 * messages and the restore (/mail/backups/:id), settings of the platform (/mail/backups/settings, staff).
 */
import { useDeferredValue, useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { CalendarClock, ChevronRight, CircleAlert, CircleCheck, Folder, Inbox, MailSearch, Paperclip, RotateCcw, Save, Search, SlidersHorizontal, UserX } from 'lucide-react';
import { api, get, post, queryClient, erases } from '../api';
import { DeleteBackupsDialog } from '../components/DeleteBackupsDialog';
import { HourGrid, localHour } from '../components/HourGrid';
import { SectionTabs } from '../components/SectionTabs';
import { Empty, ErrorBox, fmtBytes, fmtDate, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';
import { t } from '../i18n';
import { isStaff, useMe } from '../me';

interface Job { id: number; kind: 'backup' | 'restore'; status: string; progress: any; report?: any; error?: string | null; created_at?: string; finished_at?: string | null; by?: string | null }
interface Box {
  mailbox_id: number | null; archive_id: number | null; address: string; client_id: number; client: string; client_status: string; deleted_at: string | null;
  backups: number; last_ok_at: string | null; messages: number | null; size_bytes: number | null; last_status: string | null; last_error: string | null; job: Job | null;
}
interface List { policy: { enabled: boolean; hours: number[]; deletedKeepDays: number }; mailboxes: Box[] }

const refresh = () => ['mail-backups', 'mail-archive', 'mail-archive-messages', 'mail-backup-settings'].forEach((k) => queryClient.invalidateQueries({ queryKey: [k] }));
const day = (d: string) => new Date(d).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
const hoursText = (h: number[]) => h.map(localHour).join(', ');
const count = (n: number) => n.toLocaleString('fr-FR');

/** Tabs of the e-mail section, shared by its list pages. */
export function MailTabs({ active }: { active: 'domains' | 'backups' | 'settings' }) {
  const me = useMe();
  return <SectionTabs active={active} tabs={[
    { key: 'domains', label: t('Domains and mailboxes'), to: '/mail', icon: Inbox },
    { key: 'backups', label: t('Mail backups'), to: '/mail/backups', icon: MailSearch },
    ...(isStaff(me) ? [{ key: 'settings', label: t('Backup settings'), to: '/mail/backups/settings', icon: SlidersHorizontal }] : []),
  ]} />;
}

function progressText(j: Job): string {
  const p = j.progress ?? {};
  if (j.status === 'queued') return j.kind === 'backup' ? t('Backup waiting') : t('Restore waiting');
  if (p.step === 'wait') return t('Waiting for the mail server');
  if (p.step === 'store') return t('Sending to the destination');
  if (p.step === 'fetch') return t('Reading the backup');
  const n = Number(p.messages ?? 0) + (j.kind === 'restore' ? Number(p.skipped ?? 0) : 0);
  if (p.messages_total) return j.kind === 'backup' ? t('Saving: {n} of {total} new messages', { n: count(n), total: count(p.messages_total) }) : t('Restoring: {n} of {total} messages', { n: count(n), total: count(p.messages_total) });
  return j.kind === 'backup' ? t('Backup in progress') : t('Restore in progress');
}

// ---------------------------------------------------------------- list
export function MailBackupsPage() {
  const me = useMe();
  const staff = isStaff(me);
  const q = useQuery<List>({ queryKey: ['mail-backups'], queryFn: () => get('/mail/backups'), refetchInterval: (x) => (x.state.data?.mailboxes.some((m) => m.job) ? 3000 : 60_000) });
  const [find, setFind] = useState('');
  const words = useDeferredValue(find.trim().toLowerCase());
  const groups = new Map<number, Box[]>();
  for (const m of q.data?.mailboxes ?? []) if (!words || m.address.includes(words) || m.client.toLowerCase().includes(words)) groups.set(m.client_id, [...(groups.get(m.client_id) ?? []), m]);
  return (
    <>
      <PageHeader title={t('Mail')} subtitle={t('Find and bring back a message, a folder or a whole mailbox.')} />
      <MailTabs active="backups" />
      {!q.data ? <Loading error={q.error} /> : (
        <>
          <p className={`mb-4 flex items-start gap-2 text-sm ${q.data.policy.enabled ? 'text-stone-600' : 'rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900'}`} role={q.data.policy.enabled ? undefined : 'status'}>
            {q.data.policy.enabled ? <CalendarClock aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-brand-700" /> : <CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />}
            <span>{q.data.policy.enabled ? t('Every mailbox is saved by itself, apart from the sites. A deleted mailbox can be brought back for {n} days.', { n: q.data.policy.deletedKeepDays })
              : t('The automatic backups of the mailboxes are off. Backups by hand still work.')}</span>
          </p>
          {q.data.mailboxes.length > 8 && (
            <div className="relative mb-4 max-w-sm">
              <Search aria-hidden className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-stone-400" />
              <input type="search" className="input pl-8" aria-label={t('Find a mailbox')} placeholder={staff ? t('Address or customer') : t('Address')} value={find} onChange={(e) => setFind(e.target.value)} />
            </div>
          )}
          {q.data.mailboxes.length === 0 ? <Empty>{t('No mailbox yet. As soon as one exists, its backups appear here.')}</Empty>
            : groups.size === 0 ? <Empty>{t('No mailbox matches.')}</Empty>
              : [...groups].map(([id, list]) => <ClientGroup key={id} clientId={id} boxes={list} named={staff} />)}
        </>
      )}
    </>
  );
}

function ClientGroup({ clientId, boxes, named }: { clientId: number; boxes: Box[]; named: boolean }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<'hours' | 'restore' | null>(null);
  const save = useMutation<any, Error, object>({ mutationFn: (b) => post('/mail/backups', b), onSuccess: (r) => { toast(t('{n} backup(s) started', { n: r.queued })); refresh(); }, onError: (e) => toast(e.message, 'error') });
  const live = boxes.filter((b) => b.mailbox_id);
  const active = boxes[0].client_status === 'active';
  return (
    <section className="mb-6" aria-label={named ? boxes[0].client : t('Mailboxes')}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{named ? <Link className="hover:underline" to={`/clients/${clientId}`}>{boxes[0].client}</Link> : t('Mailboxes')}</h2>
        <div className="flex flex-wrap gap-1.5">
          <button className="btn-ghost" onClick={() => setDialog('hours')}><CalendarClock className="h-4 w-4" />{t('Hours')}</button>
          {boxes.some((b) => b.backups > 0) && <button className="btn-ghost" disabled={!active} onClick={() => setDialog('restore')}><RotateCcw className="h-4 w-4" />{t('Restore all')}</button>}
          {live.length > 0 && <button className="btn-ghost" disabled={!active || save.isPending} onClick={() => save.mutate({ client_id: clientId })}><Save className="h-4 w-4" />{t('Back up all now')}</button>}
        </div>
      </div>
      <ul className="card divide-y divide-stone-100">{boxes.map((b) => <BoxRow key={b.mailbox_id ? `m${b.mailbox_id}` : `a${b.archive_id}`} box={b} />)}</ul>
      {dialog === 'hours' && <HoursDialog clientId={clientId} onClose={() => setDialog(null)} />}
      {dialog === 'restore' && <ClientRestoreDialog clientId={clientId} name={named ? boxes[0].client : null} boxes={boxes} onClose={() => setDialog(null)} />}
    </section>
  );
}

function BoxRow({ box: b }: { box: Box }) {
  const failed = b.last_status === 'failed';
  const inner = (
    <>
      {b.deleted_at ? <UserX aria-hidden className="h-4 w-4 shrink-0 text-stone-400" /> : failed || !b.last_ok_at ? <CircleAlert aria-hidden className="h-4 w-4 shrink-0 text-amber-600" /> : <CircleCheck aria-hidden className="h-4 w-4 shrink-0 text-emerald-700" />}
      <span className="grid min-w-0 flex-1 gap-x-4 gap-y-0.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <span className="min-w-0"><span className="block break-all font-medium">{b.address}</span>{b.deleted_at && <span className="block text-xs text-stone-500">{t('Deleted mailbox, can still be brought back')}</span>}</span>
        <span className="min-w-0 text-sm">
          {b.job ? <span className="text-brand-700" role="status">{progressText(b.job)}</span>
            : b.last_ok_at ? <span>{t('Saved {date}', { date: day(b.last_ok_at) })}</span> : <span className="text-amber-800">{t('Never saved yet')}</span>}
          <span className="block text-xs text-stone-500">{failed && !b.job ? <span className="text-red-700">{t('The latest attempt failed: {error}', { error: b.last_error ?? '' })}</span>
            : b.messages !== null ? `${t('{n} message(s)', { n: count(b.messages) })} · ${fmtBytes(b.size_bytes)} · ${t('{n} backup(s) kept', { n: b.backups })}` : t('The first backup runs at the next scheduled hour.')}</span>
        </span>
      </span>
      {b.archive_id && <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-stone-300 transition-colors duration-150 group-hover:text-stone-600" />}
    </>
  );
  return <li>{b.archive_id
    ? <Link to={`/mail/backups/${b.archive_id}`} className="group flex items-center gap-3 px-4 py-3 text-sm hover:bg-stone-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500">{inner}</Link>
    : <div className="flex items-center gap-3 px-4 py-3 text-sm">{inner}</div>}</li>;
}

function Choice({ checked, onChange, name, title, children }: { checked: boolean; onChange: () => void; name: string; title: string; children?: ReactNode }) {
  return (
    <label className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 ${checked ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>
      <input type="radio" className="mt-0.5" name={name} checked={checked} onChange={onChange} />
      <span className="min-w-0"><span className="font-medium">{title}</span>{children && <span className="block text-xs text-stone-600">{children}</span>}</span>
    </label>
  );
}

function Actions({ onClose, pending, label, disabled }: { onClose: () => void; pending: boolean; label: string; disabled?: boolean }) {
  return <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button><button className="btn-primary" disabled={pending || disabled}>{label}</button></div>;
}

function HoursDialog({ clientId, onClose }: { clientId: number; onClose: () => void }) {
  const toast = useToast();
  const q = useQuery<any>({ queryKey: ['mail-backup-settings', clientId], queryFn: () => get(`/mail/clients/${clientId}/backup-settings`) });
  const [f, setF] = useState<{ mode: string; hours: number[] } | null>(null);
  const v = f ?? (q.data ? { mode: q.data.mode, hours: q.data.hours.length ? q.data.hours : q.data.default_hours } : null);
  const save = useMutation({ mutationFn: () => api('PUT', `/mail/clients/${clientId}/backup-settings`, v!.mode === 'custom' ? v : { mode: v!.mode }), onSuccess: () => { toast(t('Backup hours saved')); refresh(); onClose(); } });
  return (
    <Modal open onClose={onClose} title={t('Hours of the mail backups')}>
      {!v ? <Loading error={q.error} /> : (
        <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          {!q.data.active && <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">{t('The automatic backups are off for the whole platform: these hours apply once they are on again.')}</p>}
          <fieldset disabled={!q.data.may_change} className="space-y-2">
            <legend className="sr-only">{t('Hours')}</legend>
            <Choice name="mail-hours" checked={v.mode === 'default'} onChange={() => setF({ ...v, mode: 'default' })} title={t('Platform hours')}>{hoursText(q.data.default_hours)}</Choice>
            <Choice name="mail-hours" checked={v.mode === 'custom'} onChange={() => setF({ ...v, mode: 'custom' })} title={t('Own hours')}>{v.mode === 'custom' ? hoursText(v.hours) : null}</Choice>
            {v.mode === 'custom' && <HourGrid hours={v.hours} disabled={!q.data.may_change} onChange={(hours) => setF({ ...v, hours })} />}
            <Choice name="mail-hours" checked={v.mode === 'off'} onChange={() => setF({ ...v, mode: 'off' })} title={t('No automatic backup')}>{t('Backups already made stay available, and backups by hand still work.')}</Choice>
          </fieldset>
          <ErrorBox error={save.error} />
          {q.data.may_change ? <Actions onClose={onClose} pending={save.isPending} label={t('Save')} disabled={!f} /> : <p className="text-xs text-stone-500">{t('Your host manages these hours.')}</p>}
        </form>
      )}
    </Modal>
  );
}

function IntoChoice({ value, onChange }: { value: string; onChange: (v: 'original' | 'separate') => void }) {
  return (
    <fieldset className="space-y-2">
      <legend className="label">{t('Where to put the messages')}</legend>
      <Choice name="mail-into" checked={value === 'original'} onChange={() => onChange('original')} title={t('In their own folders')}>{t('Messages already there are skipped. Nothing is replaced or deleted.')}</Choice>
      <Choice name="mail-into" checked={value === 'separate'} onChange={() => onChange('separate')} title={t('In a new, separate folder')}>{t('A “Restored” folder with today\'s date, to sort them yourself.')}</Choice>
    </fieldset>
  );
}

function ClientRestoreDialog({ clientId, name, boxes, onClose }: { clientId: number; name: string | null; boxes: Box[]; onClose: () => void }) {
  const toast = useToast();
  const gone = boxes.filter((b) => b.deleted_at).length;
  const [f, setF] = useState({ at: '', into: 'original' as 'original' | 'separate', deleted: false });
  const run = useMutation<any>({
    mutationFn: () => post(`/mail/clients/${clientId}/restore`, { into: f.into, deleted: f.deleted, ...(f.at ? { at: new Date(f.at).toISOString() } : {}) }),
    onSuccess: (r) => { toast(t('Restore started for {n} mailbox(es)', { n: r.started.length })); r.refused.forEach((x: any) => toast(`${x.address} : ${x.reason}`, 'error')); refresh(); onClose(); },
  });
  return (
    <Modal open onClose={onClose} title={name ? t('Restore the mailboxes of {name}', { name }) : t('Restore all the mailboxes')}>
      <form className="space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); run.mutate(); }}>
        <div><label className="label" htmlFor="mr-at">{t('As they were on')}</label>
          <input id="mr-at" type="datetime-local" className="input max-w-xs" value={f.at} onChange={(e) => setF({ ...f, at: e.target.value })} />
          <p className="mt-1 text-xs text-stone-500">{t('Leave empty for the latest backup of each mailbox.')}</p></div>
        <IntoChoice value={f.into} onChange={(into) => setF({ ...f, into })} />
        {gone > 0 && <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={f.deleted} onChange={(e) => setF({ ...f, deleted: e.target.checked })} /><span>{t('Also bring back the {n} deleted mailbox(es), with their password', { n: gone })}</span></label>}
        <ErrorBox error={run.error} />
        <Actions onClose={onClose} pending={run.isPending} label={t('Start the restore')} />
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- one mailbox
interface Archive {
  id: number; address: string; client: string; client_id: number; mailbox_id: number | null; deleted_at: string | null; deleted_until: string | null;
  backups: { id: number; kind: string; status: string; messages: number; size_bytes: number; added_bytes: number | null; unread: number; error: string | null; created_at: string; finished_at: string | null; folders: { path: string; messages: number }[]; by: string | null; destination: string | null }[];
  jobs: Job[]; targets: { id: number; address: string }[];
}
interface Message { id: number; folder: string; subject: string; sender: string; recipients: string; size_bytes: number; received_at: string; attachments: boolean; seen: boolean; missing: boolean }

export function MailArchivePage() {
  const id = Number(useParams().id);
  const me = useMe();
  const toast = useToast();
  const q = useQuery<Archive>({ queryKey: ['mail-archive', id], queryFn: () => get(`/mail/archives/${id}`), refetchInterval: (x) => (x.state.data?.jobs.some((j) => j.status === 'queued' || j.status === 'running') ? 2000 : false) });
  const running = q.data?.jobs.some((j) => j.status === 'queued' || j.status === 'running') ?? false;
  useEffect(() => { if (!running) queryClient.invalidateQueries({ queryKey: ['mail-archive-messages', id] }); }, [running, id]);
  const [picked, setPicked] = useState<number | 'all' | null>(null);
  const [folder, setFolder] = useState('');
  const [find, setFind] = useState('');
  const text = useDeferredValue(find.trim());
  const [missing, setMissing] = useState(false);
  const [offset, setOffset] = useState(0);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const [restore, setRestore] = useState<'items' | 'folder' | 'all' | null>(null);
  const good = (q.data?.backups ?? []).filter((b) => b.status === 'succeeded');
  // The search covers every backup; browsing starts with the latest one.
  const backup = picked === 'all' ? null : good.find((b) => b.id === picked) ?? good[0] ?? null;
  const params = new URLSearchParams({ offset: String(offset), missing: missing ? '1' : '0', ...(backup ? { backup_id: String(backup.id) } : {}), ...(folder ? { folder } : {}), ...(text ? { q: text } : {}) });
  const list = useQuery<{ total: number; page: number; messages: Message[] }>({ queryKey: ['mail-archive-messages', id, params.toString()], queryFn: () => get(`/mail/archives/${id}/messages?${params}`), enabled: good.length > 0, placeholderData: keepPreviousData });
  const save = useMutation({ mutationFn: () => post('/mail/backups', { mailbox_id: q.data!.mailbox_id }), onSuccess: () => { toast(t('Backup started')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const a = q.data;
  const reset = (f: () => void) => { f(); setOffset(0); };
  const folders = backup ? backup.folders : [...new Map(good.flatMap((b) => b.folders).map((f) => [f.path, f])).values()].sort((x, y) => x.path.localeCompare(y.path));
  const messages = list.data?.messages ?? [];
  const allHere = messages.length > 0 && messages.every((m) => chosen.has(m.id));
  const toggle = (ids: number[], on: boolean) => setChosen((s) => { const n = new Set(s); ids.forEach((i) => (on ? n.add(i) : n.delete(i))); return n; });
  const failed = a.backups[0]?.status === 'failed' ? a.backups[0] : null;
  return (
    <>
      <div className="mb-1 text-sm text-stone-500"><Link to="/mail/backups" className="hover:underline">{t('Mail backups')}</Link> /{isStaff(me) && <> <Link to={`/clients/${a.client_id}`} className="hover:underline">{a.client}</Link> /</>}</div>
      <PageHeader title={<span className="break-all">{a.address}</span>}
        subtitle={good[0] ? t('Saved {date}, {n} backup(s) kept', { date: day(good[0].finished_at!), n: good.length }) : t('Never saved yet')}
        actions={<>
          {a.mailbox_id && <button className="btn-ghost" disabled={running || save.isPending} onClick={() => save.mutate()}><Save className="h-4 w-4" />{t('Back up now')}</button>}
          {backup && <button className="btn-primary" disabled={running} onClick={() => setRestore('all')}><RotateCcw className="h-4 w-4" />{a.mailbox_id ? t('Restore this whole backup') : t('Bring this mailbox back')}</button>}
        </>} />
      {a.deleted_at && (
        <div role="status" className="mb-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <UserX aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('This mailbox was deleted. It can be brought back with its password, rules and messages until {date}.', { date: day(a.deleted_until!) })}</span>
        </div>
      )}
      {failed && !running && <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{t('The latest attempt failed: {error}', { error: failed.error ?? '' })}</div>}
      <Jobs jobs={a.jobs} />

      {good.length === 0 ? <Empty>{t('No backup yet: use “Back up now”, or wait for the next scheduled hour.')}</Empty> : (
        <section className="card" aria-label={t('Messages')}>
          <div className="grid gap-3 border-b border-stone-100 p-4 md:grid-cols-3">
            <div><label className="label" htmlFor="ma-backup">{t('Backup')}</label>
              <select id="ma-backup" className="input" value={backup?.id ?? 'all'} onChange={(e) => reset(() => { setPicked(e.target.value === 'all' ? 'all' : Number(e.target.value)); setFolder(''); setChosen(new Set()); })}>
                <option value="all">{t('All the backups')}</option>
                {good.map((b) => <option key={b.id} value={b.id}>{day(b.created_at)} · {t('{n} message(s)', { n: count(b.messages) })}{b.kind === 'manual' ? ` · ${t('by hand')}` : ''}</option>)}
              </select></div>
            <div><label className="label" htmlFor="ma-folder">{t('Folder')}</label>
              <select id="ma-folder" className="input" value={folder} onChange={(e) => reset(() => setFolder(e.target.value))}>
                <option value="">{t('All the folders')}</option>
                {folders.map((f) => <option key={f.path} value={f.path}>{folderName(f.path)}{backup ? ` (${count(f.messages)})` : ''}</option>)}
              </select></div>
            <div><label className="label" htmlFor="ma-find">{t('Search')}</label>
              <div className="relative"><Search aria-hidden className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-stone-400" />
                <input id="ma-find" type="search" className="input pl-8" placeholder={t('Subject, sender or recipient')} value={find} onChange={(e) => reset(() => setFind(e.target.value))} /></div></div>
            <label className="flex items-center gap-2 text-sm md:col-span-2"><input type="checkbox" checked={missing} onChange={(e) => reset(() => { setMissing(e.target.checked); if (e.target.checked) setPicked('all'); })} />
              {t('Only the messages that are no longer in the mailbox')}</label>
            {folder && backup && <button className="justify-self-start text-sm font-medium text-brand-700 hover:underline disabled:opacity-50 md:justify-self-end" disabled={running} onClick={() => setRestore('folder')}>{t('Restore this whole folder')}</button>}
          </div>

          <div className="flex min-h-13 flex-wrap items-center justify-between gap-2 border-b border-stone-100 px-4 py-2 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" checked={allHere} disabled={!messages.length} onChange={(e) => toggle(messages.map((m) => m.id), e.target.checked)} />
              <span>{chosen.size ? t('{n} message(s) selected', { n: count(chosen.size) }) : list.data ? t('{n} message(s)', { n: count(list.data.total) }) : t('Loading')}</span></label>
            {chosen.size > 0 && <div className="flex gap-2"><button className="btn-ghost" onClick={() => setChosen(new Set())}>{t('Clear the selection')}</button>
              <button className="btn-primary" disabled={running} onClick={() => setRestore('items')}><RotateCcw className="h-4 w-4" />{t('Restore the selection')}</button></div>}
          </div>
          {list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !list.data ? <div className="p-4"><Loading /></div>
            : messages.length === 0 ? <p className="p-8 text-center text-sm text-stone-500">{missing ? t('No message is missing: everything that was saved is still in the mailbox.') : t('No message matches.')}</p> : (
              <ul className={`divide-y divide-stone-100 ${list.isPlaceholderData ? 'opacity-60' : ''}`}>
                {messages.map((m) => (
                  <li key={m.id}><label className={`flex cursor-pointer items-start gap-3 px-4 py-2.5 text-sm ${chosen.has(m.id) ? 'bg-brand-50' : 'hover:bg-stone-50'}`}>
                    <input type="checkbox" className="mt-1" checked={chosen.has(m.id)} onChange={(e) => toggle([m.id], e.target.checked)} aria-label={t('Select “{subject}”', { subject: m.subject || t('(no subject)') })} />
                    <span className="grid min-w-0 flex-1 gap-x-4 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto]">
                      <span className={`truncate ${m.seen ? 'text-stone-600' : 'font-medium'}`}>{senderName(m.sender) || '—'}</span>
                      <span className="min-w-0"><span className={`block truncate ${m.seen ? '' : 'font-medium'}`}>{m.subject || t('(no subject)')}{m.attachments && <Paperclip aria-label={t('Attachments')} className="ml-1.5 inline h-3.5 w-3.5 text-stone-400" />}</span>
                        <span className="flex flex-wrap items-center gap-x-2 text-xs text-stone-500"><span className="inline-flex min-w-0 items-center gap-1"><Folder aria-hidden className="h-3 w-3 shrink-0" /><span className="truncate">{folderName(m.folder)}</span></span>{m.missing && <span className="font-medium text-amber-800">{t('no longer in the mailbox')}</span>}</span></span>
                      <span className="whitespace-nowrap text-xs tabular-nums text-stone-500 sm:text-right">{day(m.received_at)}</span>
                    </span>
                  </label></li>
                ))}
              </ul>
            )}
          {list.data && list.data.total > list.data.page && (
            <div className="flex items-center justify-between gap-2 border-t border-stone-100 px-4 py-2 text-sm">
              <button className="btn-ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - list.data!.page))}>{t('Previous')}</button>
              <span className="tabular-nums text-stone-500">{t('{from} to {to} of {total}', { from: count(offset + 1), to: count(Math.min(offset + list.data.page, list.data.total)), total: count(list.data.total) })}</span>
              <button className="btn-ghost" disabled={offset + list.data.page >= list.data.total} onClick={() => setOffset(offset + list.data!.page)}>{t('Next')}</button>
            </div>
          )}
        </section>
      )}
      {a.backups.length > 0 && <History backups={a.backups} />}
      {restore && <RestoreDialog archive={a} scope={restore} backup={backup} folder={folder} items={[...chosen]} onClose={() => setRestore(null)} onDone={() => { setChosen(new Set()); setRestore(null); }} />}
    </>
  );
}

const folderName = (path: string) => (path.toUpperCase() === 'INBOX' ? t('Inbox') : path);
const senderName = (s: string) => s.replace(/\s*<[^>]*>\s*$/, '').replace(/^"|"$/g, '') || s;

function Jobs({ jobs }: { jobs: Job[] }) {
  const toast = useToast();
  const cancel = useMutation({ mutationFn: (id: number) => post(`/mail/jobs/${id}/cancel`), onSuccess: () => { toast(t('Task cancelled')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
  // The outcome of the latest restore stays in sight for a day.
  const last = active.length ? null : jobs.find((j) => j.kind === 'restore' && j.finished_at && Date.now() - new Date(j.finished_at).getTime() < 86400_000);
  if (!active.length && !last) return null;
  return (
    <div className="card mb-4 divide-y divide-stone-100" role="status">
      {active.map((j) => {
        const p = j.progress ?? {};
        const pct = p.messages_total ? Math.min(100, Math.round(((Number(p.messages ?? 0) + Number(p.skipped ?? 0)) / p.messages_total) * 100)) : null;
        return (
          <div key={j.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
            <span className="min-w-0 flex-1 basis-60">{progressText(j)}
              {pct !== null && j.status === 'running' && <span className="mt-1.5 block h-1.5 overflow-hidden rounded bg-stone-100" role="progressbar" aria-label={t('Progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><span className="block h-full rounded bg-brand-600" style={{ width: `${pct}%` }} /></span>}
            </span>
            <button className="btn-ghost" disabled={cancel.isPending} onClick={() => cancel.mutate(j.id)}>{t('Cancel')}</button>
          </div>
        );
      })}
      {last && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
          <Status value={last.status} />
          <span className="min-w-0 flex-1 basis-60">
            {last.status === 'failed' ? last.error : last.status === 'cancelled' ? t('Restore cancelled: {n} message(s) had already been put back.', { n: count(Number(last.progress?.messages ?? 0)) })
              : t('Restore finished: {n} message(s) put back, {skipped} already there.', { n: count(Number(last.report?.messages ?? 0)), skipped: count(Number(last.report?.skipped ?? 0)) })}
            {last.report?.errors?.length > 0 && <span className="block text-red-700">{t('{n} message(s) could not be put back: {error}', { n: Number(last.progress?.errors ?? last.report.errors.length), error: last.report.errors[0].error })}</span>}
          </span>
          <span className="text-xs text-stone-500">{fmtDate(last.finished_at)}</span>
        </div>
      )}
    </div>
  );
}

function RestoreDialog({ archive: a, scope, backup, folder, items, onClose, onDone }: { archive: Archive; scope: 'items' | 'folder' | 'all'; backup: Archive['backups'][number] | null; folder: string; items: number[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [into, setInto] = useState<'original' | 'separate'>('original');
  const [target, setTarget] = useState(a.mailbox_id ?? 0);
  const run = useMutation<any>({
    mutationFn: () => post(`/mail/archives/${a.id}/restore`, { into, ...(scope === 'items' ? { items } : { backup_id: backup!.id, ...(scope === 'folder' ? { folder } : {}) }), ...(target && target !== a.mailbox_id ? { target_mailbox_id: target } : {}) }),
    onSuccess: (r) => { toast(r.recreated ? t('{address} is back; its messages are being restored', { address: r.address }) : t('Restore started')); refresh(); onDone(); },
  });
  const others = a.targets.filter((x) => x.id !== a.mailbox_id);
  const what = scope === 'items' ? t('{n} message(s) selected', { n: count(items.length) })
    : scope === 'folder' ? t('Folder {folder}, as it was on {date}', { folder: folderName(folder), date: day(backup!.created_at) })
      : t('The whole mailbox as it was on {date}: {n} message(s)', { date: day(backup!.created_at), n: count(backup!.messages) });
  return (
    <Modal open onClose={onClose} title={a.mailbox_id || target ? t('Restore messages') : t('Bring the mailbox back')}>
      <form className="space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); run.mutate(); }}>
        <p className="font-medium">{what}</p>
        {others.length > 0 && (
          <div><label className="label" htmlFor="rs-target">{t('Restore into')}</label>
            <select id="rs-target" className="input" value={target} onChange={(e) => setTarget(Number(e.target.value))}>
              <option value={a.mailbox_id ?? 0}>{a.mailbox_id ? a.address : t('{address}, created again', { address: a.address })}</option>
              {others.map((x) => <option key={x.id} value={x.id}>{x.address}</option>)}
            </select></div>
        )}
        {!a.mailbox_id && !target && <p className="text-stone-600">{t('The mailbox is created again with the same password, rules and aliases.')}</p>}
        <IntoChoice value={into} onChange={setInto} />
        <ErrorBox error={run.error} />
        <Actions onClose={onClose} pending={run.isPending} label={t('Start the restore')} />
      </form>
    </Modal>
  );
}

function History({ backups }: { backups: Archive['backups'] }) {
  const owner = useMe().role === 'superadmin';
  const [deleting, setDeleting] = useState<number | null>(null);
  return (
    <details className="card mt-6">
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">{t('Backup history')}</summary>
      <div className="overflow-x-auto border-t border-stone-100"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">{t('Date')}</th><th className="th">{t('Status')}</th><th className="th">{t('Messages')}</th><th className="th">{t('Size')}</th><th className="th">{t('Added')}</th><th className="th">{t('Destination')}</th>{owner && <th className="th" />}</tr></thead>
        <tbody>{backups.map((b) => (
          <tr key={b.id}>
            <td className="td whitespace-nowrap">{day(b.created_at)}{b.kind === 'manual' && <span className="block text-xs text-stone-500">{b.by ? t('by {name}', { name: b.by }) : t('by hand')}</span>}</td>
            <td className="td"><Status value={b.status} />{b.unread > 0 && <span className="mt-1 block text-xs text-amber-800">{t('{n} unreadable message(s)', { n: b.unread })}</span>}</td>
            <td className="td tabular-nums">{b.status === 'succeeded' ? count(b.messages) : '—'}</td>
            <td className="td whitespace-nowrap tabular-nums">{b.status === 'succeeded' ? fmtBytes(b.size_bytes) : '—'}</td>
            <td className="td whitespace-nowrap tabular-nums">{fmtBytes(b.added_bytes)}</td>
            <td className="td">{b.destination ?? t('Server disk')}</td>
            {owner && <td className="td text-right">{b.status === 'succeeded' && <button className="btn-ghost text-red-700" onClick={() => setDeleting(b.id)}>{t('Delete')}</button>}</td>}
          </tr>
        ))}</tbody>
      </table></div>
      {deleting !== null && <DeleteBackupsDialog choice={{ mail: [deleting] }} onClose={() => setDeleting(null)} />}
    </details>
  );
}

// ---------------------------------------------------------------- settings of the platform
export function MailBackupSettingsPage() {
  const me = useMe();
  const toast = useToast();
  const owner = me.role === 'superadmin';
  const q = useQuery<any>({ queryKey: ['mail-backup-policy'], queryFn: () => get('/mail/backup-policy') });
  const [f, setF] = useState<any>(null);
  const done = async () => { await queryClient.invalidateQueries({ queryKey: ['mail-backup-policy'] }); setF(null); refresh(); };
  const save = useMutation({ mutationFn: () => api('PUT', '/mail/backup-policy', f), onSuccess: async () => { toast(t('Settings saved')); await done(); } });
  const v = f ?? q.data?.policy;
  const set = (x: object) => setF({ ...v, ...x });
  const num = (key: 'daily' | 'weekly' | 'monthly', label: string, min: number, max: number) => (
    <div><label className="label" htmlFor={`mb-${key}`}>{label}</label><input id={`mb-${key}`} type="number" className="input" min={min} max={max} required disabled={!owner} value={v.rotation[key]} onChange={(e) => set({ rotation: { ...v.rotation, [key]: Number(e.target.value) } })} /></div>
  );
  return (
    <>
      <PageHeader title={t('Mail')} subtitle={t('Backups of the mailboxes: hours, retention and destination.')} />
      <MailTabs active="settings" />
      {!v ? <Loading error={q.error} /> : (
        <form className="space-y-6 text-sm" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          {!q.data.general && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">{t('The general switch of the backups is off: no mailbox is saved by itself.')}{' '}<Link to="/backups" className="font-medium underline">{t('See the switch')}</Link></p>}
          <section className="card space-y-3 p-4" aria-labelledby="mbs-hours">
            <h2 id="mbs-hours" className="font-semibold">{t('Hours')}</h2>
            <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" disabled={!owner} checked={v.enabled} onChange={(e) => set({ enabled: e.target.checked })} /><span>{t('Save every mailbox automatically')}</span></label>
            {v.enabled && <HourGrid hours={v.hours} disabled={!owner} onChange={(hours) => set({ hours })} />}
            <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" disabled={!owner} checked={v.clientsMayChange} onChange={(e) => set({ clientsMayChange: e.target.checked })} /><span>{t('Customers may choose their own hours, or no automatic backup')}</span></label>
          </section>
          <section className="card space-y-3 p-4" aria-labelledby="mbs-keep">
            <h2 id="mbs-keep" className="font-semibold">{t('Retention')}</h2>
            <p className="max-w-prose text-stone-600">{t('The latest backup of each day, week and month is kept. The very latest one of a mailbox never expires.')}</p>
            <div className="grid max-w-xl gap-3 sm:grid-cols-3">{num('daily', t('Days'), 1, 90)}{num('weekly', t('Weeks'), 0, 52)}{num('monthly', t('Months'), 0, 36)}</div>
            <div className="max-w-xl"><label className="label" htmlFor="mb-deleted">{t('Days during which a deleted mailbox can be brought back')}</label>
              <input id="mb-deleted" type="number" className="input max-w-40" min={1} max={365} required disabled={!owner} value={v.deletedKeepDays} onChange={(e) => set({ deletedKeepDays: Number(e.target.value) })} /></div>
          </section>
          <section className="card space-y-3 p-4" aria-labelledby="mbs-target">
            <h2 id="mbs-target" className="font-semibold">{t('Destination')}</h2>
            <label className="label" htmlFor="mb-target">{t('Where the mail backups go')}</label>
            <select id="mb-target" className="input max-w-md" disabled={!owner} value={v.targetId ?? ''} onChange={(e) => set({ targetId: e.target.value ? Number(e.target.value) : null })}>
              <option value="">{t('Default destination ({name})', { name: q.data.targets.find((x: any) => x.is_default)?.name ?? t('Server disk') })}</option>
              {q.data.targets.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <p className="max-w-prose text-xs text-stone-500">{t('A change applies to the next backups; those already made stay where they are. The panel also keeps a compressed copy of each mailbox on the server\'s disk, to save only what is new.')}{' '}<Link className="underline" to="/backups/destinations">{t('Manage the destinations')}</Link></p>
          </section>
          <ErrorBox error={erases(save.error) ? null : save.error} />
          {owner ? (f && <div className="flex gap-2"><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button><button type="button" className="btn-ghost" onClick={() => setF(null)}>{t('Cancel')}</button></div>)
            : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
        </form>
      )}
      {f && erases(save.error) > 0 && <DeleteBackupsDialog choice={{ retention: { kind: 'mail', settings: f } }} onClose={() => save.reset()} onDeleted={() => void done()} />}
    </>
  );
}
