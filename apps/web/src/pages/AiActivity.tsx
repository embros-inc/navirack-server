import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { ErrorBox, Modal, fmtDate, useToast } from '../components/ui';
import { t } from '../i18n';
import { AiHeader } from './AiAccess';

/**
 * What the user's AI agents did and what waits for the user: actions to approve, the chained journal (with its
 * integrity check) filtered by kind, and the emergency stop that revokes every AI access at once.
 */
export function AiActivityPage() {
  return (
    <div className="max-w-3xl space-y-4">
      <AiHeader active="activity" />
      <Pending />
      <Journal />
      <EmergencyStop />
    </div>
  );
}

function Pending() {
  const q = useQuery<any[]>({ queryKey: ['ai-approvals'], queryFn: () => get('/me/ai-approvals'), refetchInterval: 15_000 });
  const waiting = (q.data ?? []).filter((a) => a.status === 'pending' && !a.expired);
  if (!q.error && !waiting.length) return null;
  return (
    <section className="card p-5">
      <h2 className="mb-2 font-semibold">{t('Waiting for your approval')}</h2>
      <ErrorBox error={q.error} />
      <ul className="divide-y divide-stone-100 text-sm">{waiting.map((a) => (
        <li key={a.id} className="flex items-baseline justify-between gap-3 py-2">
          <span className="min-w-0 truncate"><strong>{a.access}</strong> · <span className="font-mono text-xs">{a.method} {a.path}</span>{a.summary?.environment ? <span className="text-stone-500"> · {a.summary.environment}</span> : null}</span>
          <Link className="btn-primary shrink-0" to={`/ai-approvals/${a.id}`}>{t('Review')}</Link>
        </li>
      ))}</ul>
    </section>
  );
}

type Filter = 'all' | 'actions' | 'refused' | 'approvals' | 'deployments';
const FILTERS: [Filter, string][] = [['all', t('All')], ['actions', t('Actions')], ['refused', t('Refused')], ['approvals', t('Approvals')], ['deployments', t('Deployments')]];
const matches = (f: Filter, action: string) =>
  f === 'all' ? true
  : f === 'actions' ? action === 'ai.action' || action === 'mcp.tool_called'
  : f === 'refused' ? action === 'ai.refused' || action === 'ai.ip_refused'
  : f === 'approvals' ? action.startsWith('ai.approval_') || action === 'ai.secrets_requested'
  : action.startsWith('ai.plan_');

/** Readable line of a journal entry. Third-party words (tool arguments) are shown as text, never as markup. */
export function journalLine(e: any): string {
  const d = e.details ?? {};
  switch (e.action) {
    case 'mcp.tool_called': return d.decision === 'allowed' || d.decision === 'ok' ? t('Tool {tool}', { tool: d.tool }) : t('Tool {tool}: {decision}', { tool: d.tool, decision: d.decision });
    case 'ai.action': return t('Action {method} {route} (N{level}): {status}', { method: d.method, route: d.route, level: d.level, status: d.status });
    case 'ai.refused': return t('Refused {method} {route} (N{level}): {reason}', { method: d.method, route: d.route, level: d.level, reason: d.reason });
    case 'ai.oauth_connected': return t('Assistant connected: {client}', { client: d.client });
    case 'ai.access_created': return d.oauth_client ? t('Connection approved: {name}', { name: d.name }) : t('AI access created: {name}', { name: d.name });
    case 'ai.access_revoked': return t('AI access revoked: {name}', { name: d.name });
    case 'ai.new_ip': return t('New address for {access}', { access: d.access });
    case 'ai.ip_refused': return t('Address refused for {access}', { access: d.access });
    case 'ai.approval_requested': return t('Approval asked: {method} {route}', { method: d.method ?? '', route: d.route ?? '' });
    case 'ai.approval_granted': return t('Approved by you ({factor}): {route}', { factor: d.factor ?? '', route: d.route ?? '' });
    case 'ai.approval_denied': return t('Refused by you: {route}', { route: d.route ?? '' });
    case 'ai.secrets_requested': return t('Secrets asked: {value}', { value: (d.names ?? []).join(', ') });
    case 'ai.plan_created': return t('Plan #{id} computed ({mode})', { id: d.plan, mode: d.source ? `${d.source}, ${d.mode}` : d.mode });
    case 'ai.plan_applied': return t('Plan #{id} applied', { id: d.plan });
    case 'ai.stopped': return t('Emergency stop: {n} accesses revoked', { n: d.revoked });
    default: return e.action;
  }
}

