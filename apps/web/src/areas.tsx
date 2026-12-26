/**
 * Areas of the panel: a server, the environment of a site, the security, the settings. An area has more pages than a
 * row of tabs can hold, so its own menu takes the place of the main one while you are in it, with the way back on top
 * (one subject per page, never several on the same one). An area is found from the address alone: its pages know
 * nothing about it, and the quick search (Ctrl+K) offers the same pages.
 *
 * Which pattern to use: up to four or five pages of one subject, <SectionTabs>; more, or subjects of different kinds,
 * an area here.
 */
import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router';
import {
  Activity, AppWindow, BadgeCheck, Ban, BellRing, Blocks, Bug, Clock, Cog, Construction, Container, CopyMinus, Cpu, Database, DatabaseBackup, FileLock2, Files, Flag, FolderInput, FolderOpen, Gauge,
  Globe, Hammer, HardDrive, KeyRound, LayoutGrid, Link2, ListChecks, Mail, Palette, Puzzle, Rocket, Route, Scale, ScanSearch, ShieldCheck, ShoppingBag, SlidersHorizontal,
  Sparkles, SquareTerminal, Stamp, TextSearch, Wrench,
} from 'lucide-react';
import { get } from './api';
import { hasFeature, isStaff, type Me } from './me';
import { t } from './i18n';
import { NAV_ICONS, type ExtensionNav } from './extensions';
import type { NavItem } from './components/Navigation';

export interface AreaGroup { label: string | null; items: NavItem[] }
export interface Area {
  id: 'server' | 'environment' | 'security' | 'settings';
  /** What you are in: the server's name, the environment's, or the area itself. */
  title: string;
  /** One level up, shown on top of the menu. */
  back: { to: string; label: string };
  groups: AreaGroup[];
}

/** Keeps the entries that apply, and drops the groups left empty. */
const groups = (...l: [string | null, (NavItem | false | null | undefined)[]][]): AreaGroup[] =>
  l.map(([label, items]) => ({ label, items: items.filter((i): i is NavItem => !!i) })).filter((g) => g.items.length > 0);

// ---------------------------------------------------------------------------------------------------- security
export function securityArea(me: Me, urgent = 0): Area {
  return {
    id: 'security', title: t('Security'), back: { to: '/', label: t('Main menu') },
    groups: groups(
      [null, [
        { to: '/security', end: true, label: t('Alerts'), icon: Bug, badge: urgent, badgeTone: 'alert', badgeTitle: t('{n} urgent alert(s)', { n: urgent }), keywords: 'security flaws vulnerabilities malware failles' },
        { to: '/security/advisor', label: t('Security advisor'), icon: ListChecks, keywords: 'score checks recommendations' },
      ]],
      [t('Protection of the sites'), [
        { to: '/security/antivirus', label: t('Antivirus'), icon: ScanSearch, keywords: 'clamav scan malware schedule' },
        { to: '/security/sensitive-files', label: t('Sensitive files'), icon: FileLock2, keywords: '.env .git htaccess 403' },
      ]],
      [t('Network and access'), [
        { to: '/security/blocked', label: t('Blocked addresses'), icon: Ban, keywords: 'ip ban crowdsec intrusion fail2ban' },
        { to: '/security/ssh', label: t('SSH access'), icon: SquareTerminal, keywords: 'login attempts archives' },
        { to: '/security/egress', label: t('Outgoing requests'), icon: Route, keywords: 'webhook private network ssrf' },
      ]],
      [t('Compliance'), [
        me.compliance && { to: '/compliance', label: t('Legal checks'), icon: Scale, keywords: 'compliance gdpr law' },
        me.compliance && { to: '/abuse', label: t('Abuse reports'), icon: Flag, keywords: 'illegal content report' },
      ]],
    ),
  };
}

