import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ApiError, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtBytes, fmtDate, Status, useToast } from '../components/ui';
import { t } from '../i18n';

const ARCHIVE = /\.(tar|tar\.gz|tgz|zip)$/i;
const KIND: Record<string, string> = { cpanel: t('Full cPanel backup'), wordpress: 'Site WordPress', files: 'Site (fichiers seuls)' };

/** Imports a cPanel full backup or a site archive into this environment (replaces its content). */
export function ImportTab({ envId, envName }: { envId: number; envName: string }) {
  const toast = useToast();
  const list = useQuery({ queryKey: ['env', envId, 'imports'], queryFn: () => get(`/environments/${envId}/imports`),
    refetchInterval: (q) => (q.state.data ?? []).some((i: any) => i.status === 'queued' || i.status === 'running') ? 3000 : false });
  // Archives already uploaded by SFTP into /import.
  const found = useQuery({ queryKey: ['env', envId, 'import-archives'], retry: false,
    queryFn: () => get(`/environments/${envId}/files?path=${encodeURIComponent('/import')}`).then((r: any) => r.entries).catch((e) => { if (e instanceof ApiError && e.status === 404) return []; throw e; }) });
  const archives = (found.data ?? []).filter((f: any) => f.type === 'file' && ARCHIVE.test(f.name));
  const [source, setSource] = useState('');
  const [confirm, setConfirm] = useState('');
  const run = useMutation({
    mutationFn: () => post(`/environments/${envId}/import`, { source: source.trim(), confirm }),
    onSuccess: () => { toast(t('Import started: a safety backup is made first')); setConfirm(''); queryClient.invalidateQueries({ queryKey: ['env', envId, 'imports'] }); },
  });
  const busy = (list.data ?? []).some((i: any) => i.status === 'queued' || i.status === 'running');
  return (
    <div className="space-y-6">
      <section className="card space-y-4 p-4" aria-labelledby="imp-h">
        <div>
          <h2 id="imp-h" className="text-sm font-semibold">{t('Import an existing site')}</h2>
          <p className="mt-1 text-sm text-stone-600">{t('Full cPanel backup (')}<span className="font-mono">cpmove-….tar.gz</span>, <span className="font-mono">backup-….tar.gz</span>) ou archive d'un site WordPress, PHP ou statique (.tar, .tar.gz, .zip) avec son export .sql.
            Les fichiers remplacent ceux de <b>{envName}</b>, la base est importée, WordPress est rebranché sur sa nouvelle base et sa nouvelle adresse. Une sauvegarde est faite avant ; en cas d'échec, tout est remis en l'état.</p>
        </div>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-stone-700">
          <li>Déposez l'archive dans le dossier <span className="font-mono">/import</span> du site, par <Link className="text-brand-700 underline" to={`/environments/${envId}/access`}>SFTP</Link>, ou collez un lien https:// de téléchargement (lien temporaire de préférence).</li>
          <li>Choisissez-la ci-dessous et confirmez avec le nom de l'environnement.</li>
        </ol>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); run.mutate(); }}>
          {archives.length > 0 && (
            <fieldset><legend className="label">{t('Archives found in /import')}</legend>
              <div className="space-y-1">{archives.map((f: any) => (
                <label key={f.name} className="flex items-center gap-2 text-sm"><input type="radio" name="imp-src" checked={source === `/import/${f.name}`} onChange={() => setSource(`/import/${f.name}`)} />
                  <span className="font-mono">{f.name}</span><span className="text-xs text-stone-500">{fmtBytes(f.size)}</span></label>
              ))}</div></fieldset>
          )}
          <div><label className="label" htmlFor="imp-source">{t('Archive (path in the site or https:// link)')}</label>
            <input id="imp-source" className="input font-mono" placeholder="/import/cpmove-monsite.tar.gz" value={source} onChange={(e) => setSource(e.target.value)} required /></div>
          <div><label className="label" htmlFor="imp-confirm">Tapez « {envName} » pour confirmer le remplacement</label>
            <input id="imp-confirm" className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" required /></div>
          <ErrorBox error={run.error} />
          <button className="btn-primary" disabled={run.isPending || busy || confirm !== envName || !source.trim()}>{busy ? 'Import en cours…' : 'Importer'}</button>
        </form>
      </section>
      <section aria-labelledby="imp-hist">
        <h2 id="imp-hist" className="mb-2 text-sm font-semibold">Imports</h2>
        {!list.data?.length ? <Empty>Aucun import pour l'instant.</Empty> : (
          <ul className="space-y-2">{list.data.map((i: any) => (
            <li key={i.id} className="card p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2"><Status value={i.status} task /><span className="break-all font-mono text-xs">{i.source}</span>
                <span className="ml-auto text-xs text-stone-500">{fmtDate(i.created_at)}{i.created_by_name ? ` · ${i.created_by_name}` : ''}</span></div>
              {i.report && (
                <div className="mt-2 text-stone-700">{KIND[i.report.kind] ?? i.report.kind} · {i.report.files} fichier(s), {fmtBytes(i.report.bytes)}
                  {i.report.sqlFile && <>{' '}{t('· database imported from')}{' '}<span className="font-mono text-xs">{i.report.sqlFile}</span></>}
                  {i.report.oldUrl && <>{' '}{t('· addresses replaced from')}{' '}<span className="font-mono text-xs">{i.report.oldUrl}</span> ({i.report.replacements})</>}
                  {i.report.tablePrefix && <>{' '}{t('· prefix')}{' '}<span className="font-mono text-xs">{i.report.tablePrefix}</span></>}
                  {i.report.warnings?.length > 0 && <ul className="mt-1 list-disc pl-5 text-amber-800">{i.report.warnings.map((w: string) => <li key={w}>{w}</li>)}</ul>}
                </div>
              )}
              {i.error && <div className="mt-2 text-red-700">{i.error}</div>}
              {i.safety_backup_id && <div className="mt-1 text-xs text-stone-500">{t('Safety backup kept (tab')}{' '}<Link className="underline" to={`/environments/${envId}/backups`}>Sauvegardes</Link>).</div>}
            </li>
          ))}</ul>
        )}
      </section>
    </div>
  );
}
