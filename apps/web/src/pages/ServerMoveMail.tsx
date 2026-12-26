/** The mail domains of another Navirack (Settings > Change of server > an import > E-mail): what to bring, and until when it is followed. */
import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import { CircleAlert, Info } from 'lucide-react';
import { post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Modal, ProgressLine, Status, useToast, type WorkProgress } from '../components/ui';
import { t } from '../i18n';

export interface MailItem {
  id: number; status: 'queued' | 'copying' | 'following' | 'waiting' | 'done' | 'failed' | 'cancelled'; mail_domain_id: number | null; error: string | null; notes: string[]; refused: boolean;
  first_copied_at: string | null; last_pass_at: string | null; mx_since: string | null; messages: number; bytes: number; left: { address: string; count: number; first: string }[]; stopped: { address: string; error: string | null }[]; progress: WorkProgress | null;
}
export interface MoveMail { ready: boolean; known: boolean; domains: { id: number; domain: string; client_id: number; mailboxes: number; used_mb: number | null; blocker: string | null; item: MailItem | null }[] }
type Domain = MoveMail['domains'][number];

/** Being copied now, by opposition to a domain that only waits for its next look. */
export const mailBusy = (i: MailItem | null) => !!i && (['queued', 'copying'].includes(i.status) || (i.status === 'waiting' && !i.first_copied_at));
const followed = (i: MailItem | null) => !!i && ['queued', 'copying', 'following', 'waiting'].includes(i.status);

function Line({ warn, children }: { warn?: boolean; children: React.ReactNode }) {
  const I = warn ? CircleAlert : Info;
  return <p className={`flex items-start gap-2 text-xs ${warn ? 'text-amber-800' : 'text-stone-600'}`}><I aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="min-w-0 break-words">{children}</span></p>;
}

function Row({ d, checked, onToggle, closed, onStop }: { d: Domain; checked: boolean; onToggle: (on: boolean) => void; closed: boolean; onStop: () => void }) {
  const i = d.item, id = `move-mail-${d.id}`;
  const status = i && { queued: 'pending', copying: i.first_copied_at ? 'active' : 'in_progress', following: 'active', waiting: 'pending', done: 'succeeded', failed: 'failed', cancelled: 'cancelled' }[i.status];
  return (
    <li className="flex items-start gap-3 px-5 py-3 text-sm">
      {!closed && <input id={id} type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-brand-600" checked={checked} disabled={followed(i) || !!d.blocker} onChange={(e) => onToggle(e.target.checked)} />}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor={closed ? undefined : id} className="min-w-0 break-all font-medium">{d.domain}</label>
          {status && <Status value={status} />}
        </div>
        <p className="text-xs text-stone-500">{t('{n} mailbox(es)', { n: d.mailboxes })}{d.used_mb ? ` · ${fmtBytes(d.used_mb * 1e6)}` : ''}</p>
        {d.blocker && <Line warn>{d.blocker}</Line>}
        {i && !i.first_copied_at && mailBusy(i) && i.status !== 'waiting' && <ProgressLine p={i.progress ?? { step: t('Preparing the mailboxes'), percent: null, done: null, total: null }} className="max-w-md pt-1" />}
        {i?.status === 'waiting' && <Line warn>{t('The copy could not go on. It tries again by itself and goes on where it stopped.')} {!i.stopped.length && i.error}</Line>}
        {i?.status === 'failed' && <p role="alert" className="break-words text-xs text-red-700">{i.error}</p>}
        {i?.first_copied_at && (
          <p className="text-xs text-stone-600">{t('{n} message(s) copied', { n: i.messages })}{i.bytes >= 1e5 && `, ${fmtBytes(i.bytes)}`}{i.last_pass_at && ` · ${t('last check on {date}', { date: fmtDate(i.last_pass_at) })}`}</p>
        )}
        {i?.first_copied_at && followed(i) && (i.mx_since
          ? <Line>{t('New messages now arrive here (seen since {date}). The old mailboxes are still checked for two days, for the senders who do not know it yet.', { date: fmtDate(i.mx_since) })}</Line>
          : <Line warn>{t('New messages still arrive on the old server. They are brought here every hour, until you change the DNS of the domain: the records to set are on its page.')}</Line>)}
        {i?.status === 'done' && (i.refused || i.left.length + i.stopped.length > 0) && <Line warn>{t('Finished: the DNS leads here. Before deleting the domain from the old server, see there to what is named below, which could not be copied.')}</Line>}
        {i?.status === 'done' && !i.refused && !i.left.length && !i.stopped.length && <Line>{t('Finished: the DNS leads here and the last messages were brought. The domain can be deleted from the old server.')}</Line>}
        {i?.notes.map((n) => <Line key={n}>{n}</Line>)}
        {i?.stopped.map((l) => <Line key={`s${l.address}`} warn>{l.address}{' : '}{l.error}</Line>)}
        {i?.left.map((l) => <Line key={l.address} warn>{t('{address}: {n} message(s) could not be copied ({reason})', { address: l.address, n: l.count, reason: l.first })}</Line>)}
        {i && (i.mail_domain_id || followed(i)) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
            {i.mail_domain_id && <Link className="font-medium text-brand-700 hover:underline" to={`/mail/${i.mail_domain_id}`}>{t('Mailboxes and DNS records')}</Link>}
            {followed(i) && !closed && <button className="text-red-700 hover:underline" onClick={onStop}>{i.first_copied_at ? t('Stop checking the old server') : t('Stop the copy')}</button>}
          </div>
        )}
      </div>
    </li>
  );
}