// ---------------------------------------------------------------------------------------------------- settings
export interface SettingsInputs { simple?: boolean; updatesBehind?: number; licenceShown?: boolean; brandShown?: boolean; extAdmin?: ExtensionNav[] }
export function settingsArea(me: Me, { simple = false, updatesBehind = 0, licenceShown = false, brandShown = false, extAdmin = [] }: SettingsInputs = {}): Area {
  const owner = me.role === 'superadmin';
  return {
    id: 'settings', title: t('Settings'), back: { to: '/', label: t('Main menu') },
    groups: groups(
      [t('Platform'), [
        { to: '/settings/sites', label: t('Sites'), icon: Globe, keywords: 'preview domain defaults' },
        { to: '/settings/email', label: t('E-mail sending'), icon: Mail, keywords: 'smtp relay mail' },
        { to: '/settings/address', label: t('Address of the panel'), icon: AppWindow, keywords: 'domain url https dns' },
        owner && { to: '/settings/applications', label: t('Applications offered'), icon: ShoppingBag, keywords: 'catalogue licence resale n8n hidden' },
        owner && { to: '/settings/compliance', label: t('Compliance'), icon: Scale, keywords: 'legal reports abuse' },
      ]],
      [t('Appearance'), [
        brandShown && { to: '/settings/brand', label: t('Brand'), icon: Stamp, keywords: 'logo colour white label' },
        owner && { to: '/themes', label: t('Themes'), icon: Palette, keywords: 'colours dark' },
        owner && { to: '/settings/links', label: t('Links and buttons'), icon: Link2, keywords: 'help buttons shortcuts' },
      ]],
      [t('Panel'), [
        { to: '/updates', label: t('Updates'), icon: Sparkles, badge: updatesBehind, badgeTone: 'accent', badgeTitle: t('{n} new change(s) available', { n: updatesBehind }), keywords: 'version release rollback' },
        !simple && { to: '/modules', label: t('Modules'), icon: Puzzle, keywords: 'extensions' },
        licenceShown && { to: '/licence', label: t('Licence'), icon: BadgeCheck },
        ...extAdmin.map((n): NavItem => ({ to: n.path, label: n.label, icon: (n.icon && NAV_ICONS[n.icon]) || Puzzle })),
      ]],
    ),
  };
}

// ---------------------------------------------------------------------------------------------------- one server
export function serverArea(me: Me, s: any): Area {
  const base = `/servers/${s.id}`;
  const reachable = s.is_local || s.agent_ok;
  return {
    id: 'server', title: s.name, back: { to: '/servers', label: t('Servers') },
    groups: groups(
      [null, [
        { to: base, end: true, label: t('Overview'), icon: LayoutGrid, keywords: 'machine memory disk system' },
        s.is_local && { to: `${base}/health`, label: t('Health and history'), icon: Gauge, keywords: 'cpu memory disk alerts metrics thresholds' },
      ]],
      [t('Protection'), [
        reachable && { to: `${base}/firewall`, label: t('Firewall'), icon: ShieldCheck, keywords: 'ports nftables' },
        reachable && { to: `${base}/security-tools`, label: t('Security tools'), icon: Wrench, keywords: 'clamav crowdsec fail2ban install' },
      ]],
      [t('Configuration'), [
        reachable && { to: `${base}/capacity`, label: t('Capacity'), icon: Gauge, keywords: 'limits connections visitors proxy database memory upload performance' },
        reachable && { to: `${base}/upkeep`, label: t('Builds and disk'), icon: Container, keywords: 'docker cleanup volumes cache' },
        s.is_local && { to: `${base}/resources`, label: t('Background work'), icon: Cpu, keywords: 'resources queue limits frequency' },
        s.is_local && { to: `${base}/database-managers`, label: t('Database tools'), icon: Database, keywords: 'adminer phpmyadmin' },
        { to: `${base}/email`, label: t('E-mail sending'), icon: Mail, keywords: 'smtp relay' },
      ]],
      [t('Diagnosis'), [
        reachable && { to: `${base}/services`, label: t('System services'), icon: Cog, keywords: 'systemd restart check validation' },
        s.is_local && { to: `${base}/tasks`, label: t('Automatic tasks'), icon: Clock, keywords: 'jobs scheduler' },
        me.role === 'superadmin' && reachable && { to: `${base}/terminal`, label: t('Root terminal'), icon: SquareTerminal, keywords: 'shell ssh' },
      ]],
    ),
  };
}

