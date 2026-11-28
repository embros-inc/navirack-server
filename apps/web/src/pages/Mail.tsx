import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, MailWarning } from 'lucide-react';
import { api, post, get, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, fmtDate, Loading, SecretOnce, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';

const MODES: [string, string, string][] = [
  ['deliver', 'Délivrer', 'Les e-mails partent normalement.'],
  ['capture', 'Capturer', 'Acceptés mais jamais délivrés : idéal en préproduction pour ne pas écrire aux vrais clients.'],
  ['disabled', 'Désactiver', 'Tout envoi est refusé.'],
];
const ACTION: Record<string, [string, string]> = {
  accept: ['Envoyé', 'text-emerald-700'], capture: ['Capturé', 'text-sky-700'], defer: ['Différé', 'text-amber-700'], reject: ['Refusé', 'text-red-700'],
};

export function Gauge({ label, used, max }: { label: string; used: number; max: number }) {
  const pct = Math.min(100, Math.round((used / max) * 100));
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs"><span className="text-stone-600">{label}</span><span className="tabular-nums text-stone-500">{used} / {max}</span></div>
      <div className="h-2 overflow-hidden rounded-full bg-stone-100" role="progressbar" aria-label={label} aria-valuenow={used} aria-valuemax={max}>
        <div className={`h-full rounded-full ${pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function MailTab({ envId }: { envId: number }) {
  const can = useCan();
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'mail'], queryFn: () => get(`/environments/${envId}/mail`), refetchInterval: 30_000 });
  const [secret, setSecret] = useState<any>(null);
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId, 'mail'] });
  const key = ['env', envId, 'mail'];
  const mode = useMutation({
    mutationFn: (m: string) => api('PUT', `/environments/${envId}/mail`, { mode: m }),
    // Optimistic: the choice shows at once and is rolled back if the server refuses it.
    onMutate: (m) => { const prev = queryClient.getQueryData<any>(key); if (prev) queryClient.setQueryData(key, { ...prev, account: { ...prev.account, mode: m } }); return { prev }; },
    onError: (_e, _m, c) => { if (c?.prev) queryClient.setQueryData(key, c.prev); },
    onSuccess: () => { toast('Mode d\'envoi enregistré'); inv(); },
  });
  const reset = useMutation({ mutationFn: () => post(`/environments/${envId}/mail/reset-password`), onSuccess: (r: any) => { setSecret(r); inv(); } });
  const unblock = useMutation({ mutationFn: () => post(`/environments/${envId}/mail/unblock`), onSuccess: () => { toast('Envois débloqués'); inv(); } });
  if (!q.data) return <Loading error={q.error} />;
  const { account, gateway, usage, limits, log, dns } = q.data;
  return (
    <div className="space-y-6">
      {account.status === 'blocked' && (
        <div role="alert" className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-4">
          <div className="flex gap-3"><MailWarning className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
            <div><div className="font-medium text-red-800">Envois bloqués depuis le {fmtDate(account.blocked_at)}</div>
              <p className="text-sm text-red-700">{account.blocked_reason}. Souvent le signe d'un formulaire détourné ou d'un site compromis : lancez une analyse depuis l'onglet Sécurité.</p></div></div>
          {isStaff(me) && <button className="btn-ghost" disabled={unblock.isPending} onClick={() => { if (confirm('Débloquer les envois ? Vérifiez d\'abord que le site n\'est pas compromis.')) unblock.mutate(); }}>Débloquer</button>}
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <section className="card p-4">
          <h3 className="mb-3 text-sm font-semibold">Mode d'envoi</h3>
          <div className="space-y-2">
            {MODES.map(([k, label, help]) => (
              <label key={k} className={`flex cursor-pointer gap-3 rounded-lg border p-3 ${account.mode === k ? 'border-brand-500 bg-brand-50/40' : 'border-stone-200'} ${!can('settings') ? 'cursor-default opacity-80' : ''}`}>
                <input type="radio" name="mail-mode" className="mt-0.5" checked={account.mode === k} disabled={!can('settings') || mode.isPending} onChange={() => mode.mutate(k)} />
                <span><span className="block text-sm font-medium">{label}</span><span className="block text-xs text-stone-500">{help}</span></span>
              </label>
            ))}
          </div>
        </section>
        <section className="card space-y-4 p-4">
          <h3 className="text-sm font-semibold">Quotas du forfait</h3>
          <Gauge label="Dernière heure" used={usage.hour} max={limits.hour} />
          <Gauge label="Dernières 24 heures" used={usage.day} max={limits.day} />
          <p className="text-xs text-stone-500">Comptés en destinataires. Au-delà du quota horaire, les envois sont différés ; au-delà du quota journalier, ils sont bloqués par sécurité.</p>
        </section>
      </div>

      <section className="card p-4">
        <h3 className="mb-1 text-sm font-semibold">Paramètres SMTP</h3>
        <p className="mb-3 text-sm text-stone-600">Déjà fournis au site par des variables (<code>SMTP_HOST</code>, <code>SMTP_USER</code>…) : WordPress et la plupart des frameworks n'ont rien à configurer.</p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-sm">
          <dt className="text-stone-500">Serveur</dt><dd className="font-mono text-xs">{gateway.host}</dd>
          <dt className="text-stone-500">Port</dt><dd className="font-mono text-xs">{gateway.port} (STARTTLS)</dd>
          <dt className="text-stone-500">Identifiant</dt><dd className="font-mono text-xs">{account.username}</dd>
        </dl>
        {can('settings') && <button className="btn-ghost mt-3" disabled={reset.isPending} onClick={() => { if (confirm('Générer un nouveau mot de passe SMTP ? Il faudra redéployer le site.')) reset.mutate(); }}>Nouveau mot de passe</button>}
        {secret && <div className="mt-3 space-y-1"><SecretOnce label="Mot de passe SMTP" value={secret.password} /><p className="text-xs text-stone-500">{secret.note}</p></div>}
        <ErrorBox error={reset.error ?? mode.error} />
      </section>

      <section className="card p-4">
        <h3 className="mb-1 text-sm font-semibold">Authentification du domaine</h3>
        {!dns ? <p className="text-sm text-stone-600">Ajoutez un domaine (onglet Domaines) pour envoyer avec votre propre adresse.</p> : (
          <>
            <p className="mb-3 text-sm text-stone-600">Sans ces enregistrements, les messages de <b>{dns.domain}</b> risquent d'arriver en spam.</p>
            <ul className="space-y-2 text-sm">
              {(['spf', 'dkim', 'dmarc'] as const).map((k) => (
                <li key={k} className="flex gap-2">
                  {dns[k].ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />}
                  <div className="min-w-0"><span className="font-medium uppercase">{k}</span> {dns[k].ok ? <span className="text-stone-500">correct</span> : <span className="text-stone-600">{dns[k].found ? 'à corriger' : 'à créer'} : <code className="break-all font-mono text-xs">{dns[k].expected}</code></span>}</div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold">Derniers envois <span className="font-normal text-stone-500">(conservés 30 jours, sans le contenu)</span></h3>
        {log.length === 0 ? <Empty>Aucun envoi pour l'instant.</Empty> : (
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Date</th><th className="th">Expéditeur</th><th className="th">Destinataires</th><th className="th">Résultat</th></tr></thead>
            <tbody>{log.map((m: any) => (
              <tr key={m.id}>
                <td className="td whitespace-nowrap text-xs text-stone-500">{fmtDate(m.created_at)}</td>
                <td className="td text-xs">{m.sender}</td>
                <td className="td text-xs">{m.first_rcpt}{m.recipients > 1 && <span className="text-stone-500"> +{m.recipients - 1}</span>}</td>
                <td className="td text-xs"><span className={ACTION[m.action][1]}>{ACTION[m.action][0]}</span>{m.reason && <span className="block text-stone-500">{m.reason}</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </div>
  );
}
