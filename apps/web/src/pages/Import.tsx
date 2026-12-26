/**
 * Bringing an existing site here. Two ways, each with its address: from this computer (the files in a ZIP and the
 * database beside it), or from an archive already on the server or on the web (a full cPanel backup).
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleAlert, Database, FileArchive, Server, Upload } from 'lucide-react';
import { ApiError, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Status, useToast } from '../components/ui';
import { SectionTabs } from '../components/SectionTabs';
import { FileSlot, WorkSteps, type Step } from '../components/Transfer';
import { sendAndImport, siteKey, stopSending, useSending, type Sending } from '../pieces';
import { t } from '../i18n';

const ARCHIVE = /\.(tar|tar\.gz|tgz|zip)$/i;
const DATABASE = /\.(sql|gz|zip)$/i;
const KIND: Record<string, string> = { cpanel: t('Full cPanel backup'), wordpress: t('WordPress site'), files: t('Site') };
const active = (i: any) => i.status === 'queued' || i.status === 'running';

export function ImportTab({ env, view }: { env: any; view?: string }) {
  const envId: number = env.id;
  const base = `/environments/${envId}/import`;
  const list = useQuery({ queryKey: ['env', envId, 'imports'], queryFn: () => get(`/environments/${envId}/imports`),
    refetchInterval: (q) => (q.state.data ?? []).some(active) ? 2000 : false });
  const sending = useSending(siteKey(envId));
  const current = (list.data ?? []).find(active);
  // The end of an import changes the site itself: its menu (WordPress), its state.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !current) void queryClient.invalidateQueries({ queryKey: ['env', envId] });
    wasRunning.current = !!current;
  }, [current, envId]);
  const past = (list.data ?? []).filter((i: any) => !active(i));
  return (
    <div className="space-y-6">
      <SectionTabs active={view === 'archive' ? 'archive' : 'computer'} label={t('Import a site')} tabs={[
        { key: 'computer', label: t('From my computer'), to: base, icon: Upload },
        { key: 'archive', label: t('cPanel archive or link'), to: `${base}/archive`, icon: Server },
      ]} />
      {current || (sending && !sending.error) ? <Progress envId={envId} sending={sending} item={current} database={!!env.database} />
        : view === 'archive' ? <FromArchive env={env} /> : <FromComputer env={env} error={sending?.error ?? null} />}
      <section aria-labelledby="imp-hist">
        <h2 id="imp-hist" className="mb-2 text-sm font-semibold">{t('Past imports')}</h2>
        {!past.length ? <Empty>{t('No import yet.')}</Empty> : <ul className="space-y-2">{past.map((i: any) => <Past key={i.id} i={i} envId={envId} />)}</ul>}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- the two forms
function Confirm({ name, value, onChange }: { name: string; value: string; onChange: (v: string) => void }) {
  return (
    <div><label className="label" htmlFor="imp-confirm">{t('Type “{name}” to confirm: the current content of this environment is replaced', { name })}</label>
      <input id="imp-confirm" className="input max-w-sm" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" required /></div>
  );
}

function FromComputer({ env, error }: { env: any; error: string | null }) {
  const [files, setFiles] = useState<File | null>(null);
  const [base, setBase] = useState<File | null>(null);
  const [confirm, setConfirm] = useState('');
  const hasDb = !!env.database;
  const address = env.domains.find((d: string) => !d.endsWith('.localhost')) ?? env.domains[0];
  const start = () => void sendAndImport(env.id, [{ purpose: 'files' as const, file: files! }, ...(base ? [{ purpose: 'database' as const, file: base }] : [])], confirm);
  // A cPanel backup holds its database.
  const whole = !!files && /^(cpmove-|backup-).*\.(tar|tar\.gz|tgz)$/i.test(files.name);
  return (
    <section className="card space-y-5 p-5" aria-labelledby="imp-h">
      <div>
        <h2 id="imp-h" className="text-sm font-semibold">{t('Import an existing site')}</h2>
        <p className="mt-1 max-w-prose text-sm text-stone-600">{hasDb
          ? t('Choose the files of the site and its database. Navirack sends them, checks them, saves the current site, puts the new one online and connects it to its database.')
          : t('Choose the files of the site. Navirack sends them, checks them, saves the current site and puts the new one online.')}</p>
      </div>
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); start(); }}>
        <div className={`grid gap-4 ${hasDb ? 'lg:grid-cols-2' : 'max-w-xl'}`}>
          <FileSlot icon={FileArchive} title={t('Files of the site')} accept=".zip,.tar,.tgz,.gz" pattern={ARCHIVE} wrong={t('Files of the site: a .zip, .tar.gz or .tar archive is expected')} file={files} onFile={setFiles}
            hint={hasDb ? t('A .zip of the folder that holds the site, often called public_html or www') : t('A .zip of the folder that holds index.html')} />
          {hasDb && <FileSlot icon={Database} title={t('Database')} accept=".sql,.gz,.zip" pattern={DATABASE} wrong={t('Database: a .sql, .sql.gz or .zip file is expected')} file={base} onFile={setBase} optional={whole}
            hint={whole ? t('Not needed: a full cPanel backup already holds it') : t('The export of the database: .sql, .sql.gz, or a second .zip')} />}
        </div>
        <div className="max-w-prose space-y-1 text-sm text-stone-600">
          {hasDb && <p>{t('WordPress: every address of the old site is replaced by')}{' '}<b className="break-all text-stone-800">https://{address}</b>. <Link className="text-brand-700 underline" to={`/environments/${env.id}/domains`}>{t('Change the domain first')}</Link></p>}
          {hasDb && <p>{t('Another PHP site: its files and its database are put in place. You then enter the new database access in its settings file; it is shown on the')}{' '}<Link className="text-brand-700 underline" to={`/environments/${env.id}/database`}>{t('Database page')}</Link>.</p>}
          <p>{t('Your visitors do not see the site while its database is loading: a few minutes for a large one.')} {t('If something fails, the current site is put back as it was.')}</p>
        </div>
        <Confirm name={env.name} value={confirm} onChange={setConfirm} />
        {error && <div role="alert" className="flex gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /><span>{error} {t('What was already sent is kept: choose the same files again to go on.')}</span></div>}
        <button className="btn-primary" disabled={!files || confirm !== env.name}><Upload aria-hidden className="h-4 w-4" />{t('Send and import')}</button>
      </form>
    </section>
  );
}

function FromArchive({ env }: { env: any }) {
  const envId: number = env.id;
  const toast = useToast();
  // Archives already uploaded by SFTP into /import.
  const found = useQuery({ queryKey: ['env', envId, 'import-archives'], retry: false,
    queryFn: () => get(`/environments/${envId}/files?path=${encodeURIComponent('/import')}`).then((r: any) => r.entries).catch((e) => { if (e instanceof ApiError && e.status === 404) return []; throw e; }) });
  const archives = (found.data ?? []).filter((f: any) => f.type === 'file' && ARCHIVE.test(f.name));
  const [source, setSource] = useState('');
  const [confirm, setConfirm] = useState('');
  const run = useMutation({
    mutationFn: () => post(`/environments/${envId}/import`, { source: source.trim(), confirm }),
    onSuccess: () => { toast(t('Import started')); setConfirm(''); void queryClient.invalidateQueries({ queryKey: ['env', envId, 'imports'] }); },
  });
  return (
    <section className="card space-y-4 p-5" aria-labelledby="imp-h">
      <div className="max-w-prose space-y-2 text-sm text-stone-600">
        <h2 id="imp-h" className="text-sm font-semibold text-stone-900">{t('Import an existing site')}</h2>
        <p>{t('For a full cPanel backup (cpmove-….tar.gz or backup-….tar.gz), or an archive that holds both the files of the site and its .sql export.')}</p>
        <p>{t('Give its download link, or put it in the /import folder of the site by')}{' '}<Link className="text-brand-700 underline" to={`/environments/${envId}/access`}>SFTP</Link>.</p>
      </div>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); run.mutate(); }}>
        {archives.length > 0 && (
          <fieldset><legend className="label">{t('Archives found in /import')}</legend>
            <div className="space-y-1">{archives.map((f: any) => (
              <label key={f.name} className="flex items-center gap-2 text-sm"><input type="radio" name="imp-src" checked={source === `/import/${f.name}`} onChange={() => setSource(`/import/${f.name}`)} />
                <span className="break-all font-mono">{f.name}</span><span className="text-xs text-stone-500">{fmtBytes(f.size)}</span></label>
            ))}</div></fieldset>
        )}
        <div><label className="label" htmlFor="imp-source">{t('Archive (path in the site or https:// link)')}</label>
          <input id="imp-source" className="input font-mono" placeholder="/import/cpmove-monsite.tar.gz" value={source} onChange={(e) => setSource(e.target.value)} required /></div>
        <Confirm name={env.name} value={confirm} onChange={setConfirm} />
        <ErrorBox error={run.error} />
        <button className="btn-primary" disabled={run.isPending || confirm !== env.name || !source.trim()}>{t('Import')}</button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------- under way
function Progress({ envId, sending, item, database }: { envId: number; sending?: Sending; item: any; database: boolean }) {
  // Several phases of the operation (services/op-progress.ts) can make one step here.
  const steps: Step[] = [
    ...(sending ? [[['send'], t('Sending the files')] as Step] : []),
    [['fetch', 'extract'], t('Checking')], [['safety'], t('Backup of the current site')], [['files'], t('Files put in place')],
    ...(database ? [[['database'], t('Database loaded')], [['addresses'], t('Addresses replaced')]] as Step[] : []),
    [['check'], t('Last check of the site')],
  ];
  return <WorkSteps steps={steps} sending={sending} item={item} source={item?.source} onStop={() => stopSending(siteKey(envId))} />;
}

// ---------------------------------------------------------------------------------------------------- what happened
/** What the server noticed about the site, in words (agent/importer.go, notes). */
const NOTES: Record<string, (v: string) => string> = {
  'links-skipped': (v) => t('{n} link(s) or special file(s) of the archive left out, for safety.', { n: v }),
  'several-sql': (v) => t('The archive held several databases: {name} was imported.', { name: v }),
  'only-folder': (v) => t('The archive held other folders: only “{name}” was put online.', { name: v }),
  'sql-ignored': () => t('This site has no database: the .sql file of the archive was left out.'),
  'database-kept': () => t('No database was sent: the one already here was kept.'),
  'prefix-corrected': (v) => t('The table prefix of wp-config.php did not match the database: it is now {value}.', { value: v }),
  'host-lines-off': (v) => t('{name}: the lines made for the old host were turned off (kept as comments).', { name: v }),
  'object-cache-off': () => t('The object cache of the old host was turned off. Turn it on again from its plugin if you add Redis here.'),
  'core-added': () => t('The WordPress files were missing from the archive: the current version was installed.'),
  'config-added': () => t('wp-config.php was missing: a new one was written.'),
  'config-missing': (v) => t('wp-config.php does not hold these settings: {value}. Check it.', { value: v }),
  'htaccess-added': () => t('.htaccess was missing (hidden files are often left out of a ZIP): the one of WordPress was written.'),
  'htaccess-old-address': (v) => t('.htaccess still names {name}: check its redirects, or your visitors may be sent to the old site.', { name: v }),
  multisite: () => t('This WordPress is a network of sites: check the address of each site in its network settings.'),
  'address-unknown': () => t('The old address was not found in the database: no address was replaced.'),
  'settings-by-hand': () => t('The database is loaded. This is not a WordPress site: enter the new database access and the new address in its settings file.'),
};

