import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Download, Plus, Trash2 } from 'lucide-react';
import { ApiError, api, get, post, queryClient } from '../api';
import { ErrorBox, fmtBytes, fmtDate, Loading, Modal, useToast } from '../components/ui';
import { t } from '../i18n';

type Tab = 'export' | 'import' | 'autoresponder' | 'filters' | 'antispam';
const TABS: [Tab, string][] = [['export', 'Exporter'], ['import', 'Importer'], ['autoresponder', t('Autoresponder')], ['filters', 'Filtres'], ['antispam', 'Antispam']];
const STATUS: Record<string, string> = { queued: 'En attente', running: 'En cours', succeeded: t('Done'), failed: t('Failed'), cancelled: t('Cancelled') };
const KIND: Record<string, string> = { export: 'Export', import_imap: 'Import IMAP', import_file: t('File import') };

/** Export, import, autoresponder, filters and antispam of one mailbox (staff, or the owner of its client). */
export function MailboxTools({ mailbox, onClose }: { mailbox: { id: number; address: string } | null; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('export');
  const key = ['mailbox-tools', mailbox?.id];
  const q = useQuery({
    queryKey: key, enabled: !!mailbox, queryFn: () => get(`/mailboxes/${mailbox!.id}/tools`),
    // Progress refresh while a job is queued or running.
    refetchInterval: (query) => ((query.state.data as any)?.jobs ?? []).some((j: any) => j.status === 'queued' || j.status === 'running') ? 2000 : false,
  });
  useEffect(() => { setTab('export'); }, [mailbox?.id]);
  if (!mailbox) return null;
  const inv = () => queryClient.invalidateQueries({ queryKey: key });
  return (
    <Modal open={!!mailbox} onClose={onClose} title={t('Manage {address}', { address: mailbox.address })}>
      <div role="tablist" aria-label={t('Mailbox tools')} className="-mx-1 mb-4 flex gap-3 overflow-x-auto border-b border-stone-200 px-1">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`shrink-0 border-b-2 pb-2 text-sm ${tab === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-stone-500 hover:text-stone-800'}`} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {!q.data ? <Loading error={q.error} /> : (
        <div role="tabpanel">
          {tab === 'export' && <ExportTab data={q.data} onChange={inv} />}
          {tab === 'import' && <ImportTab data={q.data} onChange={inv} />}
          {tab === 'autoresponder' && <AutoresponderTab data={q.data} onChange={inv} />}
          {tab === 'filters' && <FiltersTab data={q.data} onChange={inv} />}
          {tab === 'antispam' && <AntispamTab data={q.data} onChange={inv} />}
        </div>
      )}
    </Modal>
  );
}

function Progress({ job }: { job: any }) {
  const p = job.progress ?? {};
  const pct = p.folders_total ? Math.round((100 * (p.folders_done ?? 0)) / p.folders_total) : null;
  return (
    <div className="space-y-1">
      {pct !== null && job.status === 'running' && (
        <div className="h-2 w-full overflow-hidden rounded bg-stone-100" role="progressbar" aria-label="Progression" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <div className="h-full bg-brand-600" style={{ width: `${pct}%` }} />
        </div>
      )}
      <p className="text-xs text-stone-600">
        {p.folders_total ? `Dossiers ${p.folders_done ?? 0}/${p.folders_total}` : ''}{p.folder && job.status === 'running' ? ` · ${p.folder}` : ''}
        {` · ${p.messages ?? 0} message(s)`}{p.skipped ? t(' · {skipped} already present', { skipped: p.skipped }) : ''} · {fmtBytes(p.bytes ?? 0)}{p.errors ? ` · ${p.errors} erreur(s)` : ''}
      </p>
    </div>
  );
}