export function MoveMailPart({ moveId, mail, clients, closed, onChange }: { moveId: number; mail: MoveMail; clients: { id: number; name: string }[]; closed: boolean; onChange: () => void }) {
  const toast = useToast();
  // What was never brought is ticked at first; only what the person changes is kept here.
  const [choice, setChoice] = useState<Record<number, boolean>>({});
  const [stopping, setStopping] = useState<Domain | null>(null);
  const done = () => { onChange(); queryClient.invalidateQueries({ queryKey: ['activity'] }); };
  const start = useMutation({ mutationFn: (domains: number[]) => post(`/server-moves/${moveId}/mail`, { domains }), onSuccess: () => { setChoice({}); done(); toast(t('The copy starts. You can leave this page.')); } });
  const stop = useMutation({ mutationFn: (i: MailItem) => post(`/server-moves/${moveId}/mail/${i.id}/stop`), onSuccess: () => { setStopping(null); done(); } });
  if (!mail.known) return <Empty>{t('The list of this import does not say which mailboxes the old server holds: update the old server if needed, then read the list again.')}</Empty>;
  if (!mail.domains.length) return <Empty>{t('This server has no mailbox to take.')}</Empty>;
  const free = (d: Domain) => mail.ready && !d.blocker && !followed(d.item);
  const ticked = (d: Domain) => free(d) && (choice[d.id] ?? !d.item);
  const chosen = mail.domains.filter(ticked);
  const tick = (list: Domain[], on: boolean) => setChoice((c) => ({ ...c, ...Object.fromEntries(list.filter(free).map((d) => [d.id, on])) }));
  const groups = clients.map((c) => ({ ...c, domains: mail.domains.filter((d) => d.client_id === c.id) })).filter((g) => g.domains.length);
  const size = chosen.reduce((n, d) => n + (d.used_mb ?? 0), 0) * 1e6;
  return (
    <div className="space-y-6">
      <section className="card p-5 text-sm text-stone-600" aria-labelledby="mail-how">
        <h2 id="mail-how" className="text-base font-semibold text-stone-900">{t('How the mailboxes come here')}</h2>
        <ol className="mt-2 max-w-prose list-decimal space-y-1.5 pl-5">
          <li>{t('The mailboxes are created here with the passwords their owners already have, then every message is copied. Nothing changes on the old server.')}</li>
          <li>{t('You change the DNS of the domain, at its registrar. Until then, messages keep arriving on the old server and are brought here every hour. Change it soon after the copy: a message deleted there in between stays here, and one moved to another folder there is then in both here.')}</li>
          <li>{t('Once the DNS leads here, people open their mail on this server. In a mail program, the name of the mail server must be replaced; it is written on the page of the domain.')}</li>
        </ol>
        <p className="mt-3 max-w-prose">{t('Between the copy and the change of DNS, an e-mail sent by a site of this server to one of these domains is delivered here, not on the old server.')}</p>
      </section>
      <section className="card" aria-labelledby="move-mail">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 px-5 py-3">
          <h2 id="move-mail" className="text-base font-semibold">{t('Mail domains')}</h2>
          {!closed && mail.domains.some(free) && (
            <div className="flex gap-4 text-sm"><button className="text-brand-700 hover:underline" onClick={() => tick(mail.domains, true)}>{t('Tick all')}</button>
              <button className="text-brand-700 hover:underline" onClick={() => tick(mail.domains, false)}>{t('Untick all')}</button></div>
          )}
        </div>
        {!mail.ready && !closed && <div className="border-b border-stone-100 px-5 py-3"><Line warn>{t('This server has no mail server yet: install it, then come back here.')}</Line></div>}
        {groups.map((g) => (
          <div key={g.id} role="group" aria-label={g.name} className="border-b border-stone-100 last:border-b-0">
            <p className="break-words bg-stone-50 px-5 py-2 text-sm font-semibold">{g.name}</p>
            <ul className="divide-y divide-stone-100">{g.domains.map((d) => <Row key={d.id} d={d} checked={ticked(d)} closed={closed} onToggle={(v) => tick([d], v)} onStop={() => { stop.reset(); setStopping(d); }} />)}</ul>
          </div>
        ))}
        {!closed && (
          <div className="sticky bottom-0 space-y-3 rounded-b-xl border-t border-stone-200 bg-surface px-5 py-3">
            <ErrorBox error={start.error} />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-stone-600">{chosen.length ? t('{n} domain(s) chosen', { n: chosen.length }) + (size ? ` · ${t('about {size}', { size: fmtBytes(size) })}` : '') : t('No domain chosen')}</p>
              <button className="btn-primary" disabled={!chosen.length || start.isPending} onClick={() => start.mutate(chosen.map((d) => d.id))}>{t('Copy the mailboxes of {n} domain(s)', { n: chosen.length })}</button>
            </div>
          </div>
        )}
      </section>
      <Modal open={!!stopping} onClose={() => setStopping(null)} title={stopping?.item?.first_copied_at ? t('Stop checking the old server for {domain}?', { domain: stopping.domain }) : t('Stop the copy of {domain}?', { domain: stopping?.domain ?? '' })}>
        <p className="text-sm text-stone-600">{t('What was copied stays here. Messages that still arrive on the old server will no longer be brought, unless you start this domain again.')}</p>
        <ErrorBox error={stop.error} />
        <div className="mt-4 flex justify-end gap-2"><button className="btn-ghost" onClick={() => setStopping(null)}>{t('Cancel')}</button>
          <button className="btn-danger" disabled={stop.isPending} onClick={() => stop.mutate(stopping!.item!)}>{t('Stop')}</button></div>
      </Modal>
    </div>
  );
}
