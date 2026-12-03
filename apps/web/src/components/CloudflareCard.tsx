import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleDashed, ShieldCheck, Trash2 } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, useToast } from './ui';

const SSL: Record<string, [string, string]> = {
  strict: ['Full (strict)', 'bg-emerald-50 text-emerald-800'],
  full: ['Full, certificat non vérifié', 'bg-amber-50 text-amber-800'],
  flexible: ['Flexible, en clair jusqu\'au serveur', 'bg-red-50 text-red-800'],
  off: ['SSL désactivé', 'bg-red-50 text-red-800'],
};
const fmtDay = (d: string) => new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

function Check({ ok, pending, children }: { ok: boolean; pending?: boolean; children: React.ReactNode }) {
  const Icon = ok ? CheckCircle2 : pending ? CircleDashed : CircleAlert;
  return <span className={`inline-flex items-center gap-1 ${ok ? 'text-emerald-700' : pending ? 'text-stone-500' : 'text-amber-700'}`}><Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />{children}</span>;
}

/**
 * Cloudflare widget of a site's Domains tab: for each Cloudflare zone holding its domains, where they point,
 * whether they go through Cloudflare's proxy, the origin certificate on the server, and the zone's SSL mode.
 * One button sets the whole chain up for "Full (strict)".
 */
