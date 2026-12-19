/**
 * Pick a repository from a connected forge account (Integrations): the panel then adds a read-only deploy key to it
 * and fills the repository, branch and access of the form; the push webhook is added once the site exists.
 */
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Lock } from 'lucide-react';
import { get, post } from '../api';
import { ErrorBox } from './ui';
import { t } from '../i18n';

export interface PreparedRepo { git_repo: string; git_branch: string; git_credential_id: number; forge_connection_id: number; forge_repo: string }

const FORGE_NAMES: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea / Forgejo', bitbucket: 'Bitbucket' };

export function ForgeRepoPicker({ clientId, value, onPick, onClear }: { clientId: number | null; value: PreparedRepo | null; onPick: (r: PreparedRepo) => void; onClear: () => void }) {
  const conns = useQuery({ queryKey: ['forge-connections', clientId], queryFn: () => get(`/forge-connections${clientId ? `?client_id=${clientId}` : ''}`), enabled: !!clientId });
  const [conn, setConn] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const active = conn ?? conns.data?.[0]?.id ?? null;
  const repos = useQuery({ queryKey: ['forge-repos', active, clientId, q], queryFn: () => get(`/forge-connections/${active}/repos?q=${encodeURIComponent(q)}${clientId ? `&client_id=${clientId}` : ''}`), enabled: !!active && !value });
  const prepare = useMutation({ mutationFn: (full: string) => post(`/forge-connections/${active}/prepare`, { full_name: full, client_id: clientId }), onSuccess: (r: any) => onPick(r) });
  if (!clientId || !conns.data) return null;
  if (!conns.data.length) return <p className="text-xs text-stone-500">{t('Tip: connect GitHub, GitLab, Gitea or Bitbucket in')} <Link className="text-brand-700 underline" to="/integrations">{t('Integrations')}</Link> {t('to pick a repository instead of typing it.')}</p>;
  if (value) return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
      <span><b>{value.forge_repo}</b> · {t('deploy key added, the push webhook comes with the site')}</span>
      <button type="button" className="btn-ghost" onClick={onClear}>{t('Change')}</button>
    </div>
  );
  return (
    <div className="space-y-2 rounded-md border border-stone-200 p-3">
      <div className="flex flex-wrap gap-2">
        {conns.data.length > 1 && (
          <select aria-label={t('Account')} className="input w-auto" value={active ?? ''} onChange={(e) => setConn(Number(e.target.value))}>
            {conns.data.map((c: any) => <option key={c.id} value={c.id}>{FORGE_NAMES[c.provider] ?? c.provider} · {c.account}</option>)}
          </select>
        )}
        <input aria-label={t('Search a repository')} className="input min-w-0 flex-1" placeholder={t('Search a repository')} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <ErrorBox error={repos.error ?? prepare.error} />
      <ul className="max-h-48 divide-y divide-stone-100 overflow-auto rounded border border-stone-100">
        {(repos.data?.repos ?? []).map((r: any) => (
          <li key={r.full_name}>
            <button type="button" disabled={prepare.isPending} onClick={() => prepare.mutate(r.full_name)} className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-stone-50">
              <span className="truncate">{r.full_name}</span>
              <span className="flex shrink-0 items-center gap-1 text-xs text-stone-500">{r.private && <Lock className="h-3 w-3" aria-label={t('Private')} />}{r.default_branch}</span>
            </button>
          </li>
        ))}
        {repos.data && !repos.data.repos.length && <li className="px-3 py-2 text-sm text-stone-500">{t('No repository found')}</li>}
      </ul>
    </div>
  );
}