function JobList({ jobs, kinds, onChange }: { jobs: any[]; kinds: string[]; onChange: () => void }) {
  const toast = useToast();
  const cancel = useMutation({ mutationFn: (id: number) => post(`/mail/jobs/${id}/cancel`), onSuccess: () => { toast(t('Task cancelled')); onChange(); }, onError: (e: any) => toast(e.message, 'error') });
  const list = jobs.filter((j) => kinds.includes(j.kind)).slice(0, 5);
  if (!list.length) return null;
  return (
    <ul className="divide-y divide-stone-100 rounded-lg border border-stone-200" aria-label={t('Recent tasks')}>
      {list.map((j) => (
        <li key={j.id} className="space-y-1.5 p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{KIND[j.kind]} · {STATUS[j.status] ?? j.status}</span>
            <span className="text-xs text-stone-500">{fmtDate(j.created_at)}</span>
          </div>
          <Progress job={j} />
          {j.error && <p className="text-xs text-red-700">{j.error}</p>}
          {(j.report?.errors ?? []).length > 0 && (
            <details className="text-xs"><summary className="cursor-pointer text-stone-600">Voir les erreurs ({j.report.errors.length})</summary>
              <ul className="mt-1 max-h-32 list-disc space-y-0.5 overflow-y-auto pl-5">{j.report.errors.map((e: any, i: number) => <li key={i}>{[e.folder, e.message].filter(Boolean).join(' · ')} : {e.error}</li>)}</ul>
            </details>
          )}
          {(j.files ?? []).map((f: any) => (
            <a key={f.id} className="btn-ghost inline-flex" href={`/api/mail/export-files/${f.id}/download`} onClick={() => setTimeout(onChange, 1500)}>
              <Download className="h-4 w-4" />{f.kind === 'attachments' ? t('Attachments') : 'Messages'} ({fmtBytes(f.size_bytes)}) — jusqu'au {fmtDate(f.expires_at)}
            </a>
          ))}
          {(j.status === 'queued' || j.status === 'running') && <button className="text-xs text-red-700 hover:underline" onClick={() => cancel.mutate(j.id)}>{t('Cancel')}</button>}
        </li>
      ))}
    </ul>
  );
}

function ExportTab({ data, onChange }: { data: any; onChange: () => void }) {
  const toast = useToast();
  const [attachments, setAttachments] = useState(false);
  const run = useMutation({ mutationFn: () => post(`/mailboxes/${data.id}/exports`, { attachments }), onSuccess: () => { toast(t('Export started: it carries on in the background')); onChange(); } });
  return (
    <div className="space-y-3">
      <p className="text-sm text-stone-600">Une archive ZIP avec chaque dossier et chaque message au format .eml (pièces jointes comprises), un fichier mbox par dossier (Thunderbird, Apple Mail…) et un inventaire. Le lien de téléchargement fonctionne une fois, pendant {data.limits.download_hours} h.</p>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={attachments} onChange={(e) => setAttachments(e.target.checked)} />{t('Also prepare an archive of the attachments only (no duplicates)')}</label>
      <ErrorBox error={run.error} />
      <button className="btn-primary" disabled={run.isPending} onClick={() => run.mutate()}>{t('Export the mailbox')}</button>
      <JobList jobs={data.jobs} kinds={['export']} onChange={onChange} />
    </div>
  );
}

