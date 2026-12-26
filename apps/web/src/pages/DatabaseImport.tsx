/**
 * Bringing a database into a site already here: the export is sent in pieces, checked before anything is touched, then
 * loaded step by step. What was sent is kept until it is loaded, so that a mistake never costs a second transfer.
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowLeft, CircleAlert, Database, Undo2, Upload } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { useCan } from '../can';
import { elapsed, FileSlot, WorkSteps, type Step } from '../components/Transfer';
import { Empty, ErrorBox, fmtBytes, fmtDate, Loading, Modal, Status, useToast } from '../components/ui';
import { sendAndLoad, sqlKey, stopSending, useSending } from '../pieces';
import { t } from '../i18n';

const EXPORT = /\.(sql|gz|zip)$/i;
const active = (i: any) => i.status === 'queued' || i.status === 'running';

export function DatabaseImport({ env }: { env: any }) {
  const envId: number = env.id;
  const q = useQuery({ queryKey: ['env', envId, 'db-imports'], queryFn: () => get(`/environments/${envId}/database/imports`),
    refetchInterval: (s) => (s.state.data?.imports.some(active) ? 2000 : false) });
  const sending = useSending(sqlKey(envId));
  const current = q.data?.imports.find(active);
  // The end of an import changes the site itself (WordPress found, backups).
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !current) void queryClient.invalidateQueries({ queryKey: ['env', envId] });
    wasRunning.current = !!current;
  }, [current, envId]);
  if (!q.data) return <Loading error={q.error} />;
  const past = q.data.imports.filter((i: any) => !active(i));
  const steps: Step[] = [
    ...(sending ? [[['send'], t('Sending the file')] as Step] : []),
    [['check'], t('Checking the file')], [['safety'], t('Backup of the current site')], [['load'], t('Loading the tables')], [['addresses'], t('Adapting WordPress: table prefix and addresses')],
  ];
  // Stopped because a person has to choose, with the file still there.
  const asked = !current && past[0]?.choices && q.data.upload?.received === q.data.upload?.size ? past[0] : null;
  return (
    <div className="max-w-3xl space-y-6">
      <Link to={`/environments/${envId}/database`} className="inline-flex items-center gap-1.5 rounded-sm text-sm text-brand-700 hover:underline"><ArrowLeft aria-hidden className="h-4 w-4" />{t('Database')}</Link>
      {current || (sending && !sending.error)
        ? <WorkSteps steps={steps} sending={sending} item={current} source={current?.filename} onStop={() => { stopSending(sqlKey(envId)); void q.refetch(); }} />
        : <Form key={asked?.id ?? 'form'} env={env} upload={q.data.upload} maxMb={q.data.max_mb} error={sending?.error ?? null} choices={asked?.choices ?? null} last={asked} />}
      <section aria-labelledby="dbi-hist">
        <h2 id="dbi-hist" className="mb-2 text-sm font-semibold">{t('Past imports')}</h2>
        {!past.length ? <Empty>{t('No import yet.')}</Empty> : <ul className="space-y-2">{past.map((i: any, n: number) => <Past key={i.id} i={i} envId={envId} last={n === 0 && !current} />)}</ul>}
      </section>
    </div>
  );
}

function Form({ env, upload, maxMb, error, choices, last }: { env: any; upload: any; maxMb: number; error: string | null; choices: string[] | null; last: any }) {
  const envId: number = env.id;
  const [file, setFile] = useState<File | null>(null);
  const [replace, setReplace] = useState<boolean>(last?.replace ?? true);
  const [addresses, setAddresses] = useState<boolean>(last?.addresses ?? true);
  const [prefix, setPrefix] = useState('');
  const [confirm, setConfirm] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['env', envId, 'db-imports'] });
  const whole = upload && upload.received === upload.size;
  const address = env.domains.find((d: string) => !d.endsWith('.localhost')) ?? env.domains[0];
  const production = env.name === 'production';
  const options = { replace, addresses, prefix: prefix || undefined, confirm: confirm || undefined };
  const again = useMutation({ mutationFn: () => post(`/environments/${envId}/database/imports`, { upload_id: upload.id, ...options }), onSettled: refresh });
  const drop = useMutation({ mutationFn: () => api('DELETE', `/environments/${envId}/uploads/${upload.id}`), onSettled: refresh });
  const tooBig = !!file && file.size > maxMb * 1024 * 1024;
  const ready = (file ? !tooBig : whole) && (!production || confirm === 'production') && (!choices || !!file || !!prefix);
  return (
    <section className="card space-y-5 p-5" aria-labelledby="dbi-h">
      <div>
        <h2 id="dbi-h" className="text-sm font-semibold">{choices ? t('Which WordPress should this site use?') : t('Import a database')}</h2>
        <p className="mt-1 max-w-prose text-sm text-stone-600">{choices
          ? t('{name} holds {n} WordPress sites. Nothing was changed yet: choose the one to use, the file does not have to be sent again.', { name: last.filename, n: choices.length })
          : t('Choose the export of the database. Navirack sends it, checks it to its end, saves the current site, then loads the tables.')}</p>
      </div>
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (file) void sendAndLoad(envId, file, options).then(refresh); else again.mutate(); }}>
        {choices && !file && (
          <fieldset><legend className="label">{t('Table prefix')}</legend>
            <div className="space-y-1">{choices.map((p) => (
              <label key={p} className="flex items-center gap-2 text-sm"><input type="radio" name="dbi-prefix" checked={prefix === p} onChange={() => setPrefix(p)} /><span className="font-mono">{p}</span></label>
            ))}</div>
          </fieldset>
        )}
        {whole && !file ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-stone-300 p-4 text-sm">
            <Database aria-hidden className="h-5 w-5 shrink-0 text-brand-700" />
            <div className="min-w-0 flex-1"><p className="font-medium">{t('Already on the server')}</p><p className="break-all text-stone-600"><span className="font-mono text-xs">{upload.filename}</span> · {fmtBytes(upload.size)}</p></div>
            <button type="button" className="btn-ghost" disabled={drop.isPending} onClick={() => drop.mutate()}>{t('Use another file')}</button>
          </div>
        ) : (
          <div className="max-w-xl">
            <FileSlot icon={Database} title={t('Export of the database')} accept=".sql,.gz,.zip" pattern={EXPORT} wrong={t('Database: a .sql, .sql.gz or .zip file is expected')} file={file} onFile={setFile}
              hint={t('A .sql, .sql.gz or .zip file, up to {max}', { max: fmtBytes(maxMb * 1024 * 1024) })} />
            {tooBig && <p role="alert" className="mt-1 text-sm text-red-700">{t('This file is larger than the limit ({max}). The administrator of the server can raise it in Server > Resources.', { max: fmtBytes(maxMb * 1024 * 1024) })}</p>}
            {upload && !whole && !file && <p className="mt-2 text-sm text-stone-600">{t('{name}: {sent} of {size} already sent. Choose the same file to go on from there.', { name: upload.filename, sent: fmtBytes(upload.received), size: fmtBytes(upload.size) })}</p>}
          </div>
        )}
        <div className="space-y-3 text-sm">
          <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
            <span>{t('Replace the whole database')}<span className="block text-xs text-stone-500">{replace ? t('Every table already here is removed first. This is what you want to bring a site back or in.') : t('The tables of the file are added to those already here. A table with the same name is replaced if the file says so.')}</span></span></label>
          <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={addresses} onChange={(e) => setAddresses(e.target.checked)} />
            <span>{t('WordPress: replace the old address of the site by')}{' '}<b className="break-all">https://{address}</b><span className="block text-xs text-stone-500">{t('In the pages, the menus and the settings of the extensions.')}</span></span></label>
          {!choices && <p className="max-w-prose text-stone-600">{t('If the tables have another prefix than the one in wp-config.php, Navirack changes wp-config.php for you.')}</p>}
          <p className="max-w-prose text-stone-600">{t('If something fails, the current site is put back as it was.')}</p>
        </div>
        {production && <div><label className="label" htmlFor="dbi-confirm">{t('Type “{name}” to confirm: this is the site your visitors see', { name: 'production' })}</label>
          <input id="dbi-confirm" className="input max-w-sm" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" required /></div>}
        {error && <div role="alert" className="flex gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /><span>{error} {t('What was already sent is kept: choose the same file again to go on.')}</span></div>}
        <ErrorBox error={again.error ?? drop.error} />
        <button className="btn-primary" disabled={!ready || again.isPending}><Upload aria-hidden className="h-4 w-4" />{file ? t('Send and import') : t('Import')}</button>
      </form>
    </section>
  );
}

function Past({ i, envId, last }: { i: any; envId: number; last: boolean }) {
  const r = i.report;
  const can = useCan();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  // wp-config.php changed with the database: both go back together.
  const scope = r?.formerPrefix ? 'all' : 'database';
  const back = useMutation({ mutationFn: () => post(`/backups/${i.safety_backup_id}/restore`, { scope }),
    onSuccess: () => { setAsking(false); toast(t('Return to the previous state started')); void queryClient.invalidateQueries({ queryKey: ['activity'] }); } });
  return (
    <li className="card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">{i.choices ? <span className="text-xs font-semibold">{t('Choice needed')}</span> : <Status value={i.status} task />}<span className="break-all font-mono text-xs">{i.filename}</span><span className="text-xs text-stone-500">{fmtBytes(i.size)}</span>
        <span className="ml-auto text-xs text-stone-500">{fmtDate(i.created_at)}{i.created_by_name ? ` · ${i.created_by_name}` : ''}</span></div>
      {r && (
        <div className="mt-2 space-y-1 text-stone-700">
          <p>{t('{n} table(s) in the database, imported in {time}.', { n: r.tables, time: elapsed(i.started_at, new Date(i.finished_at).getTime()) })}{r.sqlFile && ` ${t('The archive held several databases: {name} was imported.', { name: r.sqlFile })}`}</p>
          {r.formerPrefix !== undefined && <p>{t('Table prefix in wp-config.php: {old} became {value}.', { old: r.formerPrefix || '?', value: r.prefix })}</p>}
          {r.oldUrl && <p>{r.replacements ? t('Addresses replaced: {old}, {n} place(s) in the database.', { old: r.oldUrl, n: r.replacements }) : t('Addresses already right: {old}.', { old: r.oldUrl })}</p>}
        </div>
      )}
      {i.choices ? <p className="mt-2 text-stone-700">{t('The file holds several WordPress sites ({list}). Nothing was changed.', { list: i.choices.join(', ') })}</p>
        : i.error && <p className="mt-2 text-red-700">{i.error}</p>}
      {last && i.status === 'succeeded' && i.safety_backup_id && can('backups.restore') && (
        <button type="button" className="btn-ghost mt-3" onClick={() => setAsking(true)}><Undo2 aria-hidden className="h-4 w-4" />{t('Back to the state before this import')}</button>
      )}
      <Modal open={asking} onClose={() => setAsking(false)} title={t('Back to the state before this import')}>
        <div className="space-y-4 text-sm text-stone-600">
          <p>{scope === 'all' ? t('The files and the database go back to what they were just before this import: wp-config.php was changed with it.') : t('The database goes back to what it was just before this import. The files are not touched.')} {t('What changed since is replaced; a backup is made first.')}</p>
          <ErrorBox error={back.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setAsking(false)}>{t('Cancel')}</button>
            <button type="button" className="btn-primary" disabled={back.isPending} onClick={() => back.mutate()}>{t('Go back')}</button></div>
        </div>
      </Modal>
    </li>
  );
}
