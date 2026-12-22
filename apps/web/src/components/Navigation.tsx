/**
 * Side menu, grouped by what people come to do: host sites, handle domains and e-mail, serve customers, run the
 * infrastructure, keep things safe, customise the panel. Groups fold so the menu stays short; the group of the page
 * being viewed is always open, and a folded group still shows its badges (urgent alerts, available updates).
 * A client with few entries sees plain headings, without folding: nothing to learn.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { NavLink, matchPath, useLocation } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import {
  ArrowLeftRight, BadgeCheck, Bell, Blocks, Bot, Boxes, ChevronDown, ChevronsUpDown, DatabaseBackup, ExternalLink, Flag, Globe, HardDrive, KeyRound, Layers, LayoutDashboard, LogOut,
  Cpu, LifeBuoy, Mail, Megaphone, Monitor, Moon, Network, Package, Palette, Puzzle, Scale, ScrollText, Settings, ShieldCheck, SlidersHorizontal, Sparkles, Sun, UserCog, Users, Webhook,
  type LucideIcon,
} from 'lucide-react';
import { api, post, queryClient } from '../api';
import { hasFeature, isStaff, type Me } from '../me';
import { NAV_ICONS, type ExtensionNav } from '../extensions';
import { storedMode, useAppearance, useSetAppearance, type Mode } from '../theme';
import { t } from '../i18n';
import { Avatar } from './Avatar';
import { BUTTON_ICONS, fillUrl, useView, type PanelButton } from '../view';

export type GroupId = 'main' | 'hosting' | 'domains' | 'customers' | 'infrastructure' | 'security' | 'access' | 'customize' | 'account' | 'shortcuts';
export interface NavItem { to: string; label: string; icon: LucideIcon; end?: boolean; badge?: number; badgeTone?: 'alert' | 'accent'; badgeTitle?: string; external?: boolean; /** Other paths of the same subject: the entry stays lit on them. */ also?: string[] }
export interface NavGroup { id: GroupId; label: string | null; items: NavItem[] }

export interface NavInputs {
  me: Me;
  urgent: number;
  updatesBehind: number;
  extMain: ExtensionNav[];
  extAdmin: ExtensionNav[];
  licenceShown: boolean;
  moduleLinks: { id: string; label: string; url: string }[];
  /** Simple view: advanced entries are left out (the person can switch to the full view at any time). */
  simple?: boolean;
  /** Custom buttons of the panel placed in the menu (Settings > Links and buttons). */
  shortcuts?: PanelButton[];
}

const GROUP_LABEL: Record<GroupId, string | null> = {
  main: null,
  hosting: t('Hosting'),
  domains: t('Domains and e-mail'),
  customers: t('Customers and offers'),
  infrastructure: t('Infrastructure'),
  security: t('Security and compliance'),
  access: t('API and integrations'),
  customize: t('Customisation'),
  account: t('My account'),
  shortcuts: t('Shortcuts'),
};

