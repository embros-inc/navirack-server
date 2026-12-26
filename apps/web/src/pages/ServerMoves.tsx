/**
 * Settings > Change of server: the code that lets another Navirack take the sites of this one (old server), and the
 * import of the sites of another Navirack (new server): what is there, what to take, where each copy is at.
 */
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { ArrowLeft, CircleAlert, ExternalLink, Info, Lock } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Loading, Modal, ProgressLine, Status, useToast, type WorkProgress } from '../components/ui';
import { t } from '../i18n';

// ---------------------------------------------------------------------------------------------------- old server
interface MoveCode { id: number; peer_name: string | null; peer_at: string | null; revoked_at: string | null; expires_at: string; last_used_at: string | null; last_ip: string | null; created_at: string; created_by: string | null; live: boolean }
interface NewCode { id: number; code: string; expires_at: string }
interface Factors { totp: boolean; passkey: boolean; passkeyOptions?: any }

/** Creates a code after the second factor of the person: the first call asks which ones they have. */
function CreateCode({ onCreated }: { onCreated: (c: NewCode) => void }) {
  const [factors, setFactors] = useState<Factors | null>(null);
  const [code, setCode] = useState('');
  const create = useMutation<NewCode, any, 'probe' | 'code' | 'passkey'>({
    mutationFn: async (how) => {
      if (how === 'passkey') return post('/server-moves/codes', { passkey: await startAuthentication({ optionsJSON: factors!.passkeyOptions }) });
      return post('/server-moves/codes', how === 'code' ? { code } : {});
    },
    onSuccess: (c) => { setFactors(null); setCode(''); onCreated(c); },
    onError: (e) => { if (e?.details?.secondFactor) setFactors({ totp: !!e.details.totp, passkey: !!e.details.passkey, passkeyOptions: e.details.passkeyOptions }); },
  });
  // The answer to the first call is the question itself, not an error to show.
  const asking = create.variables === 'probe' && create.error?.details?.secondFactor;
  return (
    <div className="space-y-3">
      {!factors ? (
        <button className="btn-primary" disabled={create.isPending} onClick={() => create.mutate('probe')}>{t('Create a transfer code')}</button>
      ) : (
        <div className="space-y-3 rounded-md bg-stone-50 p-4">
          <p className="text-sm text-stone-700">{t('The code opens every site of this server. Confirm that it is you.')}</p>
          {factors.passkey && browserSupportsWebAuthn() && <button className="btn-primary" disabled={create.isPending} onClick={() => create.mutate('passkey')}>{t('Confirm with my passkey')}</button>}
          {factors.totp && (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); create.mutate('code'); }}>
              <div><label className="label" htmlFor="move-factor">{t('Two-factor code')}</label>
                <input id="move-factor" className="input w-40" inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} /></div>
              <button className="btn-primary" disabled={code.length !== 6 || create.isPending}>{t('Confirm')}</button>
            </form>
          )}
          <button className="btn-ghost" onClick={() => { setFactors(null); setCode(''); create.reset(); }}>{t('Cancel')}</button>
        </div>
      )}
      {!asking && <ErrorBox error={create.error} />}
    </div>
  );
}

function codeState(c: MoveCode): string {
  if (c.revoked_at) return t('Stopped on {date}', { date: fmtDate(c.revoked_at) });
  if (!c.live) return c.peer_name ? t('Expired: not used for a month') : t('Expired: nobody used it within a day');
  if (c.peer_name) return t('Used by {name}, last time on {date}', { name: c.peer_name, date: fmtDate(c.last_used_at) });
  return t('Waiting for the new server, until {date}', { date: fmtDate(c.expires_at) });
}