export function CloudflareCard({ envId }: { envId: number }) {
  const toast = useToast();
  const key = ['env', envId, 'cloudflare'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/environments/${envId}/cloudflare`), retry: false });
  const [result, setResult] = useState<Record<number, any>>({});
  // Per zone: certificate kind, and whether names go through Cloudflare's proxy (Let's Encrypt only).
  const [choice, setChoice] = useState<Record<number, { kind: 'origin' | 'letsencrypt'; proxied: boolean }>>({});
  const refresh = () => { queryClient.invalidateQueries({ queryKey: key }); queryClient.invalidateQueries({ queryKey: ['env', envId, 'domains'] }); };
  const strict = useMutation({
    mutationFn: (b: { zone_id: number; confirm_zone?: boolean; kind?: string; proxied?: boolean }) => post(`/environments/${envId}/cloudflare/strict`, b),
    onSuccess: (r: any, b) => {
      setResult((x) => ({ ...x, [b.zone_id]: r }));
      if (r.status === 'ok') toast('Chiffrement de bout en bout actif : Full (strict)');
      refresh();
    },
  });
  const remove = useMutation({ mutationFn: (cid: number) => api('DELETE', `/environments/${envId}/cloudflare/certs/${cid}`), onSuccess: () => { toast('Certificat retiré et révoqué'); refresh(); } });
  const sync = useMutation({ mutationFn: () => post(`/environments/${envId}/cloudflare/sync`), onSuccess: (r: any) => { toast(`${r.installed} certificat(s) réinstallé(s) sur le serveur`); refresh(); } });

  // Collaborators without access to the client's DNS do not see the card.
  if (q.error && [403, 404].includes((q.error as any).status)) return null;
  const d = q.data;
  return (
    <section className="card p-4" aria-labelledby="cf-card-h">
      <div className="mb-1 flex items-center gap-2"><ShieldCheck className="h-4 w-4 text-brand-700" aria-hidden /><h3 id="cf-card-h" className="text-sm font-semibold">Cloudflare : chiffrement de bout en bout</h3></div>
      <p className="mb-3 text-sm text-stone-600">En mode Full (strict), Cloudflare chiffre aussi la liaison jusqu'au serveur et vérifie son certificat. Le panneau installe ce certificat sur le serveur du site, sans le redémarrer : un certificat d'origine Cloudflare (15 ans, reconnu par Cloudflare seulement) ou un certificat Let's Encrypt (reconnu partout, validé par le DNS et renouvelé automatiquement).</p>
      {!d ? <ErrorBox error={q.error} /> : (
        <div className="space-y-4">
          {!d.supported && <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm text-stone-600">Ce serveur n'utilise pas le proxy GSM : les certificats d'origine ne peuvent pas y être installés.</p>}
          {d.zones.length === 0 && <p className="text-sm text-stone-600">Aucun domaine de ce site n'est dans une zone Cloudflare connectée. <Link to="/dns" className="text-brand-700 hover:underline">Connecter Cloudflare</Link></p>}
          {d.zones.map((z: any) => {
            const [sslLabel, sslTone] = SSL[z.ssl] ?? [z.ssl ?? 'inconnu', 'bg-stone-100 text-stone-700'];
            const done = z.ssl === 'strict' && z.domains.every((x: any) => x.pointed && (x.proxied || x.cert?.kind === 'letsencrypt') && x.cert?.installed);
            const r = result[z.id];
            const ch = choice[z.id] ?? { kind: 'origin', proxied: true };
            const setCh = (v: Partial<typeof ch>) => setChoice((x) => ({ ...x, [z.id]: { ...ch, ...v } }));
            const run = (confirm_zone = false) => strict.mutate({ zone_id: z.id, confirm_zone, kind: ch.kind, proxied: ch.kind === 'origin' ? true : ch.proxied });
            const busy = strict.isPending && strict.variables?.zone_id === z.id;
            return (
              <div key={z.id} className="rounded-lg border border-stone-200">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 px-3 py-2">
                  <span className="font-medium">{z.name}</span>
                  {z.ssl && <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${sslTone}`}>{sslLabel}</span>}
                </div>
                {z.error && <p className="px-3 py-2 text-sm text-red-700">{z.error}</p>}
                <ul className="divide-y divide-stone-100">
                  {z.domains.map((x: any) => (
                    <li key={x.domain} className="flex flex-col gap-1 px-3 py-2 text-xs">
                      <span className="break-all text-sm font-medium text-stone-900">{x.domain}</span>
                      <span className="flex flex-wrap gap-x-4 gap-y-1">
                        <Check ok={x.pointed}>{x.pointed ? `Pointe vers ${d.target}` : x.records.length ? `Pointe vers ${x.records.map((y: any) => y.content).join(', ')}` : 'Aucun enregistrement'}</Check>
                        <Check ok={x.proxied || x.cert?.kind === 'letsencrypt'}>{x.proxied ? 'Proxy Cloudflare' : 'Hors proxy'}</Check>
                        <Check ok={!!x.cert?.installed} pending={x.cert && x.cert.installed === null}>{x.cert ? (x.cert.installed === false ? 'Certificat absent du serveur' : `${x.cert.kind === 'letsencrypt' ? 'Let\'s Encrypt' : 'Certificat d\'origine'} jusqu'au ${fmtDay(x.cert.not_after)}`) : 'Pas de certificat sur le serveur'}</Check>
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="space-y-2 border-t border-stone-100 px-3 py-2">
                  {r?.status === 'confirm' ? (
                    <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
                      <p>Le mode SSL vaut pour toute la zone. Ces noms passent aussi par Cloudflare mais sont hébergés ailleurs : leur serveur devra présenter un certificat valide, sinon ils afficheront l'erreur 526.</p>
                      <p className="mt-1 break-all font-mono text-xs">{r.others.join(', ')}</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button className="btn-primary" disabled={busy} onClick={() => run(true)}>Passer quand même la zone en strict</button>
                        <button className="btn-ghost" onClick={() => setResult((x) => ({ ...x, [z.id]: undefined }))}>Annuler</button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-end gap-3">
                      <div><label className="label" htmlFor={`cf-kind-${z.id}`}>Certificat</label>
                        <select id={`cf-kind-${z.id}`} className="input w-64" value={ch.kind} onChange={(e) => setCh({ kind: e.target.value as 'origin' | 'letsencrypt' })}>
                          <option value="origin">Origine Cloudflare (15 ans)</option>
                          <option value="letsencrypt">Let's Encrypt (reconnu partout)</option>
                        </select></div>
                      {ch.kind === 'letsencrypt' && <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={ch.proxied} onChange={(e) => setCh({ proxied: e.target.checked })} />Passer par le proxy Cloudflare</label>}
                      <button className={done ? 'btn-ghost' : 'btn-primary'} disabled={busy || !d.supported} onClick={() => run()}>
                        {busy ? 'Mise en place…' : done ? 'Réappliquer' : 'Activer Full (strict)'}
                      </button>
                    </div>
                  )}
                  {r?.steps?.length > 0 && (
                    <ol className="space-y-1 text-xs">
                      {r.steps.map((s: any) => <li key={s.step}><Check ok={s.ok}>{s.detail}</Check></li>)}
                    </ol>
                  )}
                  {busy || <ErrorBox error={strict.variables?.zone_id === z.id ? strict.error : null} />}
                </div>
              </div>
            );
          })}
          {d.outside.length > 0 && d.zones.length > 0 && <p className="text-xs text-stone-500">Hors Cloudflare : {d.outside.join(', ')} (certificat Let's Encrypt habituel).</p>}
          {d.certs.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer text-stone-600">Certificats de ce site ({d.certs.length})</summary>
              <ul className="mt-2 space-y-1">
                {d.certs.map((c: any) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="break-all">{c.kind === 'letsencrypt' ? 'Let\'s Encrypt' : 'Origine Cloudflare'} · {c.domains.join(', ')} · jusqu'au {fmtDay(c.not_after)}</span>
                    <button className="rounded-md p-1 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={`Retirer le certificat de ${c.domains.join(', ')}`} disabled={remove.isPending}
                      onClick={() => { if (confirm('Retirer ce certificat ? Un certificat d\'origine est aussi révoqué chez Cloudflare. Si la zone reste en Full (strict), ces domaines afficheront l\'erreur 526 tant qu\'un autre certificat valide n\'est pas en place.')) remove.mutate(c.id); }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
              <button className="mt-2 text-xs text-brand-700 hover:underline" disabled={sync.isPending} onClick={() => sync.mutate()}>Réinstaller sur le serveur (après un déplacement du site)</button>
              <ErrorBox error={remove.error ?? sync.error} />
            </details>
          )}
        </div>
      )}
    </section>
  );
}