function Journal() {
  const [filter, setFilter] = useState<Filter>('all');
  const q = useQuery<any>({ queryKey: ['ai-journal', 200], queryFn: () => get('/me/ai-journal?limit=200') });
  const integrity = q.data?.integrity;
  const entries = (q.data?.entries ?? []).filter((e: any) => matches(filter, e.action));
  return (
    <section className="card p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div role="radiogroup" aria-label={t('Filter')} className="inline-flex flex-wrap rounded-md border border-line-strong/60 p-0.5 text-sm">
          {FILTERS.map(([k, label]) => (
            <button key={k} role="radio" aria-checked={filter === k} onClick={() => setFilter(k)}
              className={`rounded-[7px] px-3 py-1 transition-colors duration-150 ${filter === k ? 'bg-inverse font-semibold text-on-inverse' : 'text-stone-600 hover:text-stone-900'}`}>{label}</button>
          ))}
        </div>
        {integrity?.entries > 0 && (integrity.ok
          ? <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800" title={t('Each entry seals the previous one: a removed or altered entry would show.')}>{t('Journal intact ({n} entries)', { n: integrity.entries })}</span>
          : <span className="rounded bg-red-50 px-2 py-0.5 text-xs text-red-700">{t('Journal altered from entry #{id}', { id: integrity.brokenAt })}</span>)}
      </div>
      <ErrorBox error={q.error} />
      {entries.length ? (
        <ul className="divide-y divide-stone-100 text-sm">{entries.map((e: any) => (
          <li key={e.id} className="flex items-baseline justify-between gap-3 py-1.5">
            <span className={`min-w-0 truncate ${e.action === 'ai.refused' ? 'text-red-700' : ''}`}>{journalLine(e)}{e.site ? <span className="text-stone-500"> · {e.site}{e.environment ? ` (${e.environment})` : ''}</span> : null}</span>
            <span className="shrink-0 text-xs text-stone-500">{fmtDate(e.at)}</span>
          </li>
        ))}</ul>
      ) : q.data && <p className="text-sm text-stone-500">{filter === 'all' ? t('No AI activity yet.') : t('Nothing of this kind.')}</p>}
    </section>
  );
}

function EmergencyStop() {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const stop = useMutation({
    mutationFn: () => api('POST', '/me/ai-access/stop-all'),
    onSuccess: (r: any) => {
      setOpen(false);
      ['ai-access', 'ai-journal', 'ai-approvals'].forEach((k) => queryClient.invalidateQueries({ queryKey: [k] }));
      toast(t('{n} AI accesses revoked: no agent can act any more.', { n: r.revoked }));
    },
  });
  return (
    <section className="card flex flex-wrap items-center justify-between gap-3 p-5">
      <div className="min-w-0">
        <h2 className="font-semibold">{t('Emergency stop')}</h2>
        <p className="text-sm text-stone-600">{t('Revokes every AI access and assistant connection at once. You can connect them again later.')}</p>
      </div>
      <button className="btn-danger inline-flex items-center gap-1.5" onClick={() => setOpen(true)}><ShieldAlert size={16} />{t('Stop all agents')}</button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('Stop all AI agents?')}>
        <p className="text-sm">{t('Every AI access and assistant connection is revoked now. Actions already started keep running.')}</p>
        <ErrorBox error={stop.error} />
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button>
          <button className="btn-danger" disabled={stop.isPending} onClick={() => stop.mutate()}>{t('Stop all agents')}</button>
        </div>
      </Modal>
    </section>
  );
}
