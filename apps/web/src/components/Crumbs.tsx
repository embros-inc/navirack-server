/**
 * Breadcrumb of a site, as in Coolify (team / project / environment / resource): customer › site › environment ›
 * resource, then the resource's state. Each level is also a switcher: one click lists the other sites, the other
 * environments of the site, or the resources of the environment (the site's application and its services), so you
 * jump from production to staging, or from the site to its database, without going back.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AppWindow, Boxes, Check, ChevronsUpDown, Globe, Layers, Plus, Search } from 'lucide-react';
import { get } from '../api';
import { isStaff, useMe } from '../me';
import { CrumbSep, TopbarCrumbs } from './Topbar';
import { matches } from './CommandPalette';
import { t } from '../i18n';

// ---------------------------------------------------------------------------------------------------- state dot
type Tone = 'ok' | 'busy' | 'err' | 'idle' | 'info';
const TONE_OF: Record<string, Tone> = {
  running: 'ok', active: 'ok', deploying: 'busy', provisioning: 'busy', stopped: 'idle', sleeping: 'info', suspended: 'err', error: 'err', failed: 'err', removed: 'idle',
};
const DOT: Record<Tone, string> = { ok: 'bg-emerald-600', busy: 'bg-amber-500', err: 'bg-red-600', idle: 'bg-stone-400', info: 'bg-sky-600' };
const STATE_LABEL: Record<string, string> = {
  running: t('Running'), active: t('Running'), deploying: t('Deploying…'), provisioning: t('Creating…'), stopped: t('Stopped'), sleeping: t('Asleep'),
  suspended: t('Suspended'), error: t('Error'), failed: t('Failed'), removed: t('Removed'),
};
export function StateDot({ status, className = '' }: { status: string; className?: string }) {
  const tone = TONE_OF[status] ?? 'idle';
  return (
    <span aria-hidden className={`relative inline-flex h-2 w-2 shrink-0 ${className}`}>
      {tone === 'busy' && <span className="absolute inset-0 animate-ping rounded-full bg-amber-400 opacity-60 motion-reduce:hidden" />}
      <span className={`relative h-2 w-2 rounded-full ${DOT[tone]}`} />
    </span>
  );
}
/** The resource's state after the last level: dot + word (never colour alone). */
export function CrumbState({ status }: { status: string }) {
  return <span className="ml-1 inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm text-stone-600"><StateDot status={status} />{STATE_LABEL[status] ?? status}</span>;
}

// ---------------------------------------------------------------------------------------------------- switcher
export interface SwitchOption { key: string; label: string; hint?: string; to: string; status?: string; icon?: typeof Globe; keywords?: string }

