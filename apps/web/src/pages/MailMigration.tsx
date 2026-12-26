import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, ChevronRight, CircleAlert, Trash2 } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Loading, PageHeader, useToast } from '../components/ui';
import { sendBackup, useUpload } from '../mailUpload';
import { t } from '../i18n';

const PIECE = 32 * 1048576;
const STATUS: Record<string, string> = {
  uploading: t('Transfer in progress'), queued: t('Waiting'), running: t('In progress'), ready: t('To be checked'), done: t('Done'), failed: t('Failed'), cancelled: t('Cancelled'),
};
const active = (s: string) => ['uploading', 'queued', 'running'].includes(s);

const Crumb = ({ last }: { last?: boolean }) => (
  <div className="mb-1 text-sm text-stone-500"><Link to="/mail" className="hover:underline">{t('Mail')}</Link> /{last && <>{' '}<Link to="/mail/import" className="hover:underline">{t('Import from cPanel')}</Link> /</>}</div>
);

/** New migration (link to the cPanel account, or a backup sent by hand) and the previous ones. */
export function MailMigrationsPage() {
  const nav = useNavigate();
  const [way, setWay] = useState<'cpanel' | 'upload'>('cpanel');
  const [f, setF] = useState({ host: '', user: '', auth: 'token', secret: '' });
  const [file, setFile] = useState<File | null>(null);
  const q = useQuery({ queryKey: ['mail-migrations'], queryFn: () => get('/mail/migrations'), refetchInterval: (x) => (((x.state.data as any[]) ?? []).some((m) => active(m.status)) ? 5000 : false) });
  const opened = (m: any) => { void queryClient.invalidateQueries({ queryKey: ['mail-migrations'] }); nav(`/mail/import/${m.id}`); };
  const link = useMutation({ mutationFn: () => post('/mail/migrations/cpanel', f), onSuccess: (m) => { setF({ ...f, secret: '' }); opened(m); } });
  const send = useMutation({ mutationFn: () => post('/mail/migrations/upload', { filename: file!.name, size: file!.size }), onSuccess: (m: any) => { void sendBackup(m.id, file!, 0, m.chunk_bytes); opened(m); } });
  return (
    <>
      <Crumb />
      <PageHeader title={t('Import from cPanel')} subtitle={t('Brings the mailboxes of a cPanel account here: messages, folders, passwords and aliases. Nothing is deleted at your current host.')} />
      <div className="card max-w-3xl p-5">
        <fieldset className="mb-5 grid gap-3 sm:grid-cols-2">
          <legend className="label mb-2">{t('How do you want to bring the mail?')}</legend>
          {([['cpanel', t('Connect to cPanel'), t('Your cPanel makes a backup and Navirack fetches it. Nothing goes through your computer.')],
            ['upload', t('Send a backup'), t('You already have the .tar.gz file made by cPanel. The transfer resumes if the connection drops.')]] as const).map(([k, title, text]) => (
            <label key={k} className={`flex cursor-pointer gap-3 rounded-lg border p-3 ${way === k ? 'border-brand-600 bg-brand-50' : 'border-line hover:border-line-strong'}`}>
              <input type="radio" name="way" className="mt-1" checked={way === k} onChange={() => setWay(k)} />
              <span><span className="block text-sm font-medium">{title}</span><span className="block text-xs text-stone-600">{text}</span></span>
            </label>
          ))}
        </fieldset>
        {way === 'cpanel' ? (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); link.mutate(); }}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><label className="label" htmlFor="cp-host">{t('cPanel address')}</label><input id="cp-host" className="input" placeholder="cpanel.monsite.ci" autoComplete="off" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} required /></div>
              <div><label className="label" htmlFor="cp-user">{t('cPanel user name')}</label><input id="cp-user" className="input" autoComplete="off" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} required /></div>
              <div><label className="label" htmlFor="cp-auth">{t('Sign in with')}</label>
                <select id="cp-auth" className="input" value={f.auth} onChange={(e) => setF({ ...f, auth: e.target.value })}><option value="token">{t('An API token (recommended)')}</option><option value="password">{t('The cPanel password')}</option></select></div>
              <div><label className="label" htmlFor="cp-secret">{f.auth === 'token' ? t('API token') : t('Password')}</label><input id="cp-secret" className="input" type="password" autoComplete="off" value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} required /></div>
            </div>
            <p className="text-xs text-stone-600">{f.auth === 'token' ? t('In cPanel: Security, Manage API Tokens, Create. If this page does not exist at your host, use the password.') : t('Does not work if two-factor authentication is on for this cPanel: use a token.')}{' '}{t('It is kept encrypted until the backup is fetched, then erased.')}</p>
            <p className="text-xs text-stone-600">{t('The backup needs free space in your cPanel account, about the size of the account. It stays in its home directory: delete it there afterwards.')}</p>
            <ErrorBox error={link.error} />
            <button className="btn-primary" disabled={link.isPending}>{link.isPending ? t('Checking the access…') : t('Connect and prepare')}</button>
          </form>
        ) : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (file) send.mutate(); }}>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-stone-600">
              <li>{t('In cPanel, open Files, then Backup.')}</li>
              <li>{t('Choose “Download a Full Account Backup”, destination “Home Directory”, and wait for the e-mail from cPanel.')}</li>
              <li>{t('Come back to the same page, download the file, then send it here.')}</li>
            </ol>
            <div><label className="label" htmlFor="cp-file">{t('Backup file (.tar.gz)')}</label><input id="cp-file" className="input" type="file" accept=".gz,.tgz,.tar" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required /></div>
            <ErrorBox error={send.error} />
            <button className="btn-primary" disabled={!file || send.isPending}>{t('Send the backup')}</button>
          </form>
        )}
      </div>
      <h2 className="mb-2 mt-8 text-sm font-semibold">{t('Previous imports')}</h2>
      {!q.data ? <Loading error={q.error} /> : q.data.length === 0 ? <Empty>{t('No import yet.')}</Empty> : (
        <div className="card divide-y divide-stone-100">
          {q.data.map((m: any) => (
            <Link key={m.id} to={`/mail/import/${m.id}`} className="flex items-center gap-3 p-3 text-sm hover:bg-stone-50">
              <span className="min-w-0 flex-1"><span className="block break-all font-medium">{m.label}</span><span className="text-xs text-stone-500">{fmtDate(m.created_at)}</span></span>
              <span className={m.status === 'failed' ? 'text-red-700' : 'text-stone-600'}>{STATUS[m.status]}</span><ChevronRight className="h-4 w-4 text-stone-400" />
            </Link>
          ))}
        </div>
      )}
    </>
  );
}