/** The menu for this person: only what their role and plan give them. */
export function buildNav({ me, urgent, updatesBehind, extMain, extAdmin, licenceShown, moduleLinks, simple = false, shortcuts = [] }: NavInputs): NavGroup[] {
  const staff = isStaff(me);
  const owner = staff || me.clientRole === 'owner';
  const g: Record<GroupId, NavItem[]> = { main: [], hosting: [], domains: [], customers: [], infrastructure: [], security: [], access: [], customize: [], account: [], shortcuts: [] };
  const securityItem: NavItem = { to: '/security', label: t('Security'), icon: ShieldCheck, badge: urgent, badgeTone: 'alert', badgeTitle: t('{n} urgent alert(s)', { n: urgent }) };

  g.main.push({ to: '/', label: t('Dashboard'), icon: LayoutDashboard, end: true });
  g.hosting.push({ to: '/sites', label: t('Sites'), icon: Globe }, { to: '/services', label: t('Services'), icon: Boxes });
  if (owner && hasFeature(me, 'wordpress')) g.hosting.push({ to: '/wordpress', label: 'WordPress', icon: Blocks });
  if (owner && hasFeature(me, 'dns')) g.domains.push({ to: '/dns', label: 'DNS', icon: Network });
  if ((owner || me.mailAccess) && hasFeature(me, 'mailboxes')) g.domains.push({ to: '/mail', label: t('Mailboxes'), icon: Mail });
  // Integrations (forges, registries, webhooks) are for developers: not in a customer's simple view.
  const integrations: NavItem | null = owner && !(simple && !staff) && (staff || hasFeature(me, 'webhooks') || hasFeature(me, 'git')) ? { to: '/integrations', label: t('Integrations'), icon: Webhook } : null;
  // What opens the panel to programs, apart from the profile, which is about the person.
  const apiTokens: NavItem | null = hasFeature(me, 'api_tokens') && !(simple && !staff) ? { to: '/api-tokens', label: t('API tokens'), icon: KeyRound } : null;
  const aiAgents: NavItem | null = hasFeature(me, 'ai_agents') && !me.impersonatorId ? { to: '/ai-access', label: t('AI agents (MCP)'), icon: Bot, also: ['/ai-activity', '/ai-approvals'] } : null;
  const programs = [integrations, apiTokens, aiAgents].filter((i): i is NavItem => !!i);

  if (staff) {
    g.customers.push(
      { to: '/clients', label: t('Customers'), icon: Users },
      { to: '/plans', label: t('Plans'), icon: Package },
      ...(simple ? [] : [{ to: '/catalog', label: t('Version catalogue'), icon: Layers }]),
      { to: '/announcements', label: t('Announcements'), icon: Megaphone },
    );
    if (licenceShown) g.customers.push({ to: '/licence', label: t('Licence'), icon: BadgeCheck });
    g.infrastructure.push(
      { to: '/servers', label: t('Servers'), icon: HardDrive },
      ...(simple ? [] : [{ to: '/software', label: t('Software'), icon: Cpu }]),
      { to: '/backups', label: t('Backups'), icon: DatabaseBackup },
      { to: '/updates', label: t('Updates'), icon: Sparkles, badge: updatesBehind, badgeTone: 'accent', badgeTitle: t('{n} new change(s) available', { n: updatesBehind }) },
    );
    g.security.push(securityItem);
    if (me.compliance) g.security.push({ to: '/compliance', label: t('Compliance'), icon: Scale }, { to: '/abuse', label: t('Abuse reports'), icon: Flag });
    // Who runs the panel, next to what they did.
    g.security.push({ to: '/team', label: t('Team'), icon: UserCog }, { to: '/audit', label: t('Audit log'), icon: ScrollText });
    g.access.push(...programs);
    if (!simple) g.customize.push({ to: '/modules', label: t('Modules'), icon: Puzzle });
    if (me.role === 'superadmin') g.customize.push({ to: '/themes', label: t('Themes'), icon: Palette });
    g.customize.push({ to: '/settings', label: t('Settings'), icon: Settings });
  } else {
    g.account.push(securityItem);
    if (me.clientRole === 'owner') g.account.push({ to: `/clients/${me.clientId}`, label: t('My team'), icon: Users });
    g.account.push(...programs);
  }

  const ext = (n: ExtensionNav, fallback: GroupId) => {
    const id = (n.group && n.group in g ? n.group : fallback) as GroupId;
    g[id].push({ to: n.path, label: n.label, icon: (n.icon && NAV_ICONS[n.icon]) || Puzzle });
  };
  extMain.forEach((n) => ext(n, staff ? 'customize' : 'account'));
  extAdmin.forEach((n) => ext(n, 'customize'));
  moduleLinks.forEach((m) => g.customize.push({ to: m.url, label: m.label, icon: ExternalLink, external: true }));
  // Buttons with placeholders of a site or environment have no meaning in the menu: only plain addresses show here.
  shortcuts.filter((b) => [...b.url.matchAll(/\{([a-z_]+)\}/g)].every((m) => m[1] === 'client' || m[1] === 'client_id'))
    .forEach((b) => g.shortcuts.push({ to: fillUrl(b.url, { client: me.client?.slug ?? '', client_id: me.clientId ?? '' }), label: b.label, icon: BUTTON_ICONS[b.icon] ?? ExternalLink, external: true }));

  const order: GroupId[] = staff
    ? ['main', 'hosting', 'domains', 'customers', 'infrastructure', 'security', 'access', 'customize', 'shortcuts']
    : ['main', 'hosting', 'domains', 'account', 'shortcuts'];
  return order.filter((id) => g[id].length).map((id) => ({ id, label: GROUP_LABEL[id], items: g[id] }));
}