/** One level of the breadcrumb: its name links to it, the chevron opens the list of its siblings. */
export function CrumbSwitcher({ label, to, icon: Icon, options, current, title, footer, strong }: {
  label: string; to: string; icon?: typeof Globe; options: SwitchOption[]; current: string; title: string; footer?: ReactNode; strong?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const nav = useNavigate();
  useEffect(() => {
    if (!open) { setQ(''); return; }
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const list = useMemo(() => (q.trim() ? options.filter((o) => matches({ label: o.label, keywords: `${o.hint ?? ''} ${o.keywords ?? ''}` }, q)) : options), [options, q]);
  useEffect(() => setSel(Math.max(0, list.findIndex((o) => o.key === current))), [list, current]);
  const searchable = options.length > 6;
  // Fixed position, from the button: on phones the breadcrumb scrolls sideways and would clip an absolute list.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const place = () => { const r = box.current?.getBoundingClientRect(); if (r) setPos({ top: r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - 296)) }); };
    place();
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);
  const go = (o?: SwitchOption) => { if (!o) return; setOpen(false); nav(o.to); };
  return (
    <div ref={box} className="relative flex min-w-0 shrink-0 items-center">
      <Link to={to} className={`flex min-w-0 items-center gap-1.5 rounded-l-md py-1 pl-1.5 pr-1 text-sm transition-colors duration-150 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-brand-500 ${strong ? 'font-semibold text-stone-900' : 'text-stone-700'}`}>
        {Icon && <Icon aria-hidden className="h-3.5 w-3.5 shrink-0 text-stone-400" />}
        <span className="max-w-[14rem] truncate">{label}</span>
      </Link>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} aria-controls={id} aria-label={title} title={title}
        onClick={() => setOpen((o) => !o)}
        className={`grid h-7 w-5 place-items-center rounded-r-md text-stone-400 transition-colors duration-150 hover:bg-stone-100 hover:text-stone-700 focus-visible:outline-2 focus-visible:outline-brand-500 ${open ? 'bg-stone-100 text-stone-700' : ''}`}>
        <ChevronsUpDown aria-hidden className="h-3.5 w-3.5" />
      </button>
      {open && pos && (
        <div style={{ top: pos.top, left: pos.left }} className="fixed z-50 w-72 origin-top-left animate-[nv-pop_160ms_cubic-bezier(0.23,1,0.32,1)] overflow-hidden rounded-xl bg-surface text-stone-900 shadow-pop ring-1 ring-stone-200 motion-reduce:animate-none"
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setOpen(false); box.current?.querySelector<HTMLElement>('button')?.focus(); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(list.length - 1, s + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
            else if (e.key === 'Enter') { e.preventDefault(); go(list[sel]); }
          }}>
          <div className="border-b border-stone-100 px-3 py-2 text-xs font-semibold text-stone-500">{title}</div>
          {searchable && (
            <div className="flex items-center gap-2 border-b border-stone-100 px-3">
              <Search aria-hidden className="h-3.5 w-3.5 text-stone-400" />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Filter…')} aria-label={t('Filter')} className="w-full bg-transparent py-2 text-sm outline-none" />
            </div>
          )}
          <ul id={id} role="listbox" aria-label={title} tabIndex={searchable ? undefined : -1} ref={(el) => { if (el && !searchable) el.focus(); }} className="max-h-72 overflow-y-auto py-1 outline-none">
            {list.length === 0 && <li className="px-3 py-3 text-sm text-stone-500">{t('No match.')}</li>}
            {list.map((o, i) => {
              const OI = o.icon;
              return (
                <li key={o.key} role="option" aria-selected={o.key === current} onMouseEnter={() => setSel(i)} onClick={() => go(o)}
                  className={`mx-1 flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm ${i === sel ? 'bg-stone-100' : ''}`}>
                  {o.status ? <StateDot status={o.status} /> : OI ? <OI aria-hidden className="h-3.5 w-3.5 shrink-0 text-stone-400" /> : null}
                  <span className="min-w-0 flex-1"><span className={`block truncate ${o.key === current ? 'font-semibold' : ''}`}>{o.label}</span>{o.hint && <span className="block truncate text-xs text-stone-500">{o.hint}</span>}</span>
                  {o.key === current && <Check aria-hidden className="h-4 w-4 shrink-0 text-brand-700" />}
                </li>
              );
            })}
          </ul>
          {footer && <div className="border-t border-stone-100 p-1" onClick={() => setOpen(false)}>{footer}</div>}
        </div>
      )}
    </div>
  );
}

const footLink = 'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm text-stone-600 transition-colors duration-150 hover:bg-stone-100 hover:text-stone-900';

// ---------------------------------------------------------------------------------------------------- site trail
interface TrailProps {
  /** The site; found from the environment when not given. */
  siteId?: number;
  /** The environment being viewed, if any. */
  envId?: number;
  /** The resource being viewed: 'app' (the site's application) or a service id. */
  resource?: 'app' | number;
  /** The state shown after the last level. */
  status?: string;
}