function Bar({ value, total, label }: { value: number; total: number; label: string }) {
  const pct = total > 0 ? Math.min(100, Math.floor((100 * value) / total)) : 0;
  return (
    <div className="h-2 w-full overflow-hidden rounded bg-stone-100" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div className="h-full bg-brand-600" style={{ width: `${pct}%` }} />
    </div>
  );
}

export function MailMigrationPage() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const toast = useToast();
  const upload = useUpload(id);
  const key = ['mail-migration', id];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/mail/migrations/${id}`), refetchInterval: (x) => (active((x.state.data as any)?.status ?? '') ? 2000 : false) });
  const [again, setAgain] = useState(false);
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: key }); void queryClient.invalidateQueries({ queryKey: ['mail-migrations'] }); };
  const cancel = useMutation({ mutationFn: () => post(`/mail/migrations/${id}/cancel`), onSuccess: () => { toast(t('Import cancelled')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const drop = useMutation({ mutationFn: () => api('DELETE', `/mail/migrations/${id}`), onSuccess: () => { toast(t('Backup deleted from this server')); refresh(); nav('/mail/import'); }, onError: (e: any) => toast(e.message, 'error') });
  const status = q.data?.status;
  useEffect(() => { if (status === 'done') { setAgain(false); void queryClient.invalidateQueries({ queryKey: ['mail-domains'] }); } }, [status]);
  if (!q.data) return <Loading error={q.error} />;
  const m = q.data, p = m.progress ?? {};
  const choose = !!m.analysis && m.archive && !active(m.status) && (m.status !== 'done' || again);
  return (
    <>
      <Crumb last />
      <PageHeader title={<span className="break-all">{m.label}</span>} subtitle={`${STATUS[m.status]} · ${fmtDate(m.created_at)}`}
        actions={active(m.status) ? <button className="btn-ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{t('Cancel')}</button>
          : <button className="btn-ghost" disabled={drop.isPending} onClick={() => { if (confirm(t('Delete this backup from Navirack? The mailboxes already imported stay.'))) drop.mutate(); }}><Trash2 className="h-4 w-4" />{t('Delete the backup')}</button>} />

      {m.status === 'uploading' && (
        <section className="card max-w-3xl space-y-3 p-5" aria-live="polite">
          <h2 className="text-sm font-semibold">{t('Sending the backup')}</h2>
          <Bar value={upload?.sent ?? m.received} total={m.size_bytes} label={t('Sending the backup')} />
          <p className="text-sm text-stone-600">{fmtBytes(upload?.sent ?? m.received)} / {fmtBytes(m.size_bytes)}{upload?.waiting ? ` · ${t('connection lost, new try soon')}` : ''}</p>
          {upload && !upload.error ? <p className="text-xs text-stone-500">{t('You can visit the rest of the panel, but keep this browser tab open.')}</p> : (
            <div><label className="label" htmlFor="cp-resume">{t('Choose the same file again to resume the transfer')}</label>
              {upload?.error && <p className="mb-1 text-sm text-red-700">{upload.error}</p>}
              <input id="cp-resume" className="input" type="file" accept=".gz,.tgz,.tar" onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                if (file.size !== m.size_bytes) { toast(t('This is not the same file (different size)'), 'error'); return; }
                void sendBackup(id, file, m.received, PIECE);
              }} /></div>
          )}
        </section>
      )}

      {(m.status === 'queued' || m.status === 'running') && (
        <section className="card max-w-3xl space-y-3 p-5" aria-live="polite">
          <h2 className="text-sm font-semibold">{m.status === 'queued' ? t('Starting soon…') : p.step === 'backup' ? t('cPanel is making the backup…') : p.step === 'download' ? t('Fetching the backup…') : p.step === 'import' ? t('Copying the messages…') : m.phase === 'fetch' ? t('Connecting to cPanel…') : t('Reading the backup…')}</h2>
          {p.step === 'import' && p.expected > 0 && <Bar value={(p.messages ?? 0) + (p.skipped ?? 0)} total={p.expected} label={t('Copying the messages…')} />}
          {p.step === 'analyse' && p.total > 0 && <Bar value={p.read ?? 0} total={p.total} label={t('Reading the backup…')} />}
          <p className="text-sm text-stone-600">
            {p.step === 'download' ? fmtBytes(p.read ?? 0) : p.step === 'backup' ? t('This can take from a few minutes to several hours, depending on the size of the account.')
              : p.step === 'import' ? <>{t('{n} message(s) out of {total}', { n: (p.messages ?? 0) + (p.skipped ?? 0), total: p.expected ?? 0 })}{p.mailbox ? ` · ${p.mailbox}` : ''}{p.errors ? ` · ${t('{n} error(s)', { n: p.errors })}` : ''}</>
              : p.messages ? t('{n} message(s) found', { n: p.messages }) : ''}
          </p>
          <p className="text-xs text-stone-500">{t('It goes on in the background: you can close this page.')}</p>
        </section>
      )}

      {m.status === 'failed' && <div role="alert" className="mb-4 max-w-3xl rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{m.error}</div>}
      {m.status === 'cancelled' && !choose && <p className="text-sm text-stone-600">{t('This import was cancelled. Mailboxes already created stay.')}</p>}
      {m.status === 'done' && !again && <Report m={m} onAgain={m.archive ? () => setAgain(true) : undefined} />}
      {choose && <Choices m={m} onStarted={refresh} />}
    </>
  );
}

type Choice = { on: boolean; client: number; boxes: Set<string>; forwarders: boolean; catchAll: boolean };
function Choices({ m, onStarted }: { m: any; onStarted: () => void }) {
  const clients = useQuery({ queryKey: ['clients', 'names'], queryFn: () => get('/clients?fields=name') });
  const here = useQuery({ queryKey: ['mail-domains'], queryFn: () => get('/mail/domains') });
  const [c, setC] = useState<Record<string, Choice>>(() => Object.fromEntries(m.analysis.domains.map((d: any) => {
    const before = m.plan?.domains?.find((x: any) => x.domain === d.domain);
    return [d.domain, {
      on: m.plan ? !!before : d.mailboxes.length > 0, client: before?.client_id ?? 0, forwarders: before?.forwarders ?? true, catchAll: before?.catch_all ?? false,
      boxes: new Set<string>(before?.mailboxes ?? d.mailboxes.filter((b: any) => b.account && !b.mdbox).map((b: any) => b.user)),
    }];
  })));
  const ownerOf = (domain: string) => (here.data ?? []).find((x: any) => x.domain === domain);
  const clientOf = (domain: string) => ownerOf(domain)?.client_id ?? c[domain].client;
  const set = (domain: string, patch: Partial<Choice>) => setC({ ...c, [domain]: { ...c[domain], ...patch } });
  const chosen = m.analysis.domains.filter((d: any) => c[d.domain].on);
  const start = useMutation({
    mutationFn: () => post(`/mail/migrations/${m.id}/start`, { domains: chosen.map((d: any) => ({ domain: d.domain, client_id: clientOf(d.domain), mailboxes: [...c[d.domain].boxes], forwarders: c[d.domain].forwarders, catch_all: c[d.domain].catchAll })) }),
    onSuccess: onStarted,
  });
  const count = chosen.reduce((n: number, d: any) => n + c[d.domain].boxes.size, 0);
  const missing = chosen.filter((d: any) => !clientOf(d.domain));
  return (
    <form className="max-w-3xl space-y-4" onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
      <p className="text-sm text-stone-600">{t('Choose which customer each domain belongs to, and untick what you do not want to bring. Mail keeps arriving at your current host until you change the DNS of the domain.')}</p>
      {m.analysis.domains.map((d: any) => {
        const x = c[d.domain];
        const mine = ownerOf(d.domain);
        return (
          <section key={d.domain} className="card p-4" aria-label={d.domain}>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex min-w-0 flex-1 basis-48 items-center gap-2 font-medium"><input type="checkbox" checked={x.on} onChange={(e) => set(d.domain, { on: e.target.checked })} /><span className="break-all">{d.domain}</span></label>
              {x.on && (mine ? <span className="text-sm text-stone-600">{t('Already here, customer: {name}', { name: mine.client })}</span> : (
                <select className="input w-full sm:w-64" aria-label={t('Customer of {domain}', { domain: d.domain })} value={x.client} onChange={(e) => set(d.domain, { client: Number(e.target.value) })} required>
                  <option value={0} disabled>{t('Choose the customer…')}</option>{(clients.data ?? []).map((k: any) => <option key={k.id} value={k.id}>{k.name}</option>)}
                </select>))}
            </div>
            {x.on && (
              <div className="mt-3 space-y-3 border-t border-stone-100 pt-3">
                <ul className="space-y-2">
                  {d.mailboxes.map((b: any) => (
                    <li key={b.user}>
                      <label className="flex flex-wrap items-baseline gap-x-2 text-sm"><input type="checkbox" className="self-center" disabled={b.mdbox} checked={x.boxes.has(b.user)}
                        onChange={(e) => { const s = new Set(x.boxes); if (e.target.checked) s.add(b.user); else s.delete(b.user); set(d.domain, { boxes: s }); }} />
                        <span className="break-all">{b.user}@{d.domain}</span><span className="text-xs text-stone-500">{t('{n} message(s)', { n: b.messages })} · {fmtBytes(b.bytes)}</span></label>
                      {b.mdbox ? <p className="pl-6 text-xs text-amber-700">{t('Stored in a format (mdbox) that a backup does not let us read. Create the mailbox, then use Manage, Import, From another server.')}</p>
                        : !b.account ? <p className="pl-6 text-xs text-amber-700">{t('Messages of an address deleted at cPanel.')}</p>
                        : !b.password && <p className="pl-6 text-xs text-amber-700">{t('Password not found or sign-in suspended: you will have to set a new one.')}</p>}
                    </li>
                  ))}
                </ul>
                {d.forwarders.length > 0 && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={x.forwarders} onChange={(e) => set(d.domain, { forwarders: e.target.checked })} />{t('Recreate the forwarders ({ok} out of {total}; the others are listed at the end)', { ok: d.forwarders.filter((f: any) => f.possible).length, total: d.forwarders.length })}</label>}
                {d.catch_all && !mine && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={x.catchAll} onChange={(e) => set(d.domain, { catchAll: e.target.checked })} />{t('Keep {address} as the address that receives unknown recipients', { address: `${d.catch_all}@${d.domain}` })}</label>}
              </div>
            )}
          </section>
        );
      })}
      {m.analysis.account_messages > 0 && <p className="text-xs text-stone-500">{t('Not imported: {n} message(s) of the cPanel account itself (server notices).', { n: m.analysis.account_messages })}</p>}
      {!m.analysis.forwarders_included && <p className="text-xs text-stone-500">{t('This backup does not hold the forwarders: only a full account backup does.')}</p>}
      <ErrorBox error={start.error} />
      <button className="btn-primary" disabled={start.isPending || !chosen.length || missing.length > 0 || here.isLoading}>{t('Import {n} mailbox(es)', { n: count })}</button>
      {missing.length > 0 && <p className="text-xs text-stone-600">{t('Still without a customer: {domains}', { domains: missing.map((d: any) => d.domain).join(', ') })}</p>}
    </form>
  );
}

function Report({ m, onAgain }: { m: any; onAgain?: () => void }) {
  const r = m.report ?? {};
  const toSet = (r.mailboxes ?? []).filter((b: any) => b.password === 'to_set');
  const byHand = (r.forwarders ?? []).filter((f: any) => !f.done);
  const errors = r.errors ?? [];
  return (
    <div className="max-w-3xl space-y-4">
      <section className="card p-5">
        <h2 className="flex items-center gap-2 text-sm font-semibold">{errors.length ? <CircleAlert className="h-5 w-5 text-amber-600" /> : <CheckCircle2 className="h-5 w-5 text-emerald-600" />}
          {errors.length ? t('Import finished, with {n} point(s) to look at', { n: m.progress?.errors ?? errors.length }) : t('Import finished')}</h2>
        <p className="mt-1 text-sm text-stone-600">{t('{n} message(s) copied, {skipped} already here, {size}.', { n: r.messages ?? 0, skipped: r.skipped ?? 0, size: fmtBytes(r.bytes ?? 0) })}</p>
        <ul className="mt-3 divide-y divide-stone-100 text-sm">
          {(r.mailboxes ?? []).map((b: any) => (
            <li key={b.address} className="flex flex-wrap justify-between gap-x-4 py-1.5"><span className="break-all">{b.address}</span>
              <span className={b.messages + b.skipped < b.expected ? 'text-amber-700' : 'text-stone-600'}>{t('{n} out of {total}', { n: b.messages + b.skipped, total: b.expected })}{' · '}{b.password === 'kept' ? t('same password') : b.password === 'to_set' ? t('password to set') : t('password unchanged')}</span></li>
          ))}
        </ul>
        {errors.length > 0 && <details className="mt-3 text-xs"><summary className="cursor-pointer text-stone-600">{t('See the details')}</summary>
          <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5">{errors.map((e: any, i: number) => <li key={i} className="break-all">{[e.mailbox, e.message].filter(Boolean).join(' · ')} : {e.error}</li>)}</ul></details>}
      </section>
      <section className="card p-5">
        <h2 className="mb-2 text-sm font-semibold">{t('What is left to do')}</h2>
        <ol className="list-decimal space-y-3 pl-5 text-sm text-stone-700">
          {toSet.length > 0 && <li>{t('Set a password for: {list}.', { list: toSet.map((b: any) => b.address).join(', ') })}</li>}
          {byHand.length > 0 && <li>{t('Set up these forwarders again by hand:')}<ul className="mt-1 list-disc pl-5 text-xs text-stone-600">{byHand.map((f: any) => <li key={f.address} className="break-all">{f.address} → {f.targets.join(', ')} ({f.reason})</li>)}</ul></li>}
          <li>{t('Sign in to a mailbox and check that its messages are there.')}</li>
          <li>{t('Publish the DNS records of each domain. From then on, new mail arrives here:')}{' '}
            {(r.domains ?? []).map((d: any, i: number) => <span key={d.domain}>{i > 0 && ', '}<Link className="text-brand-700 hover:underline" to={`/mail/${d.id}`}>{d.domain}</Link></span>)}.</li>
          <li>{t('Two days later, import a new backup: only the messages that arrived at the old host in the meantime are added. Close the cPanel account after that.')}</li>
        </ol>
      </section>
      {onAgain && <button className="btn-ghost" onClick={onAgain}>{t('Import other mailboxes from this backup')}</button>}
      <p className="text-xs text-stone-500">{t('The backup is erased from this server after 7 days, or now with “Delete the backup”.')}</p>
    </div>
  );
}
