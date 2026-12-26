import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Box, Boxes, Plus, Server as ServerIcon, Share2, Code2, Container, Copy, ExternalLink, Eye, EyeOff, FileCode2, Globe, Link2, Lock, RefreshCw, RotateCw, Search, Trash2, Unlink } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ConfirmByName, Empty, ErrorBox, Loading, Modal, PageHeader, Status, useToast } from '../components/ui';
import { hasFeature, isStaff, useMe } from '../me';
import { ServerAccounts } from './DbTools';
import { t } from '../i18n';
import { ServiceTrail, SiteTrail } from '../components/Crumbs';

// ---------- vocabulary ----------
const CATEGORY: Record<string, string> = {
  database: t('Databases'), search: t('Search engines'), monitoring: t('Monitoring'), analytics: t('Analytics'), automation: t('Automation'),
  email: t('E-mail'), cms: t('Websites and blogs'), productivity: t('Productivity'), docs: t('Documents'), devtools: t('Developer tools'),
  security: t('Security'), ai: t('Artificial intelligence'), crm: t('Business'), storage: t('Files'), other: t('Other'),
};
const SOURCE: Record<string, string> = { catalog: t('Catalogue'), image: t('Docker image'), compose: t('Compose file') };
const SCOPE: Record<string, string> = { environment: t('Private to the site'), client: t('Shared'), server: t('Whole server') };
const SCOPE_ICON = { environment: Lock, client: Share2, server: ServerIcon } as const;
function ScopeBadge({ scope }: { scope: 'environment' | 'client' | 'server' }) {
  const I = SCOPE_ICON[scope] ?? Share2;
  return <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm border border-stone-300 bg-surface py-px pl-1.5 pr-2 text-xs font-semibold text-stone-700"><I aria-hidden className="h-3.5 w-3.5" />{SCOPE[scope]}</span>;
}
const SVC_STATUS: Record<string, string> = { deploying: 'deploying', running: 'running', stopped: 'stopped', failed: 'failed' };

const initials = (name: string) => {
  const w = name.replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/);
  return (w.length > 1 ? w[0][0] + w[1][0] : name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2)).toUpperCase();
};

/** The service's mark: its initials on the menu indigo, in the accent colour, so every card follows the installed theme. */
function Monogram({ name, size = 'md' }: { name: string; size?: 'md' | 'lg' }) {
  const s = size === 'lg' ? 'h-14 w-14 text-xl' : 'h-11 w-11 text-base';
  return (
    <div aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden rounded-lg bg-shell font-semibold tracking-tight text-brand-500 ${s}`} style={{ fontFamily: 'var(--font-display)' }}>
      <span className="absolute inset-x-0 bottom-0 h-1 bg-brand-500/80" />
      {initials(name)}
    </div>
  );
}

const memLabel = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} Go` : `${mb} Mo`);

function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="rounded p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900" aria-label={t('Copy')} title={done ? t('Copied') : t('Copy')}
      onClick={() => { navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1500); }}><Copy className="h-3.5 w-3.5" /></button>
  );
}

