import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleDashed, FileKey2, ShieldCheck, Trash2 } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, useToast } from './ui';
import { t } from '../i18n';

const SSL: Record<string, [string, string]> = {
  strict: ['Full (strict)', 'bg-emerald-50 text-emerald-800'],
  full: [t('Full, certificate not verified'), 'bg-amber-50 text-amber-800'],
  flexible: [t('Flexible, unencrypted up to the server'), 'bg-red-50 text-red-800'],
  off: [t('SSL off'), 'bg-red-50 text-red-800'],
};
const KIND: Record<string, string> = { letsencrypt: 'Let\'s Encrypt', cloudflare_origin: t('Cloudflare origin'), manual: t('Imported') };
const fmtDay = (d: string) => new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

/** A certificate and its key pasted by the user, for the site's domains it covers: no DNS token needed. */
function ManualCert({ envId, onDone }: { envId: number; onDone: () => void }) {
  const toast = useToast();
  const [cert, setCert] = useState('');
  const [key, setKey] = useState('');
  const m = useMutation({
    mutationFn: () => post(`/environments/${envId}/certs/manual`, { cert, key }),
    onSuccess: (r: any) => { setCert(''); setKey(''); toast(t('Certificate installed for {value}', { value: r.domains.join(', ') })); onDone(); },
  });
  return (
    <details className="rounded-lg border border-stone-200">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm font-medium"><FileKey2 className="h-4 w-4 text-brand-700" aria-hidden />{t('Import a certificate by hand')}</summary>
      <div className="space-y-3 border-t border-stone-100 px-3 py-3">
        <p className="text-sm text-stone-600">{t('Without a Cloudflare token: in the Cloudflare dashboard, SSL/TLS → Origin Server → Create Certificate (PEM format), then paste the certificate and its private key here. Any other certificate works too. It covers the site\'s domains it names; the zone then goes in Full (strict) in Cloudflare.')}</p>
        <div><label className="label" htmlFor={`mc-cert-${envId}`}>{t('Certificate (PEM)')}</label>
          <textarea id={`mc-cert-${envId}`} className="input h-28 font-mono text-xs" spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" value={cert} onChange={(e) => setCert(e.target.value)} /></div>
        <div><label className="label" htmlFor={`mc-key-${envId}`}>{t('Private key (PEM)')}</label>
          <textarea id={`mc-key-${envId}`} className="input h-28 font-mono text-xs" spellCheck={false} autoComplete="off" placeholder="-----BEGIN PRIVATE KEY-----" value={key} onChange={(e) => setKey(e.target.value)} />
          <p className="mt-1 text-xs text-stone-500">{t('The key is encrypted in the panel and never shown again.')}</p></div>
        <button className="btn-primary" disabled={m.isPending || !cert.trim() || !key.trim()} onClick={() => m.mutate()}>{m.isPending ? t('Installing…') : t('Install the certificate')}</button>
        <ErrorBox error={m.error} />
      </div>
    </details>
  );
}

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
      if (r.status === 'ok') toast(t('End-to-end encryption on: Full (strict)'));
      refresh();
    },
  });
  const remove = useMutation({ mutationFn: (cid: number) => api('DELETE', `/environments/${envId}/cloudflare/certs/${cid}`), onSuccess: () => { toast(t('Certificate removed and revoked')); refresh(); } });
  const sync = useMutation({ mutationFn: () => post(`/environments/${envId}/cloudflare/sync`), onSuccess: (r: any) => { toast(t('{installed} certificate(s) reinstalled on the server', { installed: r.installed })); refresh(); } });

  // Collaborators without access to the client's DNS do not see the card.
  if (q.error && [403, 404].includes((q.error as any).status)) return null;
  const d = q.data;
  return (
    <section className="card p-4" aria-labelledby="cf-card-h">
      <div className="mb-1 flex items-center gap-2"><ShieldCheck className="h-4 w-4 text-brand-700" aria-hidden /><h3 id="cf-card-h" className="text-sm font-semibold">{t('Cloudflare: end-to-end encryption')}</h3></div>
      <p className="mb-3 text-sm text-stone-600">{t('In Full (strict) mode, Cloudflare also encrypts the link to the server and checks its certificate. The panel installs that certificate on the site\'s server without restarting it: a Cloudflare origin certificate (15 years, trusted by Cloudflare only) or a Let\'s Encrypt certificate (trusted everywhere, validated through DNS and renewed automatically).')}</p>
      {!d ? <ErrorBox error={q.error} /> : (
        <div className="space-y-4">
          {!d.supported && <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm text-stone-600">Ce serveur n'utilise pas le proxy Navirack : les certificats d'origine ne peuvent pas y être installés.</p>}
          {d.zones.length === 0 && <p className="text-sm text-stone-600">{t('Automatic mode: no domain of this site is in a connected Cloudflare zone.')} <Link to="/dns" className="text-brand-700 hover:underline">{t('Connect Cloudflare')}</Link> {t('Or import your certificate by hand below.')}</p>}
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
                        <Check ok={x.pointed}>{x.pointed ? t('Points to {target}', { target: d.target }) : x.records.length ? t('Points to {value}', { value: x.records.map((y: any) => y.content).join(', ') }) : 'Aucun enregistrement'}</Check>
                        <Check ok={x.proxied || x.cert?.kind === 'letsencrypt'}>{x.proxied ? 'Proxy Cloudflare' : 'Hors proxy'}</Check>
                        <Check ok={!!x.cert?.installed} pending={x.cert && x.cert.installed === null}>{x.cert ? (x.cert.installed === false ? t('Certificate missing from the server') : x.cert.kind === 'letsencrypt' ? t('Let\'s Encrypt until {value}', { value: fmtDay(x.cert.not_after) }) : x.cert.kind === 'manual' ? t('Imported certificate until {value}', { value: fmtDay(x.cert.not_after) }) : t('Origin certificate until {value}', { value: fmtDay(x.cert.not_after) })) : t('No certificate on the server')}</Check>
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
                        <button className="btn-primary" disabled={busy} onClick={() => run(true)}>{t('Switch the zone to strict anyway')}</button>
                        <button className="btn-ghost" onClick={() => setResult((x) => ({ ...x, [z.id]: undefined }))}>{t('Cancel')}</button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-end gap-3">
                      <div><label className="label" htmlFor={`cf-kind-${z.id}`}>{t('Certificate')}</label>
                        <select id={`cf-kind-${z.id}`} className="input w-64" value={ch.kind} onChange={(e) => setCh({ kind: e.target.value as 'origin' | 'letsencrypt' })}>
                          <option value="origin">{t('Cloudflare origin (15 years)')}</option>
                          <option value="letsencrypt">{t('Let\'s Encrypt (trusted everywhere)')}</option>
                        </select></div>
                      {ch.kind === 'letsencrypt' && <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={ch.proxied} onChange={(e) => setCh({ proxied: e.target.checked })} />{t('Go through the Cloudflare proxy')}</label>}
                      <button className={done ? 'btn-ghost' : 'btn-primary'} disabled={busy || !d.supported} onClick={() => run()}>
                        {busy ? 'Mise en place…' : done ? t('Reapply') : 'Activer Full (strict)'}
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
          {d.supported && <ManualCert envId={envId} onDone={refresh} />}
          {d.outside.length > 0 && d.zones.length > 0 && <p className="text-xs text-stone-500">Hors Cloudflare : {d.outside.join(', ')} (certificat Let's Encrypt habituel).</p>}
          {d.certs.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer text-stone-600">Certificats de ce site ({d.certs.length})</summary>
              <ul className="mt-2 space-y-1">
                {d.certs.map((c: any) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="break-all">{KIND[c.kind] ?? c.kind} · {c.domains.join(', ')} · jusqu'au {fmtDay(c.not_after)}</span>
                    <button className="rounded-md p-1 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={t('Remove the certificate of {value}', { value: c.domains.join(', ') })} disabled={remove.isPending}
                      onClick={() => { if (confirm(t('Remove this certificate? An origin certificate is also revoked at Cloudflare. If the zone stays in Full (strict), these domains will show error 526 until another valid certificate is in place.'))) remove.mutate(c.id); }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
              <button className="mt-2 text-xs text-brand-700 hover:underline" disabled={sync.isPending} onClick={() => sync.mutate()}>{t('Reinstall on the server (after moving the site)')}</button>
              <ErrorBox error={remove.error ?? sync.error} />
            </details>
          )}
        </div>
      )}
    </section>
  );
}
