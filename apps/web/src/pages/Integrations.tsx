/**
 * Integrations: the accounts and accesses Navirack uses on your behalf (forges, private Git repositories, private image
 * registries) and the webhooks that tell your tools what happens. Secrets are typed once and never shown again.
 */
import { useState } from 'react';
import { Navigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { GitBranch, KeyRound, Package, Webhook } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, Loading, PageHeader, useToast } from '../components/ui';
import { SectionTabs, type SectionTab } from '../components/SectionTabs';
import { hasFeature, isStaff, useMe } from '../me';
import { t } from '../i18n';
import { WebhooksPage } from './Webhooks';

const FORGES: { id: string; name: string; tokenHint: string; needsUrl?: boolean; needsUser?: boolean }[] = [
  { id: 'github', name: 'GitHub', tokenHint: 'github_pat_… / ghp_…' },
  { id: 'gitlab', name: 'GitLab', tokenHint: 'glpat-…' },
  { id: 'gitea', name: 'Gitea / Forgejo', tokenHint: 'jeton d\'accès', needsUrl: true },
  { id: 'bitbucket', name: 'Bitbucket', tokenHint: 'mot de passe d\'application', needsUser: true },
];
export const forgeName = (id: string) => FORGES.find((f) => f.id === id)?.name ?? id;

