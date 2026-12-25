import { lazy, StrictMode, Suspense, useContext, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { BadgeCheck, Bot, HardDrive, KeyRound, Network, ExternalLink, Puzzle, Blocks, DatabaseBackup, Flag, Megaphone, Webhook, Globe, Layers, LayoutDashboard, LogOut, Mail, Menu, Monitor, Moon, Package, Palette, Sun, Scale, ScrollText, Search, Server, Settings, ShieldCheck, Sparkles, UserCog, Users, X } from 'lucide-react';
import { CommandPalette } from './components/CommandPalette';
import { Avatar } from './components/Avatar';
import { NotificationBell } from './components/Notifications';
import { AnnouncementBanner } from './components/Announcements';
import { TodoBanner } from './components/TodoBanner';
import '@fontsource/bai-jamjuree/600.css';
import '@fontsource-variable/gantari/wght.css';
import '@fontsource-variable/azeret-mono/wght.css';
import { MeCtx, hasFeature, isStaff, type Me } from './me';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router';
import { QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import './index.css';
import { ApiError, connectLive, disconnectLive, get, post, queryClient, setSessionExpired, useLiveInvalidation, useSessionExpired } from './api';
import { Loading, ToastProvider } from './components/ui';
import { LoginPage } from './pages/Login';
import { BrandLogo, useBranding } from './components/Brand';
import { bootTheme, storedMode, useAppearance, useSetAppearance, type Mode } from './theme';
import { ExtensionPage, ExtensionsProvider, NAV_ICONS, useExtensionNav, useExtensions } from './extensions';
import { t } from './i18n';
// Pages are loaded on demand: the login screen and the shell do not pay for every page's code.
const page = <K extends string>(load: () => Promise<Record<K, ComponentType<any>>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));
const DashboardPage = page(() => import('./pages/Dashboard'), 'DashboardPage');
const SitesPage = page(() => import('./pages/Sites'), 'SitesPage');
const SitePage = page(() => import('./pages/Sites'), 'SitePage');
const EnvironmentPage = page(() => import('./pages/Environment'), 'EnvironmentPage');
const ClientsPage = page(() => import('./pages/Clients'), 'ClientsPage');
const ClientPage = page(() => import('./pages/Clients'), 'ClientPage');
const CatalogPage = page(() => import('./pages/Catalog'), 'CatalogPage');
const AuditPage = page(() => import('./pages/Audit'), 'AuditPage');
const ProfilePage = page(() => import('./pages/Profile'), 'ProfilePage');
const ApiTokensPage = page(() => import('./pages/ApiTokens'), 'ApiTokensPage');
const AiAccessPage = page(() => import('./pages/AiAccess'), 'AiAccessPage');
const SecurityPage = page(() => import('./pages/Security'), 'SecurityPage');
const CompliancePage = page(() => import('./pages/Security'), 'CompliancePage');
const AbusePage = page(() => import('./pages/Security'), 'AbusePage');
const PublicAbusePage = page(() => import('./pages/Security'), 'PublicAbusePage');
const SetPasswordPage = page(() => import('./pages/SetPassword'), 'SetPasswordPage');
const SetupPage = page(() => import('./pages/Setup'), 'SetupPage');
const OAuthConsentPage = page(() => import('./pages/OAuthConsent'), 'OAuthConsentPage');
const PlansPage = page(() => import('./pages/Plans'), 'PlansPage');
const LicencePage = page(() => import('./pages/Licence'), 'LicencePage');
const ModulesPage = page(() => import('./pages/Modules'), 'ModulesPage');
const ServersPage = page(() => import('./pages/Servers'), 'ServersPage');
const DnsPage = page(() => import('./pages/Dns'), 'DnsPage');
const DnsZonePage = page(() => import('./pages/Dns'), 'DnsZonePage');
const MailDomainsPage = page(() => import('./pages/Mailboxes'), 'MailDomainsPage');
const MailDomainPage = page(() => import('./pages/Mailboxes'), 'MailDomainPage');
const WordPressFleetPage = page(() => import('./pages/WordPress'), 'WordPressFleetPage');
const ServerPage = page(() => import('./pages/Server'), 'ServerPage');
const LegacyServerRedirect = page(() => import('./pages/Server'), 'LegacyServerRedirect');
const AnnouncementsPage = page(() => import('./pages/Announcements'), 'AnnouncementsPage');
const WebhooksPage = page(() => import('./pages/Webhooks'), 'WebhooksPage');
const BackupsAdminPage = page(() => import('./pages/BackupsAdmin'), 'BackupsAdminPage');
const ThemesPage = page(() => import('./pages/Themes'), 'ThemesPage');
const SettingsPage = page(() => import('./pages/Settings'), 'SettingsPage');
const UpdatesPage = page(() => import('./pages/Updates'), 'UpdatesPage');
const UpdateDialog = page(() => import('./pages/Updates'), 'UpdateDialog');
const releaseName = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? `v${v}` : v);