// ---------- list page ----------
export function ServicesPage() {
  const me = useMe();
  const catalog = useQuery({ queryKey: ['service-catalog'], queryFn: () => get('/service-catalog') });
  const canInstall = (isStaff(me) || me.clientRole === 'owner') && catalog.data?.planned !== false;
  const list = useQuery({ queryKey: ['services'], queryFn: () => get('/services'), refetchInterval: (q) => (q.state.data?.services?.some((s: any) => s.status === 'deploying') ? 2000 : false) });
  const [cat, setCat] = useState('all');
  const [search, setSearch] = useState('');
  const [install, setInstall] = useState<any>(null);
  const [importing, setImporting] = useState<'image' | 'compose' | null>(null);
  const [sheet, setSheet] = useState<any>(null);

  const entries: any[] = catalog.data?.services ?? [];
  // /services?app=<id> (from Ctrl+K or an application sheet) opens the installer of that application.
  const loc = useLocation();
  const wanted = new URLSearchParams(loc.search).get('app');
  useEffect(() => {
    const entry = wanted && canInstall ? entries.find((e) => e.id === wanted) : null;
    if (entry) { setInstall({ kind: 'catalog', entry }); history.replaceState(null, '', location.pathname); }
  }, [wanted, entries.length, canInstall]);
  const cats = useMemo(() => Array.from(new Set(entries.map((e) => e.category))), [entries]);
  const shown = entries.filter((e) => (cat === 'all' || e.category === cat) && (!search || `${e.name} ${e.description} ${(e.tags ?? []).join(' ')}`.toLowerCase().includes(search.toLowerCase())));
  if (!catalog.data || !list.data) return <Loading error={catalog.error ?? list.error} />;
  const installed: any[] = list.data.services;

  return (
    <>
      <PageHeader title={t('Services')}
        subtitle={t('Databases, tools and ready-made applications next to your sites. Each one runs isolated, without an open port, and connects to a site over the private network.')}
        actions={canInstall && catalog.data.available ? <>
          <button className="btn-ghost" onClick={() => setImporting('image')}><Container className="h-4 w-4" />{t('Docker image')}</button>
          <button className="btn-ghost" onClick={() => setImporting('compose')}><FileCode2 className="h-4 w-4" />{t('Compose file')}</button>
          <Link className="btn-ghost" to="/sites?new=git" title={t('An application built from your code (Dockerfile or Git) is a site: create it, then connect services to it.')}><Code2 className="h-4 w-4" />Dockerfile</Link>
        </> : null} />

      {!catalog.data.available && <div className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{t('Services need the Navirack engine: they are not available with this orchestrator.')}</div>}

      {!catalog.data.planned && <p className="card mb-6 p-4 text-sm text-stone-600">{t('Your plan does not include adding services. Ask your host to add them.')}</p>}

      {installed.length > 0 && (
        <section className="mb-8" aria-labelledby="installed-h">
          <h2 id="installed-h" className="mb-3 text-sm font-semibold text-stone-700">{t('Installed')} <span className="font-normal text-stone-500">· {installed.length}</span></h2>
          <div className="card divide-y divide-stone-100">
            {installed.map((s) => (
              <Link key={s.id} to={`/services/${s.id}`} className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-stone-50 focus-visible:outline-2 focus-visible:outline-focus">
                <Monogram name={s.name} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{s.name}</span><Status value={SVC_STATUS[s.status] ?? s.status} /><ScopeBadge scope={s.scope} /></div>
                  <div className="mt-0.5 truncate text-xs text-stone-500">
                    {s.environment_label ? `${s.environment_label} · ` : ''}{SOURCE[s.source]}{s.template_id ? ` · ${s.template_id}` : ''} · {memLabel(s.memory_mb)} · {s.server_name}{isStaff(me) && s.client_name ? ` · ${s.client_name}` : ''}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs text-stone-600">
                  {s.domain && <span className="inline-flex items-center gap-1"><Globe className="h-3.5 w-3.5" />{s.domain}</span>}
                  <span className="inline-flex items-center gap-1"><Link2 className="h-3.5 w-3.5" />{s.connections.length ? t('{n} site(s)', { n: s.connections.length }) : t('no site')}</span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="catalog-h">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 id="catalog-h" className="text-sm font-semibold text-stone-700">{t('Catalogue')} <span className="font-normal text-stone-500">· {entries.length}</span></h2>
          <label className="relative block w-full sm:w-64">
            <span className="sr-only">{t('Search the catalogue')}</span>
            <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-500" />
            <input className="input pl-8" placeholder={t('Search the catalogue')} value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
        </div>
        <div role="tablist" aria-label={t('Categories')} className="-mx-4 mb-4 flex gap-1.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-wrap lg:px-0">
          {['all', ...cats].map((c) => (
            <button key={c} role="tab" aria-selected={cat === c} onClick={() => setCat(c)}
              className={`whitespace-nowrap rounded-md border px-2.5 py-1 text-[13px] font-semibold transition-colors duration-150 ${cat === c ? 'border-inverse bg-inverse text-on-inverse' : 'border-stone-200 bg-surface text-stone-700 hover:border-stone-400'}`}>
              {c === 'all' ? t('All') : CATEGORY[c] ?? c}
            </button>
          ))}
        </div>
        {shown.length === 0 ? <Empty>{t('No service matches this search.')}</Empty> : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {shown.map((e) => (
              <article key={e.id} className="card flex flex-col p-4">
                <div className="flex items-start gap-3">
                  <Monogram name={e.name} />
                  <div className="min-w-0 flex-1">
                    <h3 className="font-semibold leading-tight">{e.name}</h3>
                    <div className="mt-0.5 text-xs text-stone-500">{CATEGORY[e.category] ?? e.category}</div>
                  </div>
                </div>
                <p className="mt-3 flex-1 text-sm text-stone-600">{e.description}</p>
                <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-stone-500">
                  <span>{memLabel(e.memory_mb)}</span>
                  {e.web ? <span className="inline-flex items-center gap-1"><Globe className="h-3 w-3" />{t('Web interface')}</span> : <span className="inline-flex items-center gap-1"><Lock className="h-3 w-3" />{t('Private network')}</span>}
                  {e.license && <span>{e.license}</span>}
                </div>
                <div className="mt-4 flex items-center justify-between gap-2">
                  <button type="button" className="text-xs font-semibold text-stone-600 underline-offset-2 hover:underline" onClick={() => setSheet(e)}>{t('View the sheet')}</button>
                  {canInstall && catalog.data.available && (e.installable
                    ? <button className="btn-primary" onClick={() => setInstall({ kind: 'catalog', entry: e })}>{t('Install')}</button>
                    : <span className="text-xs text-stone-500">{t('On request to the hosting team')}</span>)}
                </div>
                {isStaff(me) && (e.hidden || (!e.resale && !e.offered)) && (
                  <p className="mt-2 text-[11px] text-stone-500">{e.hidden ? t('Hidden from customers') : t('Licence: installed by the team only')}</p>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      {install && <InstallDialog spec={install} onClose={() => setInstall(null)} />}
      {sheet && <AppSheet entry={sheet} canInstall={canInstall && catalog.data.available && sheet.installable} onClose={() => setSheet(null)} onInstall={() => { setInstall({ kind: 'catalog', entry: sheet }); setSheet(null); }} />}
      {importing && <ImportDialog kind={importing} onClose={() => setImporting(null)} onDraft={(d) => { setImporting(null); setInstall({ kind: importing, draft: d }); }} />}
    </>
  );
}

// ---------- import (image or compose) -> draft ----------
function ImportDialog({ kind, onClose, onDraft }: { kind: 'image' | 'compose'; onClose: () => void; onDraft: (d: any) => void }) {
  const [image, setImage] = useState('');
  const [port, setPort] = useState('');
  const [volume, setVolume] = useState('');
  const [compose, setCompose] = useState('');
  const m = useMutation({
    mutationFn: () => kind === 'image'
      ? post('/services/import/image', { image, port: port ? Number(port) : null, volume_path: volume || null })
      : post('/services/import/compose', { compose }),
    onSuccess: onDraft,
  });
  return (
    <Modal open onClose={onClose} title={kind === 'image' ? t('Add a Docker image') : t('Add a compose file')}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        {kind === 'image' ? <>
          <div><label className="label" htmlFor="imp-image">{t('Image')}</label>
            <input id="imp-image" className="input font-mono" placeholder="ghcr.io/owner/app:1.4.2" required value={image} onChange={(e) => setImage(e.target.value)} autoFocus />
            <p className="mt-1 text-xs text-stone-500">{t('Docker Hub, GitHub (ghcr.io) or any public registry. Give a precise version.')}</p></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="imp-port">{t('Web port (optional)')}</label>
              <input id="imp-port" className="input" inputMode="numeric" placeholder="8080" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} /></div>
            <div><label className="label" htmlFor="imp-vol">{t('Data folder (optional)')}</label>
              <input id="imp-vol" className="input font-mono" placeholder="/data" value={volume} onChange={(e) => setVolume(e.target.value)} /></div>
          </div>
        </> : (
          <div><label className="label" htmlFor="imp-compose">docker-compose.yml</label>
            <textarea id="imp-compose" className="input h-64 font-mono text-xs" spellCheck={false} required value={compose} onChange={(e) => setCompose(e.target.value)} autoFocus
              placeholder={'services:\n  app:\n    image: ghcr.io/owner/app:1.4.2\n    ports: ["3000:3000"]\n    environment:\n      - SECRET=${SERVICE_PASSWORD_APP}'} />
            <p className="mt-1 text-xs text-stone-500">{t('Coolify templates are accepted. Privileged mode, the host network, the Docker socket and host folders are refused or converted.')}</p></div>
        )}
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn-primary" disabled={m.isPending}>{m.isPending ? t('Reading…') : t('Continue')}</button></div>
      </form>
    </Modal>
  );
}

// ---------- installation ----------
export interface EnvTarget { id: number; label: string; client_id: number; server_id: number }
/** The sheet of an application: what it does, what it needs, its licence, then « Install ». */
function AppSheet({ entry: e, canInstall, onClose, onInstall }: { entry: any; canInstall: boolean; onClose: () => void; onInstall: () => void }) {
  const [shot, setShot] = useState(0);
  return (
    <Modal open onClose={onClose} title={e.name}>
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <Monogram name={e.name} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="text-xs text-stone-500">{CATEGORY[e.category] ?? e.category}</div>
            <p className="mt-1 text-sm text-stone-700">{e.description}</p>
          </div>
        </div>
        {e.screenshots?.length > 0 && (
          <figure>
            <img src={e.screenshots[shot]} alt={t('Screenshot {n} of {name}', { n: shot + 1, name: e.name })} className="w-full rounded-lg border border-stone-200" loading="lazy" />
            {e.screenshots.length > 1 && (
              <div className="mt-2 flex justify-center gap-1.5">{e.screenshots.map((_: string, i: number) => (
                <button key={i} type="button" aria-label={t('Screenshot {n}', { n: i + 1 })} aria-pressed={i === shot} onClick={() => setShot(i)}
                  className={`h-1.5 w-6 rounded-full transition-colors duration-150 ${i === shot ? 'bg-stone-800' : 'bg-stone-300 hover:bg-stone-400'}`} />
              ))}</div>
            )}
          </figure>
        )}
        {e.details && <p className="text-sm leading-relaxed text-stone-700">{e.details}</p>}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-stone-200 p-3 text-sm sm:grid-cols-3">
          <div><dt className="text-xs text-stone-500">{t('Memory')}</dt><dd className="font-medium">{memLabel(e.memory_mb)}</dd></div>
          {e.disk_mb && <div><dt className="text-xs text-stone-500">{t('Disk to plan')}</dt><dd className="font-medium">{memLabel(e.disk_mb)}</dd></div>}
          <div><dt className="text-xs text-stone-500">{t('Containers')}</dt><dd className="font-medium">{e.containers}</dd></div>
          <div><dt className="text-xs text-stone-500">{t('Access')}</dt><dd className="font-medium">{e.web ? t('Web interface on its domain') : t('Private network only')}</dd></div>
          {e.license && <div><dt className="text-xs text-stone-500">{t('Licence')}</dt><dd className="font-medium">{e.license}</dd></div>}
          <div><dt className="text-xs text-stone-500">{t('Resale')}</dt><dd className="font-medium">{e.resale ? t('Allowed') : t('Not allowed by the licence')}</dd></div>
        </dl>
        {e.ask?.length > 0 && <p className="text-xs text-stone-500">{t('Installation asks for: {fields}.', { fields: e.variables.filter((v: any) => e.ask.includes(v.key)).map((v: any) => v.label).join(', ') })}</p>}
        {e.notes && <p className="text-xs text-stone-500">{e.notes}</p>}
        {!canInstall && !e.installable && <p className="rounded-lg border border-stone-200 bg-stone-50 p-2.5 text-xs text-stone-600">{t('Its licence does not let the hosting provider offer it as a service: ask the hosting team to install it.')}</p>}
        <div className="flex items-center justify-between gap-2">
          {e.website ? <a className="text-xs text-stone-500 underline-offset-2 hover:underline" href={e.website} target="_blank" rel="noreferrer">{t('Website')}</a> : <span />}
          <div className="flex gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Close')}</button>
            {canInstall && <button type="button" className="btn-primary" onClick={onInstall}>{t('Install')}</button>}</div>
        </div>
      </div>
    </Modal>
  );
}

export function InstallDialog({ spec, onClose, env, onDone }: { spec: { kind: 'catalog' | 'image' | 'compose'; entry?: any; draft?: { template: any; warnings: string[] } }; onClose: () => void;
  /** Added from a site: private to that environment, connected at once. */ env?: EnvTarget; onDone?: () => void }) {
  const me = useMe();
  const nav = useNavigate();
  const toast = useToast();
  const staff = isStaff(me);
  const [scope, setScope] = useState<'client' | 'server'>('client');
  const [clientId, setClientId] = useState<number | ''>(env ? env.client_id : staff ? '' : (me.clientId ?? ''));
  const targets = useQuery({ queryKey: ['service-targets', clientId], queryFn: () => get(`/services/targets${clientId ? `?client_id=${clientId}` : ''}`) });
  const entry = spec.entry;
  const [templateText, setTemplateText] = useState(() => (spec.draft ? JSON.stringify(spec.draft.template, null, 2) : ''));
  const [advanced, setAdvanced] = useState(false);
  const parsed = useMemo(() => { if (!spec.draft) return null; try { return JSON.parse(templateText); } catch { return undefined; } }, [templateText, spec.draft]);
  const template = entry ?? parsed;
  const allVars: { key: string; label: string; default: string; required: boolean }[] = entry
    ? entry.variables
    : (parsed?.variables ?? []).filter((v: any) => !v.generate).map((v: any) => ({ key: v.key, label: v.label ?? v.key, default: v.default ?? '', required: !!v.required }));
  // The quick install asks at most three questions (the sheet's choice); the rest keep their default under « Advanced settings ».
  const quick: string[] | null = entry?.ask ?? null;
  const asked = quick ? allVars.filter((v) => quick.includes(v.key) || v.required) : allVars;
  const more = quick ? allVars.filter((v) => !asked.includes(v)) : [];
  const [showMore, setShowMore] = useState(false);
  const [name, setName] = useState(entry?.name ?? spec.draft?.template.web?.container ?? spec.draft?.template.containers?.[0]?.name ?? '');
  const [serverId, setServerId] = useState<number | ''>('');
  const [domain, setDomain] = useState('');
  const [vars, setVars] = useState<Record<string, string>>({});
  const [connect, setConnect] = useState<number | ''>('');
  const servers: any[] = targets.data?.servers ?? [];
  const envs: any[] = (targets.data?.environments ?? []).filter((e: any) => !serverId || e.server_id === serverId);
  useEffect(() => { if (env) setServerId(env.server_id); else if (!serverId && servers.length) setServerId(servers[0].id); }, [servers, serverId, env]);
  const serverScope = !env && staff && scope === 'server';
  const memory = entry ? entry.memory_mb : (parsed?.containers ?? []).reduce((s: number, c: any) => s + (c.memory_mb ?? 256), 0);

  const m = useMutation({
    mutationFn: async () => {
      const r = await post('/services', {
        ...(staff && !serverScope && !env ? { client_id: clientId || undefined } : {}), server_id: serverId || undefined, name: name || undefined,
        ...(entry ? { catalog_id: entry.id } : { source: spec.kind, template: parsed }),
        variables: vars, domain: domain || null,
        ...(env ? { connect_environment_id: env.id, scope: 'environment' } : { connect_environment_id: (!serverScope && connect) || undefined, scope }),
      });
      return r;
    },
    onSuccess: (r: any) => {
      queryClient.invalidateQueries({ queryKey: ['services'] });
      toast(t('Installation started'));
      onClose();
      if (onDone) onDone(); else nav(`/services/${r.id}`);
    },
  });
  const web = template?.web;
  return (
    <Modal open onClose={onClose} title={entry ? t('Install {name}', { name: entry.name }) : t('Review and install')}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        {spec.draft && spec.draft.warnings.length > 0 && (
          <ul className="space-y-1 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
            {spec.draft.warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        )}
        {spec.draft && parsed && (
          <div className="rounded-lg border border-stone-200 p-3 text-sm">
            <div className="mb-2 text-[13px] font-semibold text-stone-700">{t('What will run')}</div>
            <ul className="space-y-1">{parsed.containers.map((c: any) => (
              <li key={c.name} className="flex flex-wrap items-center gap-2"><Box className="h-3.5 w-3.5 text-stone-500" /><span className="font-medium">{c.name}</span><code className="text-xs text-stone-500">{c.image}</code>
                {web?.container === c.name && <span className="rounded-sm border border-stone-300 px-1 text-[11px] text-stone-600">web :{web.port}</span>}</li>
            ))}</ul>
          </div>
        )}
        {env && <p className="flex items-center gap-2 rounded-lg border border-stone-200 p-2.5 text-sm"><Lock className="h-4 w-4 text-stone-500" />{t('Private to {site}: only this site reaches it, its address is added to its variables.', { site: env.label })}</p>}
        {!env && staff && (
          <fieldset><legend className="label">{t('Who can use it')}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(['client', 'server'] as const).map((k) => (
                <label key={k} className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-sm ${scope === k ? 'border-stone-900' : 'border-stone-200'}`}>
                  <input type="radio" name="ins-scope" className="mt-1" checked={scope === k} onChange={() => setScope(k)} />
                  <span><span className="font-semibold">{SCOPE[k]}</span><br /><span className="text-xs text-stone-500">{k === 'client' ? t('The sites of one customer') : t('The customer accounts you choose, none at first')}</span></span>
                </label>
              ))}
            </div></fieldset>
        )}
        {staff && !env && !serverScope && (
          <div><label className="label" htmlFor="ins-client">{t('Customer')}</label>
            <select id="ins-client" className="input" required value={clientId} onChange={(e) => { setClientId(e.target.value ? Number(e.target.value) : ''); setConnect(''); }}>
              <option value="">{t('Choose…')}</option>
              {(targets.data?.clients ?? []).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label className="label" htmlFor="ins-name">{t('Name')}</label>
            <input id="ins-name" className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></div>
          {servers.length > 1 && !env && (
            <div><label className="label" htmlFor="ins-server">{t('Server')}</label>
              <select id="ins-server" className="input" value={serverId} onChange={(e) => { setServerId(Number(e.target.value)); setConnect(''); }}>
                {servers.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></div>
          )}
        </div>
        {web && (
          <div><label className="label" htmlFor="ins-domain">{web.domain === 'required' ? t('Domain') : t('Domain (optional)')}</label>
            <input id="ins-domain" className="input" placeholder="app.example.com" required={web.domain === 'required'} value={domain} onChange={(e) => setDomain(e.target.value)} />
            <p className="mt-1 text-xs text-stone-500">{t('Point it to the server first. HTTPS is set up by itself. Without a domain, the service stays reachable only by the connected sites.')}{domain && ` ${t('With a domain, the other sites of the server can also reach this container, on all its ports. Keep it protected by a password.')}`}</p></div>
        )}
        {[...asked, ...(showMore ? more : [])].map((v) => (
          <div key={v.key}><label className="label" htmlFor={`ins-v-${v.key}`}>{v.label}{v.required ? '' : ` (${t('optional')})`}</label>
            <input id={`ins-v-${v.key}`} className="input" required={v.required} placeholder={v.default} autoComplete="off" value={vars[v.key] ?? ''} onChange={(e) => setVars({ ...vars, [v.key]: e.target.value })} /></div>
        ))}
        {more.length > 0 && !showMore && (
          <button type="button" className="text-xs font-semibold text-stone-600 underline-offset-2 hover:underline" onClick={() => setShowMore(true)}>{t('Advanced settings ({n})', { n: more.length })}</button>
        )}
        {!env && !serverScope && envs.length > 0 && (
          <div><label className="label" htmlFor="ins-connect">{t('Connect to a site (optional)')}</label>
            <select id="ins-connect" className="input" value={connect} onChange={(e) => setConnect(e.target.value ? Number(e.target.value) : '')}>
              <option value="">{t('Later')}</option>
              {envs.map((e: any) => <option key={e.id} value={e.id}>{e.site_name} · {e.name}</option>)}
            </select></div>
        )}
        <p className="text-xs text-stone-500">{t('Passwords and keys are generated and stored encrypted.')} {t('Memory reserved: {mem}.', { mem: memLabel(memory || 0) })}</p>
        {spec.draft && (
          <div>
            <button type="button" className="text-xs font-semibold text-stone-600 underline-offset-2 hover:underline" onClick={() => setAdvanced(!advanced)}>{advanced ? t('Hide the template') : t('Edit the template (developers)')}</button>
            {advanced && <textarea aria-label={t('Template')} className="input mt-2 h-56 font-mono text-xs" spellCheck={false} value={templateText} onChange={(e) => setTemplateText(e.target.value)} />}
            {parsed === undefined && <p className="mt-1 text-xs text-red-700">{t('Invalid JSON')}</p>}
          </div>
        )}
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn-primary" disabled={m.isPending || (staff && !env && !serverScope && !clientId) || (spec.draft && !parsed)}>{m.isPending ? t('Installing…') : t('Install')}</button></div>
      </form>
    </Modal>
  );
}

// ---------- detail page ----------
function Panel({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">{title}</h2>{actions}</div>
      {children}
    </section>
  );
}

export function ServicePage() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const q = useQuery({ queryKey: ['services', id], queryFn: () => get(`/services/${id}`), refetchInterval: (qq) => (qq.state.data?.status === 'deploying' ? 1500 : false) });
  const job = useQuery({ queryKey: ['services', id, 'job'], queryFn: () => get(`/services/${id}/job`), enabled: !!q.data?.can_manage && (q.data.status === 'deploying' || q.data.status === 'failed'), refetchInterval: q.data?.status === 'deploying' ? 1500 : false });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['services'] });
  const action = useMutation({ mutationFn: (a: string) => post(`/services/${id}/actions`, { action: a }), onSuccess: () => refresh(), onError: (e: any) => toast(e.message, 'error') });
  const [remove, setRemove] = useState(false);
  const del = useMutation({ mutationFn: () => api('DELETE', `/services/${id}`, { confirm: q.data.name }), onSuccess: () => { refresh(); toast(t('Service removed')); nav('/services'); } });
  if (!q.data) return <Loading error={q.error} />;
  // Between two servers (its message says which): seen, not changed.
  const s = { ...q.data, can_manage: q.data.can_manage && !q.data.moved }, removable = q.data.can_manage && q.data.moved?.state !== 'closing';
  const running = s.status === 'running';
  // Breadcrumb: the environment the service belongs to, or the only one it serves; otherwise Services › name.
  const trailEnv: number | undefined = s.environment_id ?? (s.connections?.length === 1 ? s.connections[0].environment_id : undefined);
  return (
    <>
      {trailEnv ? <SiteTrail envId={trailEnv} resource={s.id} status={s.status} /> : <ServiceTrail name={s.name} status={s.status} />}
      <Link to="/services" className="mb-4 inline-flex items-center gap-1 text-sm text-stone-600 hover:text-stone-900"><ArrowLeft className="h-4 w-4" />{t('Services')}</Link>
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <Monogram name={s.name} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h1 className="text-[22px] font-semibold leading-tight md:text-[28px]">{s.name}</h1><Status value={SVC_STATUS[s.status] ?? s.status} /></div>
          <div className="mt-0.5 text-sm text-stone-500">{SOURCE[s.source]}{s.template_id ? ` · ${s.template_id}` : ''} · {s.server_name} · {memLabel(s.memory_mb)}{s.disk_mb != null ? ` · ${t('{size} on disk', { size: memLabel(s.disk_mb) })}` : ''}</div>
          {s.moved && <p className="mt-1 text-sm text-amber-800">{s.moved.message}</p>}
          {s.suspended && <p className="mt-1 text-sm text-amber-800">{t('Stopped with the suspended customer: it starts again when the customer is reactivated.')}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2"><ScopeBadge scope={s.scope} />{s.environment_label && <span className="text-xs text-stone-500">{s.environment_label}</span>}</div>
        </div>
        {s.can_manage && (
          <div className="flex flex-wrap gap-2">
            {s.url && running && <a className="btn-primary" href={s.url} target="_blank" rel="noreferrer"><ExternalLink className="h-4 w-4" />{t('Open')}</a>}
            {running && <button className="btn-ghost" disabled={action.isPending} onClick={() => action.mutate('restart')}><RotateCw className="h-4 w-4" />{t('Restart')}</button>}
            {(running || s.status === 'stopped') && <EnableSwitch on={running} pending={action.isPending} onChange={(v) => action.mutate(v ? 'start' : 'stop')} />}
            {s.status !== 'deploying' && <button className="btn-ghost" disabled={action.isPending} onClick={() => action.mutate('redeploy')}><RefreshCw className="h-4 w-4" />{t('Redeploy')}</button>}
          </div>
        )}
      </div>

      {(s.status === 'deploying' || s.status === 'failed') && job.data && (
        <section className="mb-6" aria-live="polite">
          {s.status === 'failed' && s.last_error && <div className="mb-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">{s.last_error}</div>}
          <pre className="max-h-72 overflow-auto rounded-xl bg-code p-4 font-mono text-xs leading-relaxed text-code-ink">{job.data.logs.join('\n') || t('Waiting for the server…')}</pre>
        </section>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {s.web && <AccessPanel s={s} />}
        {s.secrets.length > 0 && <SecretsPanel secrets={s.secrets} />}
        {s.can_manage && <ScopePanel s={s} />}
        <ConnectionsPanel s={s} />
        <Panel title={t('Containers')}>
          <ul className="divide-y divide-stone-100 text-sm">
            {s.containers.map((c: any) => {
              const rt = (s.runtime ?? []).find((r: any) => r.name === c.name);
              return (
                <li key={c.name} className="flex flex-wrap items-center gap-2 py-2">
                  <Box className="h-4 w-4 text-stone-500" /><span className="font-medium">{c.name}</span>
                  <code className="min-w-0 flex-1 truncate text-xs text-stone-500">{c.image}</code>
                  <span className="text-xs text-stone-500">{memLabel(c.memory_mb)}</span>
                  {rt && <Status value={rt.state === 'running' ? 'running' : rt.state === 'exited' ? 'stopped' : rt.state} />}
                  {rt && rt.restarts > 0 && <span className="text-xs text-amber-800">{t('{n} restart(s)', { n: rt.restarts })}</span>}
                </li>
              );
            })}
          </ul>
        </Panel>
      </div>
      {s.notes && <p className="mt-4 text-sm text-stone-600">{s.notes}</p>}
      {s.can_manage && <p className="mt-4 text-sm text-stone-600">{t('The data of a service is kept on the server but is not part of the backups of the sites yet. Export what matters from the application itself.')}</p>}
      {s.can_manage && s.status !== 'deploying' && <LogsPanel s={s} />}
      {removable && (
        <section className="mt-8 rounded-xl border border-red-200 bg-red-50/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0"><h3 className="text-sm font-semibold text-red-800">{t('Remove the service')}</h3>
              <p className="text-sm text-stone-600">{s.connections.length && s.scope !== 'environment' ? t('Disconnect the sites first.') : s.scope === 'environment' ? t('Its variables are removed from the site, which is redeployed. Its data is erased for good.') : t('Its containers and its data are erased for good.')}</p></div>
            <button className="btn-danger" disabled={s.connections.length > 0 && s.scope !== 'environment'} onClick={() => setRemove(true)}><Trash2 className="h-4 w-4" />{t('Remove')}</button>
          </div>
        </section>
      )}
      <ConfirmByName open={remove} onClose={() => setRemove(false)} title={t('Remove {name}', { name: s.name })} name={s.name} action={t('Remove')} pending={del.isPending} error={del.error} onConfirm={() => del.mutate()}
        description={t('Its data is erased for good: export what matters first.')} />
    </>
  );
}

function AccessPanel({ s }: { s: any }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [domain, setDomain] = useState(s.domain ?? '');
  const m = useMutation({ mutationFn: () => api('PUT', `/services/${s.id}/domain`, { domain: domain || null }), onSuccess: () => { setEditing(false); toast(t('Domain saved, the service restarts')); queryClient.invalidateQueries({ queryKey: ['services'] }); } });
  return (
    <Panel title={t('Public access')} actions={s.can_manage && !editing ? <button className="btn-ghost" onClick={() => setEditing(true)}>{s.domain ? t('Change') : t('Add a domain')}</button> : null}>
      {editing ? (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
          <input className="input" aria-label={t('Domain')} placeholder="app.example.com" value={domain} onChange={(e) => setDomain(e.target.value)} autoFocus />
          <p className="text-xs text-stone-500">{t('With a domain, the other sites of the server can also reach this container, on all its ports. Keep it protected by a password.')}</p>
          <ErrorBox error={m.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setEditing(false)}>{t('Cancel')}</button><button className="btn-primary" disabled={m.isPending}>{t('Save')}</button></div>
        </form>
      ) : s.domain ? (
        <div className="flex items-center gap-2 text-sm"><Globe className="h-4 w-4 text-stone-500" /><a className="font-medium underline-offset-2 hover:underline" href={s.url} target="_blank" rel="noreferrer">{s.domain}</a><span className="text-xs text-stone-500">HTTPS · port {s.web.port}</span></div>
      ) : <p className="text-sm text-stone-600">{t('No domain: the web interface is reachable only from the connected sites.')}</p>}
    </Panel>
  );
}

function SecretsPanel({ secrets }: { secrets: { key: string; label: string; value: string }[] }) {
  const [shown, setShown] = useState<Record<string, boolean>>({});
  return (
    <Panel title={t('Credentials')}>
      <dl className="space-y-2 text-sm">
        {secrets.map((x) => (
          <div key={x.key} className="flex flex-wrap items-center gap-2">
            <dt className="w-40 shrink-0 text-stone-600">{x.label}</dt>
            <dd className="flex min-w-0 flex-1 items-center gap-1">
              <code className="min-w-0 flex-1 truncate rounded bg-stone-100 px-2 py-0.5 text-xs">{shown[x.key] ? x.value : '•'.repeat(14)}</code>
              <button type="button" className="rounded p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900" aria-label={shown[x.key] ? t('Hide') : t('Show')} onClick={() => setShown({ ...shown, [x.key]: !shown[x.key] })}>
                {shown[x.key] ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}</button>
              <CopyButton value={x.value} />
            </dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

function ConnectionsPanel({ s }: { s: any }) {
  const toast = useToast();
  const preset = Number(new URLSearchParams(location.search).get('connect')) || '';
  const [adding, setAdding] = useState<boolean>(!!preset);
  const [envId, setEnvId] = useState<number | ''>(preset);
  const [prefix, setPrefix] = useState('');
  const me = useMe();
  const canConnect = s.scope !== 'environment' && (s.can_manage || s.scope === 'server');
  const targets = useQuery({ queryKey: ['service-targets', s.client_id, s.server_id], queryFn: () => get(`/services/targets?${s.client_id ? `client_id=${s.client_id}&` : ''}server_id=${s.server_id}`), enabled: canConnect && adding });
  const envs = (targets.data?.environments ?? []).filter((e: any) => e.server_id === s.server_id && (!s.shared_clients || s.scope !== 'server' || s.shared_clients.includes(e.client_id)) && !s.connections.some((c: any) => c.environment_id === e.id));
  const ready = s.status === 'running' || s.status === 'stopped';
  const add = useMutation({
    mutationFn: () => post(`/services/${s.id}/connections`, { environment_id: envId, prefix: prefix || undefined }),
    onSuccess: (r: any) => { setAdding(false); setEnvId(''); setPrefix(''); history.replaceState(null, '', location.pathname); toast(t('Site connected: {vars}. Redeployment started.', { vars: r.variables.join(', ') })); queryClient.invalidateQueries({ queryKey: ['services'] }); },
  });
  const del = useMutation({ mutationFn: (cid: number) => api('DELETE', `/services/${s.id}/connections/${cid}`), onSuccess: () => { toast(t('Site disconnected, its variables removed')); queryClient.invalidateQueries({ queryKey: ['services'] }); }, onError: (e: any) => toast(e.message, 'error') });
  return (
    <Panel title={t('Connected sites')} actions={canConnect && !adding ? <button className="btn-ghost" disabled={!ready} title={ready ? undefined : t('Wait for the end of the installation')} onClick={() => setAdding(true)}><Link2 className="h-4 w-4" />{t('Connect a site')}</button> : null}>
      {s.scope === 'environment' && <p className="mb-2 text-sm text-stone-600">{t('Private to this site: share it to connect other sites.')}</p>}
      {s.scope === 'server' && !isStaff(me) && <p className="mb-2 text-sm text-stone-600">{t('Provided by your host.')}</p>}
      {s.connections.length === 0 && !adding && <p className="text-sm text-stone-600">{t('A connected site reaches the service over the private network of the server and receives its address in variables.')}</p>}
      <ul className="space-y-2">
        {s.connections.map((c: any) => (
          <li key={c.id} className="rounded-lg border border-stone-200 p-2.5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Link className="font-medium underline-offset-2 hover:underline" to={`/environments/${c.environment_id}`}>{c.site_name} · {c.env_name}</Link>
              <span className="text-xs text-stone-500">{t('reaches it as')} <code>{c.alias}</code></span>
              {canConnect && (s.can_manage || c.site_id) && <button className="ml-auto rounded p-1 text-stone-500 hover:bg-stone-100 hover:text-red-700" aria-label={t('Disconnect')} title={t('Disconnect')}
                onClick={() => { if (confirm(t('Disconnect {site}? Its variables {vars} are removed and it is redeployed.', { site: c.site_name, vars: c.variables.join(', ') }))) del.mutate(c.id); }}><Unlink className="h-4 w-4" /></button>}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">{c.variables.map((v: string) => <code key={v} className="rounded-sm bg-stone-100 px-1.5 py-px text-[11px] text-stone-700">{v}</code>)}</div>
          </li>
        ))}
      </ul>
      {adding && (
        <form className="mt-3 space-y-2 rounded-lg border border-stone-200 p-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
          {targets.data && envs.length === 0 ? <p className="text-sm text-stone-600">{t('No other site of this customer on this server.')}</p> : <>
            <div><label className="label" htmlFor="con-env">{t('Site')}</label>
              <select id="con-env" className="input" required value={envId} onChange={(e) => setEnvId(e.target.value ? Number(e.target.value) : '')}>
                <option value="">{t('Choose…')}</option>
                {envs.map((e: any) => <option key={e.id} value={e.id}>{e.site_name} · {e.name}</option>)}
              </select></div>
            <div><label className="label" htmlFor="con-prefix">{t('Variable prefix (optional)')}</label>
              <input id="con-prefix" className="input font-mono" placeholder="ANALYTICS" value={prefix} onChange={(e) => setPrefix(e.target.value.toUpperCase())} />
              <p className="mt-1 text-xs text-stone-500">{t('Only if the site already has variables with the same names. Otherwise the service picks one by itself.')}</p></div>
          </>}
          <ErrorBox error={add.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => { setAdding(false); history.replaceState(null, '', location.pathname); }}>{t('Cancel')}</button>
            <button className="btn-primary" disabled={add.isPending || !envId}>{add.isPending ? t('Connecting…') : t('Connect')}</button></div>
        </form>
      )}
    </Panel>
  );
}

function LogsPanel({ s }: { s: any }) {
  const [container, setContainer] = useState<string>(s.web?.container ?? s.containers[0].name);
  const q = useQuery({ queryKey: ['services', s.id, 'logs', container], queryFn: () => get(`/services/${s.id}/logs?container=${encodeURIComponent(container)}&lines=200`), retry: false });
  return (
    <section className="mt-6">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="flex-1 text-sm font-semibold">{t('Logs')}</h2>
        {s.containers.length > 1 && <select aria-label={t('Container')} className="input w-auto" value={container} onChange={(e) => setContainer(e.target.value)}>{s.containers.map((c: any) => <option key={c.name}>{c.name}</option>)}</select>}
        <button className="btn-ghost" onClick={() => q.refetch()}><RefreshCw className="h-4 w-4" />{t('Refresh')}</button>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : <pre className="max-h-96 overflow-auto rounded-xl bg-code p-4 font-mono text-xs leading-relaxed text-code-ink">{q.data?.logs || '…'}</pre>}
    </section>
  );
}

/** On / off: stopping keeps the data and the connections; the sites simply cannot reach it until it is on again. */
function EnableSwitch({ on, pending, onChange }: { on: boolean; pending: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={pending} onClick={() => onChange(!on)}
      className="btn-ghost" title={on ? t('Turn off: the data and the connections are kept') : t('Turn on')}>
      <span aria-hidden className={`relative inline-block h-4 w-7 rounded-full transition-colors duration-150 ${on ? 'bg-emerald-700' : 'bg-stone-300'}`}>
        <span className={`absolute left-0 top-0.5 h-3 w-3 rounded-full bg-surface transition-transform duration-150 ease-out-quick ${on ? 'translate-x-3.5' : 'translate-x-0.5'}`} /></span>
      {on ? t('On') : t('Off')}
    </button>
  );
}

function ScopePanel({ s }: { s: any }) {
  const me = useMe();
  const toast = useToast();
  const m = useMutation({ mutationFn: (scope: string) => api('PUT', `/services/${s.id}/scope`, { scope }), onSuccess: () => { toast(t('Saved')); queryClient.invalidateQueries({ queryKey: ['services'] }); }, onError: (e: any) => toast(e.message, 'error') });
  const accounts = useMutation({ mutationFn: (client_ids: number[]) => api('PUT', `/services/${s.id}/clients`, { client_ids }), onSuccess: () => { toast(t('Saved')); queryClient.invalidateQueries({ queryKey: ['services'] }); }, onError: (e: any) => toast(e.message, 'error') });
  const options = (['environment', 'client', 'server'] as const).filter((k) => k !== 'server' || isStaff(me));
  return (
    <Panel title={t('Who can use it')}>
      <div role="radiogroup" aria-label={t('Who can use it')} className="space-y-2">
        {options.map((k) => {
          const I = SCOPE_ICON[k];
          const blocked = k === 'environment' && s.connections.length !== 1;
          return (
            <label key={k} className={`flex items-start gap-2.5 rounded-lg border p-2.5 text-sm ${s.scope === k ? 'border-stone-900' : 'border-stone-200'} ${blocked && s.scope !== k ? 'opacity-55' : 'cursor-pointer'}`}>
              <input type="radio" className="mt-1" name={`scope-${s.id}`} checked={s.scope === k} disabled={m.isPending || (blocked && s.scope !== k)} onChange={() => m.mutate(k)} />
              <I aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-stone-500" />
              <span><span className="font-semibold">{SCOPE[k]}</span><br /><span className="text-xs text-stone-500">{k === 'environment' ? t('Only one site reaches it.') : k === 'client' ? t('Several sites of the customer can be connected.') : t('The sites of the customer accounts you choose (hosting team only).')}</span></span>
            </label>
          );
        })}
      </div>
      {s.scope === 'server' && isStaff(me) && <ServerAccounts key={s.shared_clients.join()} title={t('Accounts that can use it')} none={t('None: no customer sees it until you choose an account.')} chosen={s.shared_clients} editable busy={accounts.isPending} onSave={(ids) => accounts.mutate(ids)} />}
    </Panel>
  );
}

// ---------- the Services tab of an environment ----------
export function EnvironmentServicesTab({ envId, canEdit }: { envId: number; canEdit: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['services', 'env', envId], queryFn: () => get(`/environments/${envId}/resources`), refetchInterval: (qq) => (qq.state.data?.attached?.some((s: any) => s.status === 'deploying') ? 2000 : false) });
  const [picker, setPicker] = useState(false);
  const [install, setInstall] = useState<any>(null);
  const [importing, setImporting] = useState<'image' | 'compose' | null>(null);
  const me = useMe();
  const planned = isStaff(me) || hasFeature(me, 'services');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['services'] });
  const connect = useMutation({ mutationFn: (sid: number) => post(`/services/${sid}/connections`, { environment_id: envId }), onSuccess: (r: any) => { toast(t('Site connected: {vars}. Redeployment started.', { vars: r.variables.join(', ') })); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const disconnect = useMutation({ mutationFn: ({ sid, cid }: { sid: number; cid: number }) => api('DELETE', `/services/${sid}/connections/${cid}`), onSuccess: () => { toast(t('Site disconnected, its variables removed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const action = useMutation({ mutationFn: ({ sid, a }: { sid: number; a: string }) => post(`/services/${sid}/actions`, { action: a }), onSuccess: refresh, onError: (e: any) => toast(e.message, 'error') });
  // Databases created by the former "databases and caches next to the site" section: listed here with the rest.
  const legacy = useQuery({ queryKey: ['env', envId, 'services'], queryFn: () => get(`/environments/${envId}/services`) });
  const delLegacy = useMutation({ mutationFn: ({ id, confirm }: { id: number; confirm: string }) => api('DELETE', `/environments/${envId}/services/${id}`, { confirm }),
    onSuccess: () => { toast(t('Removed: the container, its data and the variable are gone, the site is redeployed')); queryClient.invalidateQueries({ queryKey: ['env', envId] }); }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  const env: EnvTarget = { id: envId, label: '', client_id: d.client_id, server_id: d.server_id };
  const row = (s: any, here: boolean) => (
    <li key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
      <Monogram name={s.name} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2"><Link to={`/services/${s.id}`} className="font-semibold underline-offset-2 hover:underline">{s.name}</Link><Status value={SVC_STATUS[s.status] ?? s.status} /><ScopeBadge scope={s.scope} /></div>
        {here && s.here ? (
          <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-stone-500">{t('reaches it as')} <code className="text-stone-700">{s.here.alias}</code> ·
            {s.here.variables.map((v: string) => <code key={v} className="rounded-sm bg-stone-100 px-1.5 py-px text-[11px] text-stone-700">{v}</code>)}</div>
        ) : <div className="mt-0.5 text-xs text-stone-500">{s.template_id ?? SOURCE[s.source]} · {memLabel(s.memory_mb)}{s.domain ? ` · ${s.domain}` : ''}</div>}
      </div>
      {canEdit && here && s.can_manage && !s.moved && (s.status === 'running' || s.status === 'stopped') && <EnableSwitch on={s.status === 'running'} pending={action.isPending} onChange={(v) => action.mutate({ sid: s.id, a: v ? 'start' : 'stop' })} />}
      {canEdit && here && s.here && s.scope !== 'environment' && <button className="btn-ghost" onClick={() => { if (confirm(t('Disconnect {site}? Its variables {vars} are removed and it is redeployed.', { site: s.name, vars: s.here.variables.join(', ') }))) disconnect.mutate({ sid: s.id, cid: s.here.connection_id }); }}><Unlink className="h-4 w-4" />{t('Disconnect')}</button>}
      {canEdit && !here && <button className="btn-ghost" disabled={connect.isPending || !(s.status === 'running' || s.status === 'stopped')} onClick={() => connect.mutate(s.id)}><Link2 className="h-4 w-4" />{t('Connect')}</button>}
    </li>
  );
  return (
    <>
      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 px-4 py-3">
          <div className="min-w-0"><h2 className="text-sm font-semibold">{t('Services of this site')}</h2>
            <p className="text-sm text-stone-600">{t('A database, a cache, a search engine… added here is private to this site: only its network reaches it.')}</p></div>
          {canEdit && d.available_engine && planned && <button className="btn-primary" onClick={() => setPicker(true)}><Plus className="h-4 w-4" />{t('Add a service')}</button>}
        </div>
        {d.attached.length === 0 && !legacy.data?.services?.length ? <div className="px-4 py-6 text-sm text-stone-500">{planned ? t('No service yet.') : t('Your plan does not include adding services. Ask your host to add them.')}</div> : (
          <ul className="divide-y divide-stone-100">
            {d.attached.map((s: any) => row(s, true))}
            {(legacy.data?.services ?? []).map((l: any) => (
              <li key={`legacy-${l.id}`} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Monogram name={l.label} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{l.label}</span><ScopeBadge scope="environment" /></div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-stone-500">{t('Added before the catalogue')} · <code className="rounded-sm bg-stone-100 px-1.5 py-px text-[11px] text-stone-700">{l.env_var}</code></div>
                </div>
                {canEdit && <button className="btn-ghost text-red-700" onClick={() => { const c = prompt(t('The data will be lost. Type {env_var} to confirm:', { env_var: l.env_var })); if (c) delLegacy.mutate({ id: l.id, confirm: c }); }}><Trash2 className="h-4 w-4" />{t('Remove')}</button>}
              </li>
            ))}
          </ul>
        )}
      </section>
      {d.available.length > 0 && (
        <section className="card mt-4">
          <div className="border-b border-stone-100 px-4 py-3"><h2 className="text-sm font-semibold">{t('Available to connect')}</h2>
            <p className="text-sm text-stone-600">{t('Shared services of the customer and those your host offers.')}</p></div>
          <ul className="divide-y divide-stone-100">{d.available.map((s: any) => row(s, false))}</ul>
        </section>
      )}
      {picker && <CatalogPicker onClose={() => setPicker(false)} onPick={(e) => { setPicker(false); setInstall({ kind: 'catalog', entry: e }); }} onImport={(k) => { setPicker(false); setImporting(k); }} />}
      {importing && <ImportDialog kind={importing} onClose={() => setImporting(null)} onDraft={(dr) => { setImporting(null); setInstall({ kind: importing, draft: dr }); }} />}
      {install && <InstallDialog spec={install} env={{ ...env, label: t('this site') }} onClose={() => setInstall(null)} onDone={refresh} />}
    </>
  );
}

function CatalogPicker({ onClose, onPick, onImport }: { onClose: () => void; onPick: (e: any) => void; onImport: (k: 'image' | 'compose') => void }) {
  const catalog = useQuery({ queryKey: ['service-catalog'], queryFn: () => get('/service-catalog') });
  const [search, setSearch] = useState('');
  const [cat, setCat] = useState('all');
  const all: any[] = catalog.data?.services ?? [];
  const match = (e: any) => !search || `${e.name} ${e.description} ${CATEGORY[e.category] ?? ''}`.toLowerCase().includes(search.toLowerCase());
  const found = all.filter(match);
  // Categories in a fixed, meaningful order (databases first: what a site needs most).
  const order = Object.keys(CATEGORY);
  const cats = order.filter((c) => all.some((e) => e.category === c));
  const groups = (cat === 'all' ? cats : [cat]).map((c) => [c, found.filter((e) => e.category === c)] as const).filter(([, l]) => l.length > 0);
  const catBtn = (c: string, label: string, n: number) => (
    <button key={c} type="button" role="tab" aria-selected={cat === c} onClick={() => setCat(c)}
      className={`flex shrink-0 items-center justify-between gap-3 whitespace-nowrap rounded-md px-2.5 py-1.5 text-left text-sm transition-colors duration-150 lg:w-full ${cat === c ? 'bg-inverse font-semibold text-on-inverse' : 'text-stone-700 hover:bg-stone-100'}`}>
      <span>{label}</span><span className={`text-xs ${cat === c ? 'text-on-inverse/70' : 'text-stone-500'}`}>{n}</span>
    </button>
  );
  return (
    <Modal open onClose={onClose} title={t('Add a service')} size="full">
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        <label className="relative block"><span className="sr-only">{t('Search the catalogue')}</span>
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-500" />
          <input className="input py-2 pl-9 text-base" autoFocus placeholder={t('Redis, PostgreSQL, Meilisearch…')} value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        {!catalog.data ? <Loading error={catalog.error} /> : (
          <div className="flex min-h-0 flex-1 flex-col gap-4 lg:flex-row">
            <nav role="tablist" aria-label={t('Categories')} className="-mx-1 flex shrink-0 gap-1 overflow-x-auto px-1 pb-1 [scrollbar-width:none] lg:w-56 lg:flex-col lg:overflow-y-auto">
              {catBtn('all', t('All'), found.length)}
              {cats.map((c) => catBtn(c, CATEGORY[c] ?? c, found.filter((e) => e.category === c).length))}
            </nav>
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              {groups.length === 0 && <Empty>{t('No service matches this search.')}</Empty>}
              {groups.map(([c, list]) => (
                <section key={c} className="mb-6 last:mb-0" aria-labelledby={`pick-${c}`}>
                  <h3 id={`pick-${c}`} className="mb-2 text-[13px] font-semibold text-stone-600">{CATEGORY[c] ?? c} <span className="font-normal text-stone-500">· {list.length}</span></h3>
                  <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                    {list.map((e) => (
                      <button key={e.id} type="button" onClick={() => onPick(e)} disabled={!e.installable} title={e.installable ? undefined : t('On request to the hosting team')}
                        className="group flex items-start gap-3 disabled:cursor-not-allowed disabled:opacity-55 rounded-lg border border-stone-200 bg-surface p-3 text-left transition-[border-color,transform] duration-150 ease-out-quick hover:border-stone-400 active:scale-[.99] focus-visible:outline-2 focus-visible:outline-focus motion-reduce:active:scale-100">
                        <Monogram name={e.name} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-2"><span className="font-semibold">{e.name}</span><span className="shrink-0 text-xs text-stone-500">{memLabel(e.memory_mb)}</span></span>
                          <span className="mt-0.5 line-clamp-2 block text-xs text-stone-600">{e.description}</span>
                          <span className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-stone-500">{e.web ? <><Globe className="h-3 w-3" />{t('Web interface')}</> : <><Lock className="h-3 w-3" />{t('Private network')}</>}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-stone-100 pt-3 text-sm">
          <span className="text-stone-600">{t('Not in the catalogue?')}</span>
          <button type="button" className="btn-ghost" onClick={() => onImport('image')}><Container className="h-4 w-4" />{t('Docker image')}</button>
          <button type="button" className="btn-ghost" onClick={() => onImport('compose')}><FileCode2 className="h-4 w-4" />{t('Compose file')}</button>
        </div>
      </div>
    </Modal>
  );
}

export const ServicesNavIcon = Boxes;