export const isActive = (item: NavItem, path: string) => !item.external && (!!matchPath({ path: item.to, end: !!item.end }, path)
  || (!item.end && path.startsWith(`${item.to}/`)) || !!item.also?.some((p) => path === p || path.startsWith(`${p}/`)));

/** The group the current page belongs to (environments and services count as Hosting). */
export function activeGroup(groups: NavGroup[], path: string): GroupId | null {
  for (const gr of groups) if (gr.items.some((i) => isActive(i, path))) return gr.id;
  if (/^\/(environments|sites|services)(\/|$)/.test(path)) return 'hosting';
  if (/^\/(servers)(\/|$)/.test(path)) return 'infrastructure';
  return null;
}

const STORE_KEY = 'navirack.nav.open';
function readOpen(): Partial<Record<GroupId, boolean>> {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}'); } catch { return {}; }
}

const linkCls = (active: boolean) =>
  `group/link relative flex items-center gap-2.5 rounded-lg px-3 py-[7px] text-sm transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 ${active ? 'bg-brand-600 font-semibold text-brand-ink' : 'text-shell-muted hover:bg-white/8 hover:text-shell-ink'}`;

function Badge({ item }: { item: NavItem }) {
  if (!item.badge) return null;
  const cls = item.badgeTone === 'alert' ? 'bg-red-100 text-red-800' : 'bg-brand-600 text-brand-ink';
  return <span className={`tabular-nums rounded-sm px-1.5 text-[11px] font-semibold ${cls}`} title={item.badgeTitle}>{item.badge > 99 ? '99+' : item.badge}</span>;
}

function Item({ item, path }: { item: NavItem; path: string }) {
  const I = item.icon;
  if (item.external) return <a href={item.to} target="_blank" rel="noreferrer" className={linkCls(false)}><I aria-hidden className="h-4 w-4 shrink-0" /><span className="flex-1 truncate">{item.label}</span></a>;
  return (
    <NavLink to={item.to} end={item.end} className={() => linkCls(isActive(item, path))} aria-current={isActive(item, path) ? 'page' : undefined}>
      <I aria-hidden className="h-4 w-4 shrink-0" /><span className="flex-1 truncate">{item.label}</span><Badge item={item} />
    </NavLink>
  );
}