export function TransferOutSettings() {
  const toast = useToast();
  const q = useQuery<MoveCode[]>({ queryKey: ['move-codes'], queryFn: () => get('/server-moves/codes'), refetchInterval: 15_000 });
  const [created, setCreated] = useState<NewCode | null>(null);
  const [stop, setStop] = useState<MoveCode | null>(null);
  const again = () => queryClient.invalidateQueries({ queryKey: ['move-codes'] });
  const revoke = useMutation({ mutationFn: (id: number) => api('DELETE', `/server-moves/codes/${id}`), onSuccess: (_r, id) => { setStop(null); if (created?.id === id) setCreated(null); again(); toast(t('The code no longer opens anything')); } });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <div className="space-y-6">
      <section className="card p-5" aria-labelledby="move-out">
        <h2 id="move-out" className="text-base font-semibold">{t('Take the sites of this server elsewhere')}</h2>
        <ol className="mb-5 mt-3 list-decimal space-y-1.5 pl-5 text-sm text-stone-700 marker:text-stone-400">
          <li>{t('Create a transfer code here.')}</li>
          <li>{t('On the new server, open Settings, “Change of server”, then “Import from another Navirack”, and paste the code.')}</li>
          <li>{t('Choose there what to take. The sites of this server stay online, and nothing is deleted here.')}</li>
        </ol>
        {created ? (
          <div className="space-y-3">
            <label className="label" htmlFor="move-code">{t('Transfer code, shown only once')}</label>
            <textarea id="move-code" readOnly rows={4} className="input break-all font-mono text-xs" value={created.code} onFocus={(e) => e.currentTarget.select()} />
            <p className="flex items-start gap-2 text-sm text-amber-800"><Lock aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{t('Whoever has this code can copy every site of this server. Paste it on the new server only, never in a message. It must be used within 24 hours.')}</p>
            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" onClick={() => navigator.clipboard.writeText(created.code).then(() => toast(t('Copied')))}>{t('Copy the code')}</button>
              <button className="btn-ghost" onClick={() => setCreated(null)}>{t('Done')}</button>
            </div>
          </div>
        ) : <CreateCode onCreated={(c) => { setCreated(c); again(); }} />}
      </section>

      {q.data.length > 0 && (
        <section className="card" aria-labelledby="move-codes">
          <h2 id="move-codes" className="border-b border-stone-100 px-5 py-3 text-base font-semibold">{t('Codes created')}</h2>
          <ul className="divide-y divide-stone-100">
            {q.data.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                <div className="min-w-0">
                  <p className={c.live ? 'font-medium' : 'text-stone-500'}>{codeState(c)}</p>
                  <p className="text-xs text-stone-500">{t('Created on {date} by {name}', { date: fmtDate(c.created_at), name: c.created_by ?? '?' })}{c.last_ip ? ` · ${t('last address: {ip}', { ip: c.last_ip })}` : ''}</p>
                </div>
                {c.live && <button className="btn-ghost" onClick={() => { revoke.reset(); setStop(c); }}>{t('Stop this code')}</button>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <Modal open={!!stop} onClose={() => setStop(null)} title={t('Stop this code?')}>
        <p className="text-sm text-stone-600">{stop?.peer_name ? t('{name} can no longer read anything here: the copies under way stop. What was already copied stays there.', { name: stop.peer_name }) : t('Nobody can use it any more.')}</p>
        <ErrorBox error={revoke.error} />
        <div className="mt-4 flex justify-end gap-2"><button className="btn-ghost" onClick={() => setStop(null)}>{t('Cancel')}</button>
          <button className="btn-danger" disabled={revoke.isPending} onClick={() => revoke.mutate(stop!.id)}>{t('Stop this code')}</button></div>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- new server
interface MoveSummary { id: number; name: string; created_at: string; closed_at: string | null; items: number; copied: number; failed: number }
interface MoveSite {
  id: number; name: string; environment: string; client_id: number; type: string; database: string | null; services: string[]; domains: string[]; disk_mb: number | null;
  blocker: string | null; taken_domains: string[]; here: number | null;
}
interface MoveItem {
  id: number; remote_env: number; environment_id: number | null; status: 'queued' | 'running' | 'waiting' | 'copied' | 'failed' | 'cancelled'; error: string | null;
  report: { files?: number; bytes?: number; mariadb_bytes?: number; notes?: string[]; unreadable?: string[] }; trial: string | null; copied_at: string | null; progress: WorkProgress | null;
}
interface Move {
  id: number; name: string; version: string; inventory_at: string; closed_at: string | null; others: { mailboxes: number; services: number; team: number };
  clients: { id: number; name: string; private: boolean }[]; sites: MoveSite[]; items: MoveItem[];
}
const underWay = (i?: MoveItem) => !!i && ['queued', 'running', 'waiting'].includes(i.status);

export function TransferInSettings() {
  const [params, setParams] = useSearchParams();
  const id = Number(params.get('move') ?? 0);
  const open = (n: number | null) => setParams(n ? { move: String(n) } : {});
  return id > 0 ? <MovePage key={id} id={id} onBack={() => open(null)} /> : <MoveList onOpen={open} />;
}

function MoveList({ onOpen }: { onOpen: (id: number) => void }) {
  const q = useQuery<MoveSummary[]>({ queryKey: ['server-moves'], queryFn: () => get('/server-moves') });
  const [code, setCode] = useState('');
  const start = useMutation<{ id: number }>({ mutationFn: () => post('/server-moves', { code }), onSuccess: (r) => { queryClient.invalidateQueries({ queryKey: ['server-moves'] }); onOpen(r.id); } });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <div className="space-y-6">
      <section className="card p-5" aria-labelledby="move-in">
        <h2 id="move-in" className="text-base font-semibold">{t('Bring the sites of another server here')}</h2>
        <p className="mt-1 text-sm text-stone-600">{t('On the old server, open Settings, “Change of server”, then “Transfer to another Navirack”, create a code and paste it here. You then see everything it holds before anything is copied.')}</p>
        <form className="mt-4 space-y-3" onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
          <div><label className="label" htmlFor="paste-code">{t('Transfer code')}</label>
            <textarea id="paste-code" className="input break-all font-mono text-xs" rows={4} placeholder="nvk-move-…" autoComplete="off" autoCapitalize="none" spellCheck={false} value={code} onChange={(e) => { setCode(e.target.value); start.reset(); }} required /></div>
          <ErrorBox error={start.error} />
          <button className="btn-primary" disabled={!code.trim() || start.isPending}>{start.isPending ? t('Reading the old server…') : t('See what it holds')}</button>
        </form>
      </section>
      {q.data.length > 0 && (
        <section className="card" aria-labelledby="moves">
          <h2 id="moves" className="border-b border-stone-100 px-5 py-3 text-base font-semibold">{t('Imports')}</h2>
          <ul className="divide-y divide-stone-100">
            {q.data.map((m) => (
              <li key={m.id}>
                <button className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-3 text-left text-sm hover:bg-stone-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500" onClick={() => onOpen(m.id)}>
                  <span className="min-w-0"><span className="block truncate font-medium">{m.name}</span><span className="block text-xs text-stone-500">{t('Opened on {date}', { date: fmtDate(m.created_at) })}{m.closed_at ? ` · ${t('closed')}` : ''}</span></span>
                  <span className="text-stone-600">{m.items ? t('{n} of {total} site(s) copied', { n: m.copied, total: m.items }) : t('Nothing copied yet')}{m.failed > 0 && <span className="text-red-700">{` · ${t('{n} failed', { n: m.failed })}`}</span>}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Note({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warn' }) {
  const I = tone === 'warn' ? CircleAlert : Info;
  return <p className={`flex items-start gap-2 text-xs ${tone === 'warn' ? 'text-amber-800' : 'text-stone-600'}`}><I aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="min-w-0 break-words">{children}</span></p>;
}

function SiteRow({ s, item, checked, onToggle, closed, onCancel, cancelling }: {
  s: MoveSite; item?: MoveItem; checked: boolean; onToggle: (on: boolean) => void; closed: boolean; onCancel: (i: MoveItem) => void; cancelling: boolean;
}) {
  const label = s.environment === 'production' ? s.name : `${s.name} (${s.environment})`;
  const what = [s.type, s.database && t('database'), ...s.services.map((k) => (k === 'redis' ? 'Redis' : k === 'postgresql' ? 'PostgreSQL' : k)), s.disk_mb ? fmtBytes(s.disk_mb * 1e6) : null].filter(Boolean).join(' · ');
  const busy = underWay(item);
  const id = `move-site-${s.id}`;
  return (
    <li className="flex items-start gap-3 px-5 py-3 text-sm">
      {!closed && <input id={id} type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-brand-600" checked={checked} disabled={busy || !!s.blocker} onChange={(e) => onToggle(e.target.checked)} />}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor={closed ? undefined : id} className="min-w-0 break-words font-medium">{label}</label>
          {item && <Status value={{ running: 'in_progress', waiting: 'pending', copied: 'succeeded' }[item.status as string] ?? item.status} />}
        </div>
        <p className="break-words text-xs text-stone-500">{what}{s.domains.length > 0 && ` · ${s.domains.join(', ')}`}</p>
        {s.blocker && <Note tone="warn">{s.blocker}</Note>}
        {s.taken_domains.length > 0 && <Note tone="warn">{t('Already used on this server: {names}. The site can be copied, but not put in service with this name.', { names: s.taken_domains.join(', ') })}</Note>}
        {item?.status === 'running' && <ProgressLine p={item.progress ?? { step: t('Preparing the site'), percent: null, done: null, total: null }} className="max-w-md pt-1" />}
        {item?.status === 'waiting' && <Note tone="warn">{t('One of the two servers does not answer. The copy tries again by itself and goes on where it stopped.')} {item.error}</Note>}
        {item?.status === 'failed' && <p role="alert" className="break-words text-xs text-red-700">{item.error}</p>}
        {item?.status === 'copied' && (
          <p className="text-xs text-stone-600">{t('Copied on {date}', { date: fmtDate(item.copied_at) })}{item.report.files != null && ` · ${t('{n} file(s)', { n: item.report.files })}`}{(item.report.bytes ?? 0) >= 1e5 && `, ${fmtBytes(item.report.bytes)}`}{(item.report.mariadb_bytes ?? 0) >= 1e5 && ` · ${t('database: {size}', { size: fmtBytes(item.report.mariadb_bytes) })}`}</p>
        )}
        {(item?.status === 'copied' || (s.here && !item)) && checked && <Note tone="warn">{t('The copy will be brought up to date: what was changed on it here is replaced by what is on the old server.')}</Note>}
        {item?.report.notes?.map((n) => <Note key={n}>{n}</Note>)}
        {!!item?.report.unreadable?.length && <Note tone="warn">{t('Files the old server could not read: {names}', { names: item.report.unreadable.slice(0, 5).join(', ') })}</Note>}
        {item && (item.environment_id || busy) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
            {item.status === 'copied' && item.trial && <a className="inline-flex items-center gap-1 font-medium text-brand-700 hover:underline" href={`https://${item.trial}`} target="_blank" rel="noreferrer">{t('Check the copy')}<ExternalLink aria-hidden className="h-3.5 w-3.5" /></a>}
            {item.environment_id && <Link className="text-brand-700 hover:underline" to={`/environments/${item.environment_id}`}>{t('Open the site here')}</Link>}
            {busy && <button className="text-red-700 hover:underline disabled:opacity-50" disabled={cancelling} onClick={() => onCancel(item)}>{t('Stop the copy')}</button>}
          </div>
        )}
      </div>
    </li>
  );
}

function MovePage({ id, onBack }: { id: number; onBack: () => void }) {
  const toast = useToast();
  const key = ['server-moves', id];
  const q = useQuery<Move>({ queryKey: key, queryFn: () => get(`/server-moves/${id}`), refetchInterval: (x) => (x.state.data?.items.some(underWay) ? 3000 : false) });
  // What is not here yet is ticked at first; only what the person changes is kept here.
  const [choice, setChoice] = useState<Record<number, boolean>>({});
  const [closing, setClosing] = useState(false);
  const again = () => { queryClient.invalidateQueries({ queryKey: key }); queryClient.invalidateQueries({ queryKey: ['activity'] }); };
  const start = useMutation({ mutationFn: (sites: number[]) => post(`/server-moves/${id}/start`, { sites }), onSuccess: () => { setChoice({}); again(); toast(t('The copy starts. You can leave this page.')); } });
  const refresh = useMutation({ mutationFn: () => post(`/server-moves/${id}/refresh`), onSuccess: () => { again(); toast(t('List up to date')); } });
  const cancel = useMutation({ mutationFn: (i: MoveItem) => post(`/server-moves/${id}/items/${i.id}/cancel`), onSuccess: again });
  const close = useMutation({ mutationFn: () => post(`/server-moves/${id}/close`), onSuccess: () => { setClosing(false); again(); queryClient.invalidateQueries({ queryKey: ['server-moves'] }); } });
  if (!q.data) return <Loading error={q.error} />;
  const m = q.data;
  const closed = !!m.closed_at;
  const itemOf = new Map(m.items.map((i) => [i.remote_env, i]));
  const free = (s: MoveSite) => !s.blocker && !underWay(itemOf.get(s.id));
  // A copy already made, or one the person stopped, is taken again only if they tick it.
  const ticked = (s: MoveSite) => free(s) && (choice[s.id] ?? (!['copied', 'cancelled'].includes(itemOf.get(s.id)?.status ?? '') && !(s.here && !itemOf.has(s.id))));
  const chosen = m.sites.filter(ticked);
  const tick = (sites: MoveSite[], on: boolean) => setChoice((c) => ({ ...c, ...Object.fromEntries(sites.filter(free).map((s) => [s.id, on])) }));
  const size = chosen.reduce((n, s) => n + (s.disk_mb ?? 0), 0) * 1e6;
  const busy = m.items.filter(underWay).length;
  const hidden = m.clients.filter((c) => c.private);
  const groups = m.clients.filter((c) => !c.private).map((c) => ({ ...c, sites: m.sites.filter((s) => s.client_id === c.id) }));
  const empty = groups.filter((g) => !g.sites.length).length;
  // What cannot be taken comes first: the person sees it before starting anything.
  const shown = groups.filter((g) => g.sites.length).sort((a, b) => Number(b.sites.some((s) => s.blocker)) - Number(a.sites.some((s) => s.blocker)));
  const blocked = m.sites.filter((s) => s.blocker).length;
  const left = [
    hidden.length > 0 && t('Private customers, which only they can open: {names}. They must first turn private mode off on the old server.', { names: hidden.map((c) => c.name).join(', ') }),
    m.others.mailboxes > 0 && t('{n} mailbox(es)', { n: m.others.mailboxes }),
    m.others.services > 0 && t('{n} application(s) or database(s) of the catalogue', { n: m.others.services }),
    empty > 0 && t('{n} customer(s) without a site', { n: empty }),
    m.others.team > 0 && t('{n} account(s) of your team', { n: m.others.team }),
  ].filter(Boolean);

  return (
    <div className="space-y-6">
      <button className="inline-flex items-center gap-1.5 text-sm text-stone-600 hover:underline" onClick={onBack}><ArrowLeft aria-hidden className="h-4 w-4" />{t('All imports')}</button>
      <section className="card p-5" aria-labelledby="move-name">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="move-name" className="break-words text-base font-semibold">{m.name}</h2>
            <p className="mt-0.5 text-sm text-stone-600">{t('{n} site(s) · Navirack {version} · list read on {date}', { n: m.sites.length, version: m.version, date: fmtDate(m.inventory_at) })}</p>
          </div>
          {!closed && <button className="btn-ghost" disabled={refresh.isPending} onClick={() => refresh.mutate()}>{refresh.isPending ? t('Reading the old server…') : t('Read the list again')}</button>}
        </div>
        {closed ? <p className="mt-3 text-sm text-stone-600">{t('This import is closed: the two servers are no longer linked. What was copied stays here.')}</p>
          : <p className="mt-3 max-w-prose text-sm text-stone-600">{t('The sites stay online on the old server during the copy. Here, each one opens on a trial address; its e-mails and scheduled tasks stay off so that nothing is sent twice. Its automatic backups are off too: the old server still makes them.')}</p>}
        <ErrorBox error={refresh.error} />
        {blocked > 0 && <p className="mt-3 flex items-start gap-2 text-sm text-amber-800"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{t('{n} site(s) cannot be taken as they are: the reason is written under each one.', { n: blocked })}</p>}
        {left.length > 0 && (
          <div className="mt-4 border-t border-stone-100 pt-4 text-sm text-stone-700">
            <p className="font-medium">{t('Not taken by this import')}</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-stone-600 marker:text-stone-300">{left.map((l) => <li key={String(l)}>{l}</li>)}</ul>
          </div>
        )}
      </section>

      {!m.sites.length ? <Empty>{t('This server has no site to take.')}</Empty> : (
        <section className="card" aria-labelledby="move-sites">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 px-5 py-3">
            <h2 id="move-sites" className="text-base font-semibold">{t('Sites')}</h2>
            {!closed && m.sites.some(free) && (
              <div className="flex gap-4 text-sm"><button className="text-brand-700 hover:underline" onClick={() => tick(m.sites, true)}>{t('Tick all')}</button>
                <button className="text-brand-700 hover:underline" onClick={() => tick(m.sites, false)}>{t('Untick all')}</button></div>
            )}
          </div>
          {shown.map((g) => {
            const can = g.sites.filter(free), on = can.filter(ticked).length;
            return (
              <div key={g.id} role="group" aria-label={g.name} className="border-b border-stone-100 last:border-b-0">
                <div className="flex items-center gap-3 bg-stone-50 px-5 py-2 text-sm">
                  {!closed && <input id={`move-client-${g.id}`} type="checkbox" className="h-4 w-4 shrink-0 accent-brand-600" disabled={!can.length} checked={can.length > 0 && on === can.length}
                    ref={(el) => { if (el) el.indeterminate = on > 0 && on < can.length; }} onChange={(e) => tick(g.sites, e.target.checked)} />}
                  <label htmlFor={closed ? undefined : `move-client-${g.id}`} className="min-w-0 break-words font-semibold">{g.name}</label>
                </div>
                <ul className="divide-y divide-stone-100">
                  {g.sites.map((s) => <SiteRow key={s.id} s={s} item={itemOf.get(s.id)} checked={ticked(s)} closed={closed} onToggle={(v) => tick([s], v)} onCancel={(i) => cancel.mutate(i)} cancelling={cancel.isPending} />)}
                </ul>
              </div>
            );
          })}
          {!closed && (
            <div className="sticky bottom-0 space-y-3 rounded-b-xl border-t border-stone-200 bg-surface px-5 py-3">
              <ErrorBox error={start.error ?? cancel.error} />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-stone-600">{busy ? t('{n} copy(ies) under way', { n: busy }) : chosen.length ? t('{n} site(s) chosen', { n: chosen.length }) + (size ? ` · ${t('about {size}', { size: fmtBytes(size) })}` : '') : t('No site chosen')}</p>
                <button className="btn-primary" disabled={!chosen.length || start.isPending} onClick={() => start.mutate(chosen.map((s) => s.id))}>{t('Copy {n} site(s)', { n: chosen.length })}</button>
              </div>
            </div>
          )}
        </section>
      )}

      {!closed && !busy && (
        <section className="flex flex-wrap items-center justify-between gap-3 text-sm text-stone-600">
          <p className="max-w-prose">{t('Finished with this server? Closing the import forgets the code. The sites copied stay here.')}</p>
          <button className="btn-ghost" onClick={() => { close.reset(); setClosing(true); }}>{t('Close the import')}</button>
        </section>
      )}
      <Modal open={closing} onClose={() => setClosing(false)} title={t('Close this import?')}>
        <p className="text-sm text-stone-600">{t('The sites copied stay here. To bring them up to date or take others later, you will need a new code.')}</p>
        <ErrorBox error={close.error} />
        <div className="mt-4 flex justify-end gap-2"><button className="btn-ghost" onClick={() => setClosing(false)}>{t('Cancel')}</button>
          <button className="btn-primary" disabled={close.isPending} onClick={() => close.mutate()}>{t('Close the import')}</button></div>
      </Modal>
    </div>
  );
}