// ---------------------------------------------------------------------------------------------------- one environment
/** Pages of an environment that the person may open (rights on the site, plan, simple view). */
export function environmentArea(me: Me, e: any, simple = false): Area {
  const base = `/environments/${e.id}`;
  const can = (perm: string) => !e.can || e.can.includes(perm);
  const own = ['image', 'inline'].includes(e.build_mode);
  return {
    id: 'environment', title: `${e.site_name} · ${e.name}`, back: { to: `/sites/${e.site_id}`, label: e.site_name },
    groups: groups(
      [null, [
        { to: base, end: true, label: t('Overview'), icon: LayoutGrid, keywords: 'home summary cpu memory' },
        { to: `${base}/deployments`, label: t('Deploys'), icon: Rocket, keywords: 'deploy history rollback' },
        { to: `${base}/services`, label: t('Services'), icon: HardDrive, keywords: 'database cache redis' },
        e.wordpress && hasFeature(me, 'wordpress') && { to: `${base}/wordpress`, label: 'WordPress', icon: Blocks, keywords: 'plugins themes wp-config' },
      ]],
      [t('Web address'), [
        { to: `${base}/domains`, label: t('Domains'), icon: Globe, keywords: 'dns ssl certificate cloudflare https' },
        { to: `${base}/web-rules`, label: t('Redirects and access'), icon: Route, keywords: 'https hsts www waf password ip' },
        { to: `${base}/maintenance`, label: t('Maintenance page'), icon: Construction, keywords: 'maintenance offline' },
      ]],
      [t('Configuration'), [
        { to: `${base}/settings`, label: t('Runtime'), icon: SlidersHorizontal, keywords: 'configuration php version limits' },
        (own || e.mode === 'git' || e.runtime_pack !== 'wordpress') && { to: `${base}/build`, label: t('Build and deploy'), icon: Hammer, keywords: 'dockerfile image webhook git commands migration' },
        can('settings') && !simple && { to: `${base}/variables`, label: t('Variables and sleep'), icon: KeyRound, keywords: 'env secrets' },
        hasFeature(me, 'cron') && !simple && { to: `${base}/cron`, label: t('Scheduled tasks'), icon: Clock, keywords: 'cron jobs' },
        hasFeature(me, 'site_mail') && { to: `${base}/mail`, label: t('E-mails'), icon: Mail, keywords: 'smtp spf dkim' },
      ]],
      [t('Files and data'), [
        can('files') && { to: `${base}/files`, label: t('File manager'), icon: FolderOpen, keywords: 'upload editor' },
        e.database && { to: `${base}/database`, label: t('Database'), icon: Database, keywords: 'sql export import adminer phpmyadmin password' },
        can('files') && !simple && { to: `${base}/access`, label: t('SFTP / SSH accounts'), icon: Files, keywords: 'sftp ssh keys connection' },
        can('files') && can('ssh') && hasFeature(me, 'ssh') && !simple && { to: `${base}/terminal`, label: 'Terminal', icon: SquareTerminal, keywords: 'shell' },
        canImport(e) && { to: `${base}/import`, label: t('Import a site'), icon: FolderInput, keywords: 'migrate archive' },
        can('backups.read') && { to: `${base}/backups`, label: t('Backups'), icon: DatabaseBackup, keywords: 'restore snapshot' },
      ]],
      [t('Follow-up'), [
        { to: `${base}/monitoring`, label: t('Availability and alerts'), icon: BellRing, keywords: 'uptime notifications slack' },
        { to: `${base}/journal`, label: t('Site logs'), icon: TextSearch, keywords: 'logs errors access' },
        { to: `${base}/activity`, label: t('Panel activity'), icon: Activity, keywords: 'who did what audit' },
      ]],
      [t('Security'), [
        { to: `${base}/security`, label: t('Alerts and quarantine'), icon: Bug, keywords: 'scan malware flaws' },
        { to: `${base}/protection`, label: t('Protection'), icon: ShieldCheck, keywords: 'antivirus schedule sensitive files' },
      ]],
      [t('Environment'), [
        can('settings') && { to: `${base}/manage`, label: canDeleteEnv(me) ? t('Copy and delete') : t('Copy'), icon: CopyMinus, keywords: 'sync staging production remove' },
      ]],
    ),
  };
}
export const canImport = (e: any) => (!e.can || (e.can.includes('files') && e.can.includes('database'))) && ['php', 'static'].includes(e.runtime_pack);
export const canDeleteEnv = (me: Me) => isStaff(me) || me.clientRole === 'owner';

// ---------------------------------------------------------------------------------------------------- the current one
const owns = (area: Area, path: string) => area.groups.some((g) => g.items.some((i) => path === i.to || path.startsWith(`${i.to}/`)));

/** Area of the current address, or null (the main menu then shows). Names come from the pages' own cached queries. */
export function useArea(me: Me, inputs: SettingsInputs & { urgent?: number }): { area: Area | null; loading: boolean } {
  const { pathname } = useLocation();
  const staff = isStaff(me);
  const envId = Number(/^\/environments\/(\d+)/.exec(pathname)?.[1] ?? 0);
  const serverId = staff ? /^\/servers\/(\d+)/.exec(pathname)?.[1] ?? '' : '';
  const env = useQuery<any>({ queryKey: ['env', envId, 'detail'], queryFn: () => get(`/environments/${envId}`), enabled: envId > 0 });
  const server = useQuery<any>({ queryKey: ['servers', serverId], queryFn: () => get(`/servers/${serverId}`), enabled: !!serverId });
  if (envId) return { area: env.data ? environmentArea(me, env.data, inputs.simple) : null, loading: env.isLoading };
  if (serverId) return { area: server.data ? serverArea(me, server.data.server) : null, loading: server.isLoading };
  if (!staff) return { area: null, loading: false };
  for (const area of [securityArea(me, inputs.urgent), settingsArea(me, inputs)]) if (owns(area, pathname)) return { area, loading: false };
  return { area: null, loading: false };
}