export function SideNav({ groups }: { groups: NavGroup[] }) {
  const { pathname } = useLocation();
  const current = activeGroup(groups, pathname);
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  // Short menus (most clients) are not folded: headings are enough.
  const foldable = total > 10;
  const [open, setOpen] = useState<Partial<Record<GroupId, boolean>>>(readOpen);
  const toggle = (id: GroupId, now: boolean) => setOpen((o) => {
    const next = { ...o, [id]: !now };
    try { localStorage.setItem(STORE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
    return next;
  });
  return (
    <nav aria-label={t('Main navigation')} className="space-y-1">
      {groups.map((gr) => {
        if (!gr.label) return <div key={gr.id} className="space-y-0.5 pb-2">{gr.items.map((i) => <Item key={i.to} item={i} path={pathname} />)}</div>;
        const isOpen = !foldable || gr.id === current || (open[gr.id] ?? gr.id === 'hosting');
        return <Group key={gr.id} group={gr} open={isOpen} foldable={foldable && gr.id !== current} onToggle={() => toggle(gr.id, isOpen)} path={pathname} />;
      })}
    </nav>
  );
}

function Group({ group, open, foldable, onToggle, path }: { group: NavGroup; open: boolean; foldable: boolean; onToggle: () => void; path: string }) {
  const id = useId();
  const hidden = group.items.filter((i) => i.badge).reduce((n, i) => n + (i.badge ?? 0), 0);
  const alert = group.items.some((i) => i.badge && i.badgeTone === 'alert');
  const head = 'flex w-full items-center gap-2 rounded-md px-3 pb-1 pt-2 text-left text-[12.5px] font-semibold tracking-[0.01em] text-shell-muted/85';
  return (
    <div>
      {foldable ? (
        <button type="button" className={`${head} transition-colors duration-150 hover:text-shell-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500`} aria-expanded={open} aria-controls={id} onClick={onToggle}>
          <span className="flex-1">{group.label}</span>
          {!open && hidden > 0 && <span className={`h-1.5 w-1.5 rounded-full ${alert ? 'bg-red-400' : 'bg-brand-500'}`} aria-label={t('{n} to look at', { n: hidden })} />}
          <ChevronDown aria-hidden className={`h-3.5 w-3.5 transition-transform duration-200 ease-out-quick motion-reduce:transition-none ${open ? '' : '-rotate-90'}`} />
        </button>
      ) : <div className={head}>{group.label}</div>}
      {/* Height animated with grid rows: no measuring, and nothing moves with reduced motion. */}
      <div id={id} className={`grid transition-[grid-template-rows] duration-200 ease-out-quick motion-reduce:transition-none ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="min-h-0 overflow-hidden" inert={!open}>
          <div className="space-y-0.5 pb-1">{group.items.map((i) => <Item key={i.to} item={i} path={path} />)}</div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- account menu
const ROLE: Record<string, string> = { superadmin: t('Super administrator'), technician: t('Technician') };
export const roleLabel = (me: Me) => ROLE[me.role] ?? (me.clientRole === 'owner' ? t('Account owner') : t('Collaborator'));

/**
 * The person signed in, at the bottom of the menu: one line (avatar, name, role) that opens a short menu upwards —
 * profile, appearance, sign out. Replaces the old card whose buttons wrapped and whose e-mail was cut.
 */
export function AccountMenu({ me, footer, help = [] }: { me: Me; footer?: ReactNode; help?: { label: string; url: string }[] }) {
  const view = useView();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); box.current?.querySelector<HTMLElement>('button')?.focus(); } };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const logout = useMutation({ mutationFn: () => post('/auth/logout'), onSettled: () => { queryClient.clear(); window.location.assign('/login'); } });
  // Same account on both sides: the session changes space and the app starts again from its home page.
  const switchSpace = useMutation({
    mutationFn: () => api('PUT', '/me/space', { space: isStaff(me) ? 'client' : 'staff' }),
    onSuccess: () => { queryClient.clear(); window.location.assign('/'); },
  });
  const sub = isStaff(me) ? roleLabel(me) : me.client?.name ?? roleLabel(me);
  const item = 'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-stone-700 transition-colors duration-150 hover:bg-stone-100 focus-visible:bg-stone-100 focus-visible:outline-none';
  return (
    <div ref={box} className="relative">
      {open && (
        <div id={id} role="menu" aria-label={t('Account')}
          className="absolute bottom-full left-0 z-50 mb-2 w-[17.5rem] max-w-[calc(100vw-1.5rem)] origin-bottom-left animate-[nv-pop_160ms_cubic-bezier(0.23,1,0.32,1)] rounded-xl bg-surface p-1.5 text-stone-900 shadow-pop ring-1 ring-stone-200 motion-reduce:animate-none">
          <div className="px-2.5 pb-2 pt-1.5">
            <div className="text-sm font-semibold leading-snug">{me.name}</div>
            <div className="break-all text-xs text-stone-500">{me.email}</div>
            <div className="mt-1 text-xs text-stone-500">{roleLabel(me)}{!isStaff(me) && me.client ? ` · ${me.client.name}` : ''}</div>
          </div>
          <div className="my-1 h-px bg-stone-100" />
          {me.spaces && (
            <button role="menuitem" className={item} disabled={switchSpace.isPending} onClick={() => switchSpace.mutate()}>
              <ArrowLeftRight aria-hidden className="h-4 w-4 text-stone-500" />
              {isStaff(me) ? t('Go to my customer area') : t('Go to the administration')}
            </button>
          )}
          <NavLink role="menuitem" to="/profile" className={item}><UserCog aria-hidden className="h-4 w-4 text-stone-500" />{t('My profile')}</NavLink>
          <NavLink role="menuitem" to="/profile/notifications" className={item}><Bell aria-hidden className="h-4 w-4 text-stone-500" />{t('Notifications')}</NavLink>
          <ModeChoice />
          <button role="menuitemcheckbox" aria-checked={view.mode === 'full'} className={item} onClick={() => view.setMode(view.mode === 'full' ? 'simple' : 'full')}>
            <SlidersHorizontal aria-hidden className="h-4 w-4 text-stone-500" />
            <span className="flex-1">{t('Full view')}<span className="block text-xs text-stone-500">{view.mode === 'full' ? t('Every page and advanced setting') : t('Simple view: advanced pages folded away')}</span></span>
            <span aria-hidden className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${view.mode === 'full' ? 'bg-brand-600' : 'bg-stone-300'}`}><span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-[left] ${view.mode === 'full' ? 'left-3.5' : 'left-0.5'}`} /></span>
          </button>
          {help.length > 0 && <div className="my-1 h-px bg-stone-100" />}
          {help.map((h) => <a key={h.url + h.label} role="menuitem" href={h.url} target="_blank" rel="noopener noreferrer" className={item}><LifeBuoy aria-hidden className="h-4 w-4 text-stone-500" />{h.label}</a>)}
          <div className="my-1 h-px bg-stone-100" />
          <button role="menuitem" className={`${item} text-red-700 hover:bg-red-50 focus-visible:bg-red-50`} disabled={logout.isPending} onClick={() => logout.mutate()}>
            <LogOut aria-hidden className="h-4 w-4" />{t('Sign out')}
          </button>
        </div>
      )}
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}
        className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 ${open ? 'bg-white/10' : 'hover:bg-white/8'}`}>
        <Avatar name={me.name} email={me.email} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold leading-tight">{me.name}</span>
          <span className="block truncate text-xs leading-tight text-shell-muted">{sub}</span>
        </span>
        <ChevronsUpDown aria-hidden className="h-4 w-4 shrink-0 text-shell-muted" />
        <span className="sr-only">{t('Account menu')}</span>
      </button>
      {footer}
    </div>
  );
}

const MODES: [Mode, string, LucideIcon][] = [['light', t('Light'), Sun], ['dark', t('Dark'), Moon], ['system', t('System'), Monitor]];
function ModeChoice() {
  const ap = useAppearance();
  const set = useSetAppearance();
  const mode = ap.data?.mode ?? storedMode();
  const id = useId();
  return (
    <div className="px-2.5 py-2">
      <div id={id} className="mb-1.5 text-xs text-stone-500">{t('Appearance')}</div>
      <div role="radiogroup" aria-labelledby={id} className="flex rounded-md bg-stone-100 p-0.5">
        {MODES.map(([m, label, Icon]) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => set.mutate({ mode: m })}
            className={`inline-flex flex-1 items-center justify-center gap-1 rounded-[7px] px-1.5 py-1 text-xs transition-[background-color,color,box-shadow] duration-150 ${mode === m ? 'bg-surface font-semibold text-stone-900 shadow-sm ring-1 ring-stone-200' : 'text-stone-600 hover:text-stone-900'}`}>
            <Icon aria-hidden className="h-3.5 w-3.5" />{label}
          </button>
        ))}
      </div>
    </div>
  );
}