function Past({ i, envId }: { i: any; envId: number }) {
  const r = i.report;
  const notes: string[] = [...(r?.notes ?? []).map((n: any) => NOTES[n.code]?.(n.value ?? '')).filter(Boolean), ...(r?.warnings ?? [])];
  return (
    <li className="card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2"><Status value={i.status} task /><span className="break-all font-mono text-xs">{i.source}</span>
        <span className="ml-auto text-xs text-stone-500">{fmtDate(i.created_at)}{i.created_by_name ? ` · ${i.created_by_name}` : ''}</span></div>
      {r && (
        <div className="mt-2 space-y-1 text-stone-700">
          <p>{KIND[r.kind] ?? r.kind} · {t('{n} file(s)', { n: r.files })}, {fmtBytes(r.bytes)}{r.sqlFile && ` · ${r.sqlFile === '-' ? t('database imported') : t('database imported from {name}', { name: r.sqlFile })}`}</p>
          {r.oldUrl && <p>{r.replacements ? t('Addresses replaced: {old}, {n} place(s) in the database.', { old: r.oldUrl, n: r.replacements }) : t('Addresses already right: {old}.', { old: r.oldUrl })}</p>}
          {notes.length > 0 && <ul className="list-disc space-y-0.5 pl-5 text-stone-600">{notes.map((w) => <li key={w}>{w}</li>)}</ul>}
        </div>
      )}
      {i.error && <p className="mt-2 text-red-700">{i.error}</p>}
      {i.safety_backup_id && <p className="mt-2 text-xs text-stone-500">{t('The site as it was before is kept in the')}{' '}<Link className="underline" to={`/environments/${envId}/backups`}>{t('backups')}</Link>.</p>}
    </li>
  );
}
