import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { api, get, queryClient } from '../api';
import { ErrorBox, Loading, PageHeader, fmtDate } from '../components/ui';
import { t } from '../i18n';

/**
 * Approval of a sensitive action asked by one of the user's AI agents. The page shows exactly what will be done;
 * approving takes a passkey or a two-factor code, then the agent repeats its request within 10 minutes.
 */
export function AiApprovalPage() {
  const id = Number(useParams().id);
  const q = useQuery({ queryKey: ['ai-approval', id], queryFn: () => get(`/ai-approvals/${id}`) });
  const [code, setCode] = useState('');
  const [factors, setFactors] = useState<{ totp: boolean; passkey: boolean; passkeyOptions?: any } | null>(null);
  const done = () => queryClient.invalidateQueries({ queryKey: ['ai-approval', id] });
  const approve = useMutation({
    mutationFn: async (how: 'code' | 'passkey' | 'probe') => {
      if (how === 'passkey') {
        const response = await startAuthentication({ optionsJSON: factors!.passkeyOptions });
        return api('POST', `/ai-approvals/${id}/approve`, { passkey: response });
      }
      return api('POST', `/ai-approvals/${id}/approve`, how === 'code' ? { code } : {});
    },
    onSuccess: done,
    onError: (e: any) => { if (e?.details?.secondFactor) setFactors({ totp: !!e.details.totp, passkey: !!e.details.passkey, passkeyOptions: e.details.passkeyOptions }); },
  });
  const deny = useMutation({ mutationFn: () => api('POST', `/ai-approvals/${id}/deny`), onSuccess: done });
  if (!q.data) return <Loading error={q.error} />;
  const a = q.data;
  const waiting = a.status === 'pending' && !a.expired;
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <PageHeader title={t('Action asked by your AI agent')} />
      <div className="card space-y-3 p-5 text-sm">
        <p><strong>{a.access}</strong> {t('asks to:')}</p>
        <p className="font-mono text-xs">{a.method} {a.path}</p>
        {a.summary?.environment && <p>{t('Environment')} : <strong>{a.summary.environment}</strong></p>}
        {a.summary?.reason === 'tainted' && <p className="rounded bg-amber-50 p-2 text-amber-900">{t('Your agent read text written by others (logs, build output, commits) a moment ago: check that this action is really what you asked for.')}</p>}
        {a.summary?.body != null && <pre className="max-h-72 overflow-auto rounded bg-stone-50 p-3 text-xs">{JSON.stringify(a.summary.body, null, 2)}</pre>}
        <p className="text-xs text-stone-500">{t('Asked on {date}', { date: fmtDate(a.created_at) })}</p>
      </div>
      {waiting ? (
        <div className="card space-y-3 p-5">
          <p className="text-sm">{t('Approve only if you asked your agent for this. It can then do it once, within 10 minutes.')}</p>
          {(approve.error || deny.error) && !(approve.error as any)?.details?.secondFactor && <ErrorBox error={approve.error ?? deny.error} />}
          {!factors && <div className="flex gap-2">
            <button className="btn-primary" disabled={approve.isPending} onClick={() => approve.mutate('probe')}>{t('Approve')}</button>
            <button className="btn" disabled={deny.isPending} onClick={() => deny.mutate()}>{t('Refuse')}</button>
          </div>}
          {factors && <div className="space-y-3">
            {factors.passkey && browserSupportsWebAuthn() && <button className="btn-primary" disabled={approve.isPending} onClick={() => approve.mutate('passkey')}>{t('Approve with my passkey')}</button>}
            {factors.totp && <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); approve.mutate('code'); }}>
              <div><label className="label" htmlFor="code">{t('Two-factor code')}</label>
                <input id="code" className="input w-40" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} /></div>
              <button className="btn-primary" disabled={code.length !== 6 || approve.isPending}>{t('Approve')}</button>
            </form>}
            {(approve.error as any)?.details?.secondFactor && approve.failureCount > 0 && code && <p className="text-sm text-red-700">{(approve.error as any).message}</p>}
            <button className="btn" disabled={deny.isPending} onClick={() => deny.mutate()}>{t('Refuse')}</button>
          </div>}
        </div>
      ) : (
        <div className="card p-5 text-sm">
          {a.status === 'approved' && <p>{t('Approved: your agent can now repeat its request (within 10 minutes).')}</p>}
          {a.status === 'used' && <p>{t('Approved and done.')}</p>}
          {a.status === 'denied' && <p>{t('Refused: your agent cannot do it.')}</p>}
          {a.status === 'pending' && a.expired && <p>{t('Expired: your agent has to ask again.')}</p>}
          <Link className="mt-3 inline-block underline" to="/ai-access">{t('My AI accesses')}</Link>
        </div>
      )}
    </div>
  );
}
