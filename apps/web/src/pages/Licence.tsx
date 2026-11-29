import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, queryClient } from '../api';
import { ErrorBox, fmtDate, Loading, PageHeader, useToast } from '../components/ui';
import { useMe } from '../me';

const STATE: Record<string, [string, string]> = {
  none: ['Aucune licence', 'bg-stone-100 text-stone-600'],
  invalid: ['Licence refusée', 'bg-red-50 text-red-700'],
  valid: ['Valide', 'bg-emerald-50 text-emerald-700'],
  grace: ['Période de grâce', 'bg-amber-50 text-amber-800'],
  restricted: ['Actions du module désactivées', 'bg-red-50 text-red-700'],
};

/** Licence of the private module (staff): state, expiry, servers used / allowed; install by the super-admin. */
export function LicencePage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery<any>({ queryKey: ['licence'], queryFn: () => api('GET', '/licence') });
  const [text, setText] = useState('');
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['licence'] }); queryClient.invalidateQueries({ queryKey: ['extensions'] }); };
  const install = useMutation({
    mutationFn: () => api('PUT', '/licence', { licence: text }),
    onSuccess: (r: any) => { setText(''); toast(r.restart_required ? 'Licence installée : redémarrez le panneau (gsm restart) pour activer le module' : 'Licence installée'); refresh(); },
  });
  const remove = useMutation({ mutationFn: () => api('DELETE', '/licence'), onSuccess: () => { toast('Licence retirée'); refresh(); } });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  const [label, cls] = STATE[d.state] ?? [d.state, 'bg-stone-100'];
  const l = d.licence;
  const onFile = (f?: File) => { if (f && f.size < 16_384) f.text().then(setText); };
  return (
    <>
      <PageHeader title="Licence" subtitle="Module Hébergeurs : revendeurs, marque blanche, provisionnement (WHMCS). Le reste du panneau est libre et gratuit." />
      <section className="card mb-6 space-y-3 p-4" aria-labelledby="lic-h">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="lic-h" className="text-sm font-semibold">État</h2>
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>{label}</span>
        </div>
        {d.message && <p className="text-sm text-stone-700">{d.message}</p>}
        {d.error && !d.message && <p className="text-sm text-red-700">{d.error}</p>}
        {l && (
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div><dt className="text-xs text-stone-500">Titulaire</dt><dd>{l.licensee}</dd></div>
            <div><dt className="text-xs text-stone-500">Édition</dt><dd>{l.edition}</dd></div>
            <div><dt className="text-xs text-stone-500">Échéance</dt><dd>{fmtDate(l.expires_at)}</dd></div>
            <div><dt className="text-xs text-stone-500">Serveurs utilisés / autorisés</dt><dd className={d.over_limit ? 'font-medium text-red-700' : ''}>{d.servers_used} / {l.max_servers}</dd></div>
            <div><dt className="text-xs text-stone-500">Fonctions</dt><dd>{l.features.join(', ') || '—'}</dd></div>
            <div><dt className="text-xs text-stone-500">Référence</dt><dd className="font-mono text-xs">{l.id}</dd></div>
            {d.grace_until && <div><dt className="text-xs text-stone-500">Fin de la période de grâce</dt><dd>{fmtDate(d.grace_until)}</dd></div>}
          </dl>
        )}
        <p className="text-sm text-stone-600">
          Module : {d.module.present ? <>{d.module.title ?? d.module.name} {d.module.version} — {d.module.loaded ? 'chargé' : `non chargé${d.module.reason ? ` (${d.module.reason})` : ''}`}</> : 'absent de ce serveur'}.
          {d.restart_required && <b> Redémarrez le panneau (gsm restart) pour l'activer.</b>}
        </p>
        <p className="text-xs text-stone-500">Une licence échue ou dépassée n'arrête ni ne ralentit jamais les sites hébergés : après 14 jours de grâce, seules les actions d'administration du module sont désactivées.</p>
      </section>
      {me.role === 'superadmin' && (
        <section className="card space-y-3 p-4" aria-labelledby="lic-i">
          <h2 id="lic-i" className="text-sm font-semibold">Installer une licence</h2>
          <p className="text-sm text-stone-600">Collez le contenu du fichier de licence reçu, ou choisissez le fichier. En ligne de commande : <code className="rounded bg-stone-100 px-1">gsm licence install &lt;fichier&gt;</code>.</p>
          <input type="file" accept=".json,.lic,application/json" aria-label="Fichier de licence" className="text-sm" onChange={(e) => onFile(e.target.files?.[0])} />
          <textarea className="input h-28 font-mono text-xs" aria-label="Contenu de la licence" value={text} onChange={(e) => setText(e.target.value)} placeholder='{"format":"gsm-licence-1", …}' />
          <ErrorBox error={install.error ?? remove.error} />
          <div className="flex gap-2">
            <button className="btn-primary" disabled={!text.trim() || install.isPending} onClick={() => install.mutate()}>Installer</button>
            {d.state !== 'none' && <button className="btn-danger" disabled={remove.isPending} onClick={() => { if (confirm('Retirer la licence ? Les actions d\'administration du module seront désactivées (les sites ne sont pas touchés).')) remove.mutate(); }}>Retirer la licence</button>}
          </div>
        </section>
      )}
    </>
  );
}