/** customer › site › environment › resource · state, put in the top bar. */
export function SiteTrail({ siteId, envId, resource, status }: TrailProps) {
  const me = useMe();
  const sites = useQuery<any[]>({ queryKey: ['sites'], queryFn: () => get('/sites'), staleTime: 30_000 });
  const res = useQuery<any>({ queryKey: ['services', 'env', envId], queryFn: () => get(`/environments/${envId}/resources`), enabled: !!envId && resource !== undefined, staleTime: 15_000 });
  const site = sites.data?.find((s) => (siteId ? s.id === siteId : s.environments?.some((e: any) => e.id === envId)));
  if (!site) return null;
  const env = site.environments?.find((e: any) => e.id === envId);
  const siteOptions: SwitchOption[] = (sites.data ?? []).map((s) => ({
    key: `s${s.id}`, label: s.name, hint: isStaff(me) ? s.client_name : (s.environments ?? []).map((e: any) => e.name).join(', '),
    to: `/sites/${s.id}`, icon: Globe, keywords: (s.environments ?? []).flatMap((e: any) => e.domains ?? []).join(' '),
  }));
  const envOptions: SwitchOption[] = (site.environments ?? []).map((e: any) => ({
    key: `e${e.id}`, label: e.name, hint: (e.domains ?? [])[0] ?? e.runtime_branch, to: `/environments/${e.id}`, status: e.status,
  }));
  const services: any[] = res.data?.attached ?? [];
  const resOptions: SwitchOption[] = env ? [
    { key: 'app', label: t('Application'), hint: (env.domains ?? [])[0] ?? site.runtime_pack, to: `/environments/${env.id}`, status: env.status },
    ...services.map((s) => ({ key: `svc${s.id}`, label: s.name, hint: s.template_id ?? s.source, to: `/services/${s.id}`, status: s.status })),
  ] : [];
  const currentRes = resource === 'app' ? 'app' : resource !== undefined ? `svc${resource}` : '';
  const resLabel = resource === 'app' ? t('Application') : services.find((s) => s.id === resource)?.name ?? '';
  return (
    <TopbarCrumbs>
      <ol className="flex min-w-0 items-center gap-0.5 max-lg:w-max max-lg:shrink-0">
        {isStaff(me) && site.client_name && (
          <>
            <li className="shrink-0 max-lg:hidden"><Link to={`/clients/${site.client_id}`} className="rounded-md px-1.5 py-1 text-sm text-stone-500 transition-colors duration-150 hover:bg-stone-100 hover:text-stone-800">{site.client_name}</Link></li>
            <li aria-hidden className="max-lg:hidden"><CrumbSep /></li>
          </>
        )}
        <li className="min-w-0"><CrumbSwitcher label={site.name} to={`/sites/${site.id}`} icon={Globe} options={siteOptions} current={`s${site.id}`} title={t('Switch site')} strong={!env}
          footer={<Link to="/sites" className={footLink}><Layers aria-hidden className="h-4 w-4" />{t('All sites')}</Link>} /></li>
        {env && (
          <>
            <li aria-hidden><CrumbSep /></li>
            <li className="min-w-0"><CrumbSwitcher label={env.name} to={`/environments/${env.id}`} options={envOptions} current={`e${env.id}`} title={t('Switch environment')} strong={resource === undefined}
              footer={<Link to={`/sites/${site.id}`} className={footLink}><Plus aria-hidden className="h-4 w-4" />{t('Manage environments')}</Link>} /></li>
          </>
        )}
        {env && resource !== undefined && (
          <>
            <li aria-hidden><CrumbSep /></li>
            <li className="min-w-0"><CrumbSwitcher label={resLabel || '…'} to={resource === 'app' ? `/environments/${env.id}` : `/services/${resource}`} icon={resource === 'app' ? AppWindow : Boxes}
              options={resOptions} current={currentRes} title={t('Resources of this environment')} strong
              footer={<Link to={`/environments/${env.id}/services`} className={footLink}><Plus aria-hidden className="h-4 w-4" />{t('Add a service')}</Link>} /></li>
          </>
        )}
        {status && <li className="shrink-0 pl-1"><CrumbState status={status} /></li>}
      </ol>
    </TopbarCrumbs>
  );
}

/** Services › service · state, for a service shared by several sites (no single environment to show). */
export function ServiceTrail({ name, status }: { name: string; status: string }) {
  return (
    <TopbarCrumbs>
      <ol className="flex min-w-0 items-center gap-0.5 max-lg:w-max max-lg:shrink-0">
        <li className="shrink-0"><Link to="/services" className="rounded-md px-1.5 py-1 text-sm text-stone-500 transition-colors duration-150 hover:bg-stone-100 hover:text-stone-800">{t('Services')}</Link></li>
        <li aria-hidden><CrumbSep /></li>
        <li className="min-w-0 truncate px-1.5 text-sm font-semibold text-stone-900">{name}</li>
        <li className="shrink-0 pl-1"><CrumbState status={status} /></li>
      </ol>
    </TopbarCrumbs>
  );
}