function ForgeConnections() {
  const toast = useToast();
  const list = useQuery({ queryKey: ['forge-connections'], queryFn: () => get('/forge-connections') });
  const [f, setF] = useState({ provider: 'github', url: '', token: '', username: '' });
  const forge = FORGES.find((x) => x.id === f.provider)!;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['forge-connections'] });
  const add = useMutation({
    mutationFn: () => post('/forge-connections', { provider: f.provider, token: f.token, ...(f.url.trim() ? { url: f.url.trim() } : {}), ...(forge.needsUser ? { username: f.username } : {}) }),
    onSuccess: (r: any) => { toast(t('Connected to {name} as {account}', { name: forgeName(r.provider), account: r.account })); setF({ ...f, token: '', username: '' }); refresh(); },
  });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/forge-connections/${id}`), onSuccess: refresh });
  return (
    <section className="card max-w-3xl space-y-3 p-4">
      <div>
        <h2 className="flex items-center gap-2 text-sm font-semibold"><GitBranch className="h-4 w-4 text-stone-500" aria-hidden />{t('Forges')}</h2>
        <p className="text-sm text-stone-500">{t('Connect an account to pick your repositories when you create a site: Navirack adds the read-only deploy key and the push webhook itself.')}</p>
      </div>
      {!list.data ? <Loading error={list.error} /> : list.data.length > 0 && (
        <ul className="divide-y divide-stone-100 rounded-md border border-stone-200">{list.data.map((c: any) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
            <div className="min-w-0"><b>{forgeName(c.provider)}</b> · {c.account} <span className="text-xs text-stone-500">{c.url}{c.client_id === null ? ` · ${t('team')}` : ''}{c.last_used_at ? ` · ${t('used {date}', { date: fmtDate(c.last_used_at) })}` : ''}</span></div>
            <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Disconnect {name}? Sites keep deploying with their own deploy key.', { name: forgeName(c.provider) }))) del.mutate(c.id); }}>{t('Disconnect')}</button>
          </li>
        ))}</ul>
      )}
      <form className="grid gap-2 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
        <select aria-label={t('Forge')} className="input" value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })}>
          {FORGES.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
        <input aria-label={t('Server address')} className="input" type="url" placeholder={forge.needsUrl ? 'https://git.exemple.ci' : t('Server address (self-hosted only)')} value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} required={!!forge.needsUrl} />
        {forge.needsUser && <input aria-label={t('User name')} className="input" autoComplete="off" placeholder={t('User name')} value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} required />}
        <input aria-label={t('Access token')} className="input font-mono text-xs" type="password" autoComplete="off" placeholder={forge.tokenHint} value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} required minLength={8} />
        <p className="text-xs text-stone-500 sm:col-span-2">{t('Rights needed: read the repositories, manage their deploy keys and webhooks. The token is checked now and never shown again.')}</p>
        <div className="sm:col-span-2"><ErrorBox error={add.error ?? del.error} /></div>
        <div><button className="btn-primary" disabled={add.isPending}>{add.isPending ? t('Checking…') : t('Connect')}</button></div>
      </form>
    </section>
  );
}

function AccessList({ title, icon: Icon, path, describe, empty }: { title: string; icon: typeof KeyRound; path: string; describe: (c: any) => string; empty: string }) {
  const list = useQuery({ queryKey: [path.slice(1)], queryFn: () => get(path) });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `${path}/${id}`), onSuccess: () => queryClient.invalidateQueries({ queryKey: [path.slice(1)] }) });
  return (
    <section className="card max-w-3xl space-y-2 p-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold"><Icon className="h-4 w-4 text-stone-500" aria-hidden />{title}</h2>
      {!list.data ? <Loading error={list.error} /> : list.data.length === 0 ? <p className="text-sm text-stone-500">{empty}</p> : (
        <ul className="divide-y divide-stone-100 rounded-md border border-stone-200">{list.data.map((c: any) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
            <div className="min-w-0"><b>{c.name}</b> <span className="text-xs text-stone-500">{describe(c)}{c.client_id === null ? ` · ${t('team')}` : ''} · {t('{n} site(s)', { n: c.used_by })}</span></div>
            <button className="btn-ghost text-red-700" disabled={c.used_by > 0} title={c.used_by > 0 ? t('Used by sites: change their access first') : undefined} onClick={() => { if (confirm(t('Delete the access {name}?', { name: c.name }))) del.mutate(c.id); }}>{t('Delete')}</button>
          </li>
        ))}</ul>
      )}
      <ErrorBox error={del.error} />
    </section>
  );
}

/** One tab per kind of connection, each with its address. */
export function IntegrationsPage() {
  const me = useMe();
  const staff = isStaff(me);
  const canGit = staff || hasFeature(me, 'git');
  const canHooks = staff || hasFeature(me, 'webhooks');
  const tabs: SectionTab[] = [
    ...(canGit ? [
      { key: 'git', label: t('Git sources'), to: '/integrations/git', icon: GitBranch },
      { key: 'registries', label: t('Image registries'), to: '/integrations/registries', icon: Package },
    ] : []),
    ...(canHooks ? [{ key: 'webhooks', label: 'Webhooks', to: '/integrations/webhooks', icon: Webhook }] : []),
  ];
  const { tab } = useParams();
  if (tabs.length && !tabs.some((x) => x.key === tab)) return <Navigate to={tabs[0].to} replace />;
  return (
    <>
      <PageHeader title={t('Integrations')} subtitle={t('The accounts and accesses Navirack uses for your sites, and the webhooks that keep your tools informed.')} />
      {tabs.length > 0 && <SectionTabs tabs={tabs} active={tab!} />}
      {tab === 'git' && canGit && (
        <div className="space-y-4">
          <ForgeConnections />
          <AccessList title={t('Git accesses')} icon={KeyRound} path="/git-credentials" empty={t('No Git access yet: they are made when you create a site from a private repository.')}
            describe={(c) => `${c.host} · ${c.kind === 'ssh_key' ? t('deploy key') : t('access token')}`} />
        </div>
      )}
      {tab === 'registries' && canGit && (
        <AccessList title={t('Image registries')} icon={Package} path="/registry-credentials" empty={t('No registry access yet: add one when a site uses a private image.')}
          describe={(c) => `${c.host} · ${c.username}`} />
      )}
      {tab === 'webhooks' && canHooks && <WebhooksPage embedded />}
    </>
  );
}