function ImportTab({ data, onChange }: { data: any; onChange: () => void }) {
  const toast = useToast();
  const [source, setSource] = useState<'imap' | 'file'>('imap');
  const [f, setF] = useState({ host: '', port: 993, tls: true, login: '', password: '' });
  const [file, setFile] = useState<File | null>(null);
  const [folder, setFolder] = useState('');
  const imap = useMutation({
    mutationFn: () => post(`/mailboxes/${data.id}/imports/imap`, f),
    onSuccess: () => { toast(t('Import started')); setF({ ...f, password: '' }); onChange(); },
  });
  const upload = useMutation({
    mutationFn: async () => {
      const qs = new URLSearchParams({ filename: file!.name, ...(folder ? { folder } : {}) });
      const r = await fetch(`/api/mailboxes/${data.id}/imports/file?${qs}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: file });
      const body = await r.json().catch(() => null);
      if (!r.ok) throw new ApiError(r.status, body?.error ?? r.statusText, body?.details);
      return body;
    },
    onSuccess: () => { toast(t('File received: import started')); setFile(null); onChange(); },
  });
  return (
    <div className="space-y-3">
      <fieldset className="flex gap-4 text-sm"><legend className="sr-only">Source</legend>
        <label className="flex items-center gap-2"><input type="radio" name="imp-src" checked={source === 'imap'} onChange={() => setSource('imap')} />{t('From another server (IMAP)')}</label>
        <label className="flex items-center gap-2"><input type="radio" name="imp-src" checked={source === 'file'} onChange={() => setSource('file')} />{t('From a file')}</label>
      </fieldset>
      {source === 'imap' ? (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); imap.mutate(); }}>
          <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
            <div><label className="label" htmlFor="imp-host">Serveur IMAP</label><input id="imp-host" className="input" placeholder="imap.ancien-hebergeur.ci" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} required /></div>
            <div><label className="label" htmlFor="imp-port">Port</label><input id="imp-port" className="input" type="number" value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} required /></div>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.tls} onChange={(e) => setF({ ...f, tls: e.target.checked, port: e.target.checked ? 993 : 143 })} />{t('Encrypted SSL/TLS connection (otherwise STARTTLS)')}</label>
          <div><label className="label" htmlFor="imp-login">Identifiant</label><input id="imp-login" className="input" autoComplete="off" value={f.login} onChange={(e) => setF({ ...f, login: e.target.value })} required /></div>
          <div><label className="label" htmlFor="imp-pw">{t('Password')}</label><input id="imp-pw" className="input" type="password" autoComplete="off" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required />
            <p className="mt-1 text-xs text-stone-500">{t('Used for this copy only: kept encrypted during the task, then erased.')}</p></div>
          <p className="text-xs text-stone-500">Dossiers et indicateurs (lu, important…) sont copiés. Relancer l'import ne copie que les messages manquants.</p>
          <ErrorBox error={imap.error} />
          <button className="btn-primary" disabled={imap.isPending}>Lancer l'import</button>
        </form>
      ) : (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (file) upload.mutate(); }}>
          <div><label className="label" htmlFor="imp-file">Fichier .zip (messages .eml) ou .mbox — {data.limits.upload_mb} Mo au plus</label>
            <input id="imp-file" className="input" type="file" accept=".zip,.mbox,.mbx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required /></div>
          <div><label className="label" htmlFor="imp-folder">{t('Destination folder')}{' '}<span className="font-normal text-stone-400">(facultatif ; pour un .zip, les dossiers de l'archive sont gardés)</span></label>
            <input id="imp-folder" className="input" placeholder="Import" value={folder} onChange={(e) => setFolder(e.target.value)} /></div>
          <ErrorBox error={upload.error} />
          <button className="btn-primary" disabled={!file || upload.isPending}>{upload.isPending ? 'Envoi…' : t('Send and import')}</button>
        </form>
      )}
      <JobList jobs={data.jobs} kinds={['import_imap', 'import_file']} onChange={onChange} />
    </div>
  );
}

function AutoresponderTab({ data, onChange }: { data: any; onChange: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ ...data.autoresponder });
  const save = useMutation({ mutationFn: () => api('PUT', `/mailboxes/${data.id}/autoresponder`, { ...f, start_date: f.start_date || null, end_date: f.end_date || null }), onSuccess: () => { toast(t('Autoresponder saved')); onChange(); } });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />{t('Reply automatically (once a day per sender, never to spam)')}</label>
      <div className="grid grid-cols-2 gap-2">
        <div><label className="label" htmlFor="ar-from">Du</label><input id="ar-from" className="input" type="date" value={f.start_date ?? ''} onChange={(e) => setF({ ...f, start_date: e.target.value })} /></div>
        <div><label className="label" htmlFor="ar-to">Au</label><input id="ar-to" className="input" type="date" value={f.end_date ?? ''} onChange={(e) => setF({ ...f, end_date: e.target.value })} /></div>
      </div>
      <div><label className="label" htmlFor="ar-subject">Objet</label><input id="ar-subject" className="input" maxLength={250} placeholder={t('Out of office')} value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></div>
      <div><label className="label" htmlFor="ar-body">Message</label><textarea id="ar-body" className="input min-h-28" maxLength={2000} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></div>
      <ErrorBox error={save.error} />
      <button className="btn-primary" disabled={save.isPending}>{t('Save')}</button>
    </form>
  );
}

const emptyFilter = { field: 'from', contains: '', action: 'move', folder: '', forward_to: '' };
function FiltersTab({ data, onChange }: { data: any; onChange: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<any[]>(data.filters.map((x: any) => ({ ...emptyFilter, ...x })));
  const set = (i: number, patch: any) => setRows(rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const save = useMutation({
    mutationFn: () => api('PUT', `/mailboxes/${data.id}/filters`, { filters: rows.map((r) => ({ field: r.field, contains: r.contains, action: r.action, ...(r.action === 'move' ? { folder: r.folder } : {}), ...(r.action === 'forward' ? { forward_to: r.forward_to } : {}) })) }),
    onSuccess: () => { toast(t('Filters saved')); onChange(); },
  });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <p className="text-sm text-stone-600">Appliqués dans l'ordre à chaque message reçu ; le premier qui correspond s'applique.</p>
      {rows.map((r, i) => (
        <fieldset key={i} className="space-y-2 rounded-lg border border-stone-200 p-3">
          <legend className="px-1 text-xs text-stone-500">Filtre {i + 1}</legend>
          <div className="grid grid-cols-2 gap-2">
            <div><label className="label" htmlFor={`fl-field-${i}`}>Si</label>
              <select id={`fl-field-${i}`} className="input" value={r.field} onChange={(e) => set(i, { field: e.target.value })}><option value="from">l'expéditeur contient</option><option value="subject">l'objet contient</option></select></div>
            <div><label className="label" htmlFor={`fl-val-${i}`}>Texte</label><input id={`fl-val-${i}`} className="input" value={r.contains} onChange={(e) => set(i, { contains: e.target.value })} required /></div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div><label className="label" htmlFor={`fl-act-${i}`}>Alors</label>
              <select id={`fl-act-${i}`} className="input" value={r.action} onChange={(e) => set(i, { action: e.target.value })}><option value="move">{t('move to the folder')}</option><option value="forward">{t('forward (copy kept)')}</option><option value="discard">supprimer</option></select></div>
            {r.action === 'move' && <div><label className="label" htmlFor={`fl-folder-${i}`}>Dossier</label><input id={`fl-folder-${i}`} className="input" value={r.folder} onChange={(e) => set(i, { folder: e.target.value })} required /></div>}
            {r.action === 'forward' && <div><label className="label" htmlFor={`fl-fwd-${i}`}>Vers l'adresse</label><input id={`fl-fwd-${i}`} className="input" type="email" value={r.forward_to} onChange={(e) => set(i, { forward_to: e.target.value })} required /></div>}
          </div>
          <button type="button" className="inline-flex items-center gap-1 text-xs text-red-700 hover:underline" onClick={() => setRows(rows.filter((_, n) => n !== i))}><Trash2 className="h-3.5 w-3.5" />{t('Remove this filter')}</button>
        </fieldset>
      ))}
      <button type="button" className="btn-ghost" onClick={() => setRows([...rows, { ...emptyFilter }])}><Plus className="h-4 w-4" />{t('Add a filter')}</button>
      <ErrorBox error={save.error} />
      <div><button className="btn-primary" disabled={save.isPending}>{t('Save the filters')}</button></div>
    </form>
  );
}

const lines = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
function AntispamTab({ data, onChange }: { data: any; onChange: () => void }) {
  const toast = useToast();
  const a = data.antispam;
  const [threshold, setThreshold] = useState<string>(a.threshold == null ? '' : String(a.threshold));
  const [allow, setAllow] = useState((a.allow ?? []).join('\n'));
  const [deny, setDeny] = useState((a.deny ?? []).join('\n'));
  const [action, setAction] = useState(a.deny_action ?? 'junk');
  const save = useMutation({
    mutationFn: () => api('PUT', `/mailboxes/${data.id}/antispam`, { threshold: threshold === '' ? null : Number(threshold), allow: lines(allow), deny: lines(deny), deny_action: action }),
    onSuccess: () => { toast(t('Antispam settings saved')); onChange(); },
  });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <div><label className="label" htmlFor="as-level">{t('Sensitivity')}</label>
        <select id="as-level" className="input" value={threshold} onChange={(e) => setThreshold(e.target.value)}>
          <option value="">{t('Server setting (recommended)')}</option>
          <option value="3">{t('Strict: more messages marked as junk')}</option>
          <option value="8">{t('Relaxed: fewer messages marked as junk')}</option>
          <option value="12">{t('Very relaxed')}</option>
          {!['', '3', '8', '12'].includes(threshold) && <option value={threshold}>Seuil personnalisé : {threshold}</option>}
        </select></div>
      <div><label className="label" htmlFor="as-allow">{t('Always accepted senders')}{' '}<span className="font-normal text-stone-400">{t('(one address or domain per line)')}</span></label>
        <textarea id="as-allow" className="input min-h-20 font-mono text-xs" value={allow} onChange={(e) => setAllow(e.target.value)} /></div>
      <div><label className="label" htmlFor="as-deny">{t('Refused senders')}</label>
        <textarea id="as-deny" className="input min-h-20 font-mono text-xs" value={deny} onChange={(e) => setDeny(e.target.value)} /></div>
      <div><label className="label" htmlFor="as-action">{t('Messages from refused senders')}</label>
        <select id="as-action" className="input" value={action} onChange={(e) => setAction(e.target.value)}><option value="junk">{t('Moved to “Junk”')}</option><option value="discard">{t('Deleted without warning')}</option></select></div>
      <ErrorBox error={save.error} />
      <button className="btn-primary" disabled={save.isPending}>{t('Save')}</button>
    </form>
  );
}