/** Installed version at the top of the menu and, when a newer one exists, the button that opens the update dialog. */
function VersionLine({ version, behind, latest, canUpdate }: { version: string; behind: number; latest: string | null; canUpdate: boolean }) {
  const [open, setOpen] = useState(false);
  const info = useQuery({ queryKey: ['panel-update'], queryFn: () => get('/server/update'), enabled: open, retry: false });
  const tagged = /^\d+\.\d+\.\d+$/.test(version);
  return (
    <div className="mt-2 flex items-center gap-2">
      <NavLink to="/updates" className="rounded-sm font-mono text-[11.5px] text-shell-muted hover:text-shell-ink" title={t('Installed version')}>{releaseName(version)}</NavLink>
      {behind > 0 && canUpdate && (
        <button onClick={() => setOpen(true)} title={latest && tagged ? t('Update to {v}', { v: releaseName(latest) }) : t('{n} new change(s) available', { n: behind })}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm bg-brand-600 px-1.5 py-px text-[11px] font-semibold text-brand-ink transition-transform duration-150 ease-out-quick hover:bg-brand-hover active:scale-[.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500">
          <Sparkles aria-hidden className="h-3 w-3" />{t('Update')}
        </button>
      )}
      {behind > 0 && !canUpdate && <NavLink to="/updates" className="text-[11px] font-semibold text-brand-500">{t('Update available')}</NavLink>}
      {open && info.data && <Suspense fallback={null}><UpdateDialog action="update" d={info.data} onClose={() => setOpen(false)} /></Suspense>}
    </div>
  );
}


const ICON = 'h-4 w-4 shrink-0';
function Shell({ me, children }: { me: Me; children: ReactNode }) {
  const loc = useLocation();
  const brand = useBranding();
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  useLiveInvalidation();
  useEffect(() => { connectLive(); return () => disconnectLive(); }, []);
  const logout = useMutation({ mutationFn: () => post('/auth/logout'), onSettled: () => { queryClient.clear(); window.location.assign('/login'); } });
  const stopImp = useMutation({ mutationFn: () => post<{ redirect?: string }>('/auth/stop-impersonation'), onSuccess: (r) => { queryClient.clear(); window.location.href = r?.redirect ?? '/clients'; } });
  const modMenu = useQuery({ queryKey: ['modules-menu'], queryFn: () => get('/modules/menu'), enabled: isStaff(me), staleTime: 60_000 });
  const sec = useQuery({ queryKey: ['security'], queryFn: () => get('/security'), staleTime: 60_000 });
  const upd = useQuery<{ version: string; behind: number; latest: string | null }>({ queryKey: ['panel-update-badge'], queryFn: () => get('/server/update/badge'), enabled: isStaff(me), staleTime: 5 * 60_000 });
  const extMain = useExtensionNav('main');
  const extAdmin = useExtensionNav('admin');
  const lic = useExtensions().answer?.licence;
  const extLink = (n: { path: string; label: string; icon: string | null }) => { const I = (n.icon && NAV_ICONS[n.icon]) || Puzzle; return <NavLink key={n.path} to={n.path} className={link}><I className={ICON} />{n.label}</NavLink>; };
  const urgent = sec.data ? (sec.data.byPriority.P0 ?? 0) + (sec.data.byPriority.P1 ?? 0) : 0;
  const link = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 ${isActive ? 'bg-brand-600 font-semibold text-brand-ink' : 'text-shell-muted hover:bg-white/8 hover:text-shell-ink'}`;
  const links = [
    (isStaff(me) || me.clientRole === 'owner') && hasFeature(me, 'webhooks') && ['/integrations', t('Integrations'), Webhook],
    hasFeature(me, 'api_tokens') && ['/api-tokens', t('API tokens'), KeyRound],
    hasFeature(me, 'ai_agents') && ['/ai-access', t('AI agents (MCP)'), Bot],
  ].filter(Boolean) as [string, string, typeof Bot][];
  const sidebar = (
    <div className="flex h-full flex-col overflow-y-auto bg-shell px-3 py-4 text-shell-ink">
      <div className="mb-6 flex items-center gap-2.5 px-2">
        <div className="min-w-0 flex-1">
          <BrandLogo b={brand} onDark className="h-7" />
          <div className="mt-1.5 truncate text-xs text-shell-muted">{isStaff(me) ? 'Administration' : me.client?.name}</div>
          {isStaff(me) && upd.data && <VersionLine version={upd.data.version} behind={upd.data.behind} latest={upd.data.latest} canUpdate={me.role === 'superadmin'} />}
        </div>
        <div className="hidden lg:block"><NotificationBell /></div>
      </div>
      <button onClick={() => { setOpen(false); setPalette(true); }} className="mb-4 flex w-full items-center gap-2 rounded-lg bg-white/6 px-3 py-2 text-sm text-shell-muted ring-1 ring-shell-line transition-colors duration-150 hover:bg-white/10 hover:text-shell-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500">
        <Search className="h-4 w-4" /><span className="flex-1 text-left">{t('Search…')}</span><kbd className="rounded bg-white/10 px-1.5 text-[11px]">{isMac ? '⌘' : 'Ctrl'} K</kbd>
      </button>
      <nav className="space-y-0.5">
        <NavLink to="/" end className={link}><LayoutDashboard className={ICON} />{t('Dashboard')}</NavLink>
        <NavLink to="/sites" className={link}><Globe className={ICON} />Sites</NavLink>
        {(isStaff(me) || me.clientRole === 'owner') && hasFeature(me, 'wordpress') && <NavLink to="/wordpress" className={link}><Blocks className={ICON} />WordPress</NavLink>}
        {(isStaff(me) || me.clientRole === 'owner') && hasFeature(me, 'mailboxes') && <NavLink to="/mail" className={link}><Mail className={ICON} />Messagerie</NavLink>}
 {(isStaff(me) || me.clientRole === 'owner') && hasFeature(me, 'dns') && <NavLink to="/dns" className={link}><Network className={ICON} />DNS</NavLink>}
        <NavLink to="/security" className={link}><ShieldCheck className={ICON} /><span className="flex-1">{t('Security')}</span>{urgent > 0 && <span className="rounded-sm bg-red-100 px-1.5 text-[11px] font-semibold text-red-800">{urgent}</span>}</NavLink>
        {!isStaff(me) && me.clientRole === 'owner' && <NavLink to={`/clients/${me.clientId}`} className={link}><Users className={ICON} />{t('My team')}</NavLink>}
        {extMain.map(extLink)}
      </nav>
      {links.length > 0 && (
        <>
          <div className="mb-1 mt-6 px-3 text-[13px] font-semibold text-shell-muted">{t('API and integrations')}</div>
          <nav className="space-y-0.5">{links.map(([to, label, I]) => <NavLink key={to} to={to} className={link}><I className={ICON} />{label}</NavLink>)}</nav>
        </>
      )}
      {isStaff(me) && (
        <>
          <div className="mb-1 mt-6 px-3 text-[13px] font-semibold text-shell-muted">Administration</div>
          <nav className="space-y-0.5">
            <NavLink to="/servers" className={link}><HardDrive className={ICON} />{t('Servers')}</NavLink>
            <NavLink to="/backups" className={link}><DatabaseBackup className={ICON} />Sauvegardes</NavLink>
            <NavLink to="/announcements" className={link}><Megaphone className={ICON} />Annonces</NavLink>
            <NavLink to="/clients" className={link}><Users className={ICON} />{t('Customers')}</NavLink>
            <NavLink to="/plans" className={link}><Package className={ICON} />Forfaits</NavLink>
            <NavLink to="/catalog" className={link}><Layers className={ICON} />Catalogue</NavLink>
            {me.compliance && <NavLink to="/compliance" className={link}><Scale className={ICON} />{t('Compliance')}</NavLink>}
            {me.compliance && <NavLink to="/abuse" className={link}><Flag className={ICON} />Signalements</NavLink>}
            <NavLink to="/audit" className={link}><ScrollText className={ICON} />Journal d'audit</NavLink>
            <NavLink to="/updates" className={link}><Sparkles className={ICON} /><span className="flex-1">{t('Updates')}</span>{(upd.data?.behind ?? 0) > 0 && <span className="rounded-sm bg-brand-600 px-1.5 text-[11px] font-semibold text-brand-ink" title={t('{n} new change(s) available', { n: upd.data!.behind })}>{upd.data!.behind}</span>}</NavLink>
            <NavLink to="/modules" className={link}><Puzzle className={ICON} />Modules</NavLink>
            {me.role === 'superadmin' && <NavLink to="/themes" className={link}><Palette className={ICON} />{t('Themes')}</NavLink>}
            <NavLink to="/settings" className={link}><Settings className={ICON} />{t('Settings')}</NavLink>
            {extAdmin.map(extLink)}
            {lic && (lic.state !== 'none' || lic.module_present) && <NavLink to="/licence" className={link}><BadgeCheck className={ICON} />{t('Licence')}</NavLink>}
            {modMenu.data?.map((m: any) => <a key={m.id} href={m.url} target="_blank" rel="noreferrer" className={link({ isActive: false })}><ExternalLink className={ICON} />{m.label}</a>)}
          </nav>
        </>
      )}
      <div className="mt-auto rounded-lg bg-white/6 p-2.5 ring-1 ring-shell-line">
        <div className="flex items-center gap-2.5">
          <Avatar name={me.name} email={me.email} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{me.name}</div>
            <div className="truncate text-xs text-shell-muted">{me.email}</div>
          </div>
        </div>
        <div className="mt-2 flex gap-1">
          <NavLink to="/profile" className="flex flex-1 items-center justify-center gap-1.5 rounded-md py-1 text-xs text-shell-muted hover:bg-white/10 hover:text-shell-ink"><UserCog className="h-3.5 w-3.5" />Mon profil</NavLink>
          <button className="flex flex-1 items-center justify-center gap-1.5 rounded-md py-1 text-xs text-shell-muted hover:bg-white/10 hover:text-shell-ink" onClick={() => logout.mutate()}><LogOut className="h-3.5 w-3.5" />{t('Sign out')}</button>
          <ModeButton />
        </div>
      </div>
    </div>
  );
  return (
    <div className="min-h-screen lg:flex">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 lg:block">{sidebar}</aside>
      <header className="sticky top-0 z-30 flex items-center justify-between bg-shell px-4 py-2.5 text-shell-ink lg:hidden">
        <BrandLogo b={brand} onDark className="h-6" />
        <div className="flex items-center gap-1">
          <button className="rounded-md p-1.5 hover:bg-white/10" aria-label={t('Search')} onClick={() => setPalette(true)}><Search className="h-5 w-5" /></button>
          <NotificationBell tone="light" />
          <button className="rounded-md p-1.5 hover:bg-white/10" aria-label={t('Open the menu')} onClick={() => setOpen(true)}><Menu className="h-5 w-5" /></button>
        </div>
      </header>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden" onClick={() => setOpen(false)}>
          <div className="absolute inset-0 bg-scrim" />
          <div className="absolute inset-y-0 left-0 w-72 max-w-[85vw] shadow-pop" onClick={(e) => e.stopPropagation()}>
            <button className="absolute right-3 top-4 z-10 rounded-md p-1 text-shell-muted hover:bg-white/10" aria-label={t('Close the menu')} onClick={() => setOpen(false)}><X className="h-5 w-5" /></button>
            {sidebar}
          </div>
        </div>
      )}
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
      <main className="min-w-0 flex-1">
        <AnnouncementBanner />
        <TodoBanner />
        {lic?.message && ['grace', 'restricted', 'invalid'].includes(lic.state) && (
          <div role="status" className={`px-4 py-2 text-sm lg:px-8 ${lic.state === 'grace' ? 'bg-amber-100 text-amber-900' : 'bg-red-100 text-red-900'}`}>{lic.message} <a className="underline" href="/licence">{t('View the licence')}</a></div>
        )}
        {me.impersonatorId && (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-900 lg:px-8">
            <span>{t('You are acting as')}{' '}<b>{me.name}</b> ({me.client?.name}). Toutes vos actions sont journalisées.</span>
            <button className="btn-ghost" onClick={() => stopImp.mutate()}>{t('Back to my account')}</button>
          </div>
        )}
        <div className="mx-auto max-w-6xl px-4 py-6 lg:px-8 lg:py-8"><Suspense fallback={<Loading />}>{me.require2fa ? <ProfilePage forced /> : children}</Suspense></div>
      </main>
    </div>
  );
}

const MODES: { m: Mode; label: string; Icon: typeof Sun }[] = [{ m: 'light', label: 'clair', Icon: Sun }, { m: 'dark', label: 'sombre', Icon: Moon }, { m: 'system', label: t('the system one'), Icon: Monitor }];
/** Light, dark, system, in turn. The full choice (and the themes) is in the profile page. */
function ModeButton() {
  const ap = useAppearance();
  const set = useSetAppearance();
  const mode = ap.data?.mode ?? storedMode();
  const i = MODES.findIndex((x) => x.m === mode);
  const { Icon, label } = MODES[i < 0 ? 0 : i];
  const next = MODES[(i + 1) % MODES.length];
  return (
    <button className="grid w-8 shrink-0 place-items-center rounded-md py-1 text-shell-muted hover:bg-white/10 hover:text-shell-ink" title={t('{label} mode. Switch to {label2} mode', { label, label2: next.label })} aria-label={t('{label} mode. Switch to {label2} mode', { label, label2: next.label })} onClick={() => set.mutate({ mode: next.m })}>
      <Icon className="h-3.5 w-3.5" />
    </button>
  );
}

function StaffOnly({ children }: { children: ReactNode }) {
  const me = useContext(MeCtx)!;
  if (!isStaff(me)) return <div className="card p-8 text-center text-sm text-stone-600">Cette page est réservée à l'équipe d'hébergement.</div>;
  return <>{children}</>;
}

function App() {
  // Signed out: nothing to refresh when the tab comes back (a refetch would also blank the sign-in form).
  const meQ = useQuery<Me>({ queryKey: ['me'], queryFn: () => get('/me'), retry: false, refetchOnWindowFocus: (q) => q.state.data !== undefined });
  useAppearance();
  // A new panel whose owner has not signed in yet: the first-run assistant takes the place of the sign-in page.
  const setupQ = useQuery<{ pending: boolean }>({ queryKey: ['first-setup'], queryFn: () => get('/auth/setup'), enabled: !meQ.data && !!meQ.errorUpdatedAt, retry: false, staleTime: Infinity, refetchOnWindowFocus: false });
  // Signing in or out changes whose theme applies.
  useEffect(() => { queryClient.invalidateQueries({ queryKey: ['appearance'] }); }, [meQ.data?.id]);
  const expired = useSessionExpired();
  // Spinner on the very first load only: a later check of a signed-out session must not unmount the sign-in form.
  if (meQ.isLoading && !meQ.errorUpdatedAt) return <Loading />;
  const unauth = meQ.error instanceof ApiError && meQ.error.status === 401;
  if (!meQ.data && setupQ.isLoading && !setupQ.errorUpdatedAt) return <Loading />;
  // The session ended while a page was open (expiry, revocation): keep that page, with what was typed in it, and sign in over it.
  const relogin = !!meQ.data && (unauth || expired);
  const signedInAgain = (user?: { id: number }) => {
    if (user && meQ.data && user.id !== meQ.data.id) { queryClient.clear(); window.location.assign('/'); return; } // someone else: start afresh
    setSessionExpired(false);
    queryClient.invalidateQueries();
  };
  return (
    <Routes>
      <Route path="/login" element={meQ.data ? <Navigate to="/" /> : setupQ.data?.pending ? <Navigate to="/setup" /> : <LoginPage />} />
      <Route path="/setup" element={<Suspense fallback={null}><SetupPage me={meQ.data} /></Suspense>} />
      <Route path="/signaler" element={<Suspense fallback={null}><PublicAbusePage /></Suspense>} />
      <Route path="/set-password" element={<Suspense fallback={null}><SetPasswordPage /></Suspense>} />
      {/* An AI assistant connecting through OAuth: sign in first if needed, then the consent screen. */}
      <Route path="/oauth/authorize" element={meQ.data ? <Suspense fallback={<Loading />}><OAuthConsentPage /></Suspense> : <LoginPage />} />
      <Route path="*" element={!meQ.data ? <Navigate to="/login" /> : (
        <MeCtx.Provider value={meQ.data}>
          {relogin && <LoginPage onSignedIn={signedInAgain} knownEmail={meQ.data.email} />}
          {/* While signing in again the page stays mounted (nothing typed is lost) but is out of reach: no focus, no clicks. */}
          <div inert={relogin} className="contents">
          <ExtensionsProvider>
          <Shell me={meQ.data}>
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/sites" element={<SitesPage />} />
              <Route path="/sites/:id" element={<SitePage />} />
              <Route path="/environments/:id/*" element={<EnvironmentPage />} />
              <Route path="/clients" element={<StaffOnly><ClientsPage /></StaffOnly>} />
              <Route path="/clients/:id" element={<ClientPage />} />
              <Route path="/catalog" element={<StaffOnly><CatalogPage /></StaffOnly>} />
              <Route path="/plans" element={<StaffOnly><PlansPage /></StaffOnly>} />
              <Route path="/server" element={<StaffOnly><LegacyServerRedirect /></StaffOnly>} />
              <Route path="/integrations" element={<WebhooksPage />} />
              <Route path="/backups/:tab?" element={<StaffOnly><BackupsAdminPage /></StaffOnly>} />
              <Route path="/announcements" element={<StaffOnly><AnnouncementsPage /></StaffOnly>} />
              <Route path="/audit" element={<StaffOnly><AuditPage /></StaffOnly>} />
              <Route path="/profile/:tab?" element={<ProfilePage />} />
              <Route path="/api-tokens" element={<ApiTokensPage />} />
              <Route path="/ai-access" element={<AiAccessPage />} />
              <Route path="/licence" element={<StaffOnly><LicencePage /></StaffOnly>} />
              <Route path="/servers" element={<StaffOnly><ServersPage /></StaffOnly>} />
              <Route path="/servers/:id" element={<StaffOnly><ServerPage /></StaffOnly>} />
              <Route path="/dns" element={<DnsPage />} />
              <Route path="/dns/:id" element={<DnsZonePage />} />
              <Route path="/modules" element={<StaffOnly><ModulesPage /></StaffOnly>} />
              <Route path="/updates" element={<StaffOnly><UpdatesPage /></StaffOnly>} />
              <Route path="/themes" element={<StaffOnly><ThemesPage /></StaffOnly>} />
              <Route path="/settings/:section?" element={<StaffOnly><SettingsPage /></StaffOnly>} />
              <Route path="/security" element={<SecurityPage />} />
              <Route path="/mail" element={<MailDomainsPage />} />
              <Route path="/wordpress" element={<WordPressFleetPage />} />
              <Route path="/mail/:id" element={<MailDomainPage />} />
              <Route path="/compliance" element={<StaffOnly><CompliancePage /></StaffOnly>} />
              <Route path="/abuse" element={<StaffOnly><AbusePage /></StaffOnly>} />
              <Route path="*" element={<ExtensionPage fallback={<div className="card p-8 text-center text-sm text-stone-600">Page introuvable. <a className="text-brand-700 underline" href="/">{t('Back to the dashboard')}</a></div>} />} />
            </Routes>
          </Shell>
          </ExtensionsProvider>
          </div>
        </MeCtx.Provider>
      )} />
    </Routes>
  );
}

bootTheme();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter><App /></BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
