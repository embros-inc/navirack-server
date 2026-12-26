import { lazy, StrictMode, Suspense, useContext, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Loader2, Menu, Search, Sparkles, X } from 'lucide-react';
import { CommandPalette } from './components/CommandPalette';
import { NotificationBell } from './components/Notifications';
import { AnnouncementBanner } from './components/Announcements';
import { AccountMenu, AreaNav, AreaNavLoading, buildNav, SideNav } from './components/Navigation';
import { ActivityIndicator, releaseName, Topbar, TopbarProvider, useActivity } from './components/Topbar';
import { TodoBanner } from './components/TodoBanner';
import { FreshPanel } from './fresh';
import { keepRead } from './panel-run';
import '@fontsource/bai-jamjuree/600.css';
import '@fontsource-variable/gantari/wght.css';
import '@fontsource-variable/azeret-mono/wght.css';
import { MeCtx, isStaff, type Me } from './me';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router';
import { QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import './index.css';
import { ApiError, api, connectLive, disconnectLive, get, post, queryClient, setSessionExpired, useLiveInvalidation, useSessionExpired } from './api';
import { Loading, ToastProvider } from './components/ui';
import { LoginPage } from './pages/Login';
import { BrandLogo, useBranding } from './components/Brand';
import { bootTheme, useAppearance } from './theme';
import { useArea, settingsArea } from './areas';
import { ExtensionPage, ExtensionsProvider, useExtensionNav, useExtensions, useHasSlot } from './extensions';
import { t } from './i18n';
import { usePanelLinks, ViewCtx, type UiMode } from './view';
import { PanelStatusBanner } from './components/PanelStatusBanner';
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
const AiApprovalPage = page(() => import('./pages/AiApproval'), 'AiApprovalPage');
const AiActivityPage = page(() => import('./pages/AiActivity'), 'AiActivityPage');
const PlansPage = page(() => import('./pages/Plans'), 'PlansPage');
const TeamPage = page(() => import('./pages/Team'), 'TeamPage');
const LicencePage = page(() => import('./pages/Licence'), 'LicencePage');
const ModulesPage = page(() => import('./pages/Modules'), 'ModulesPage');
const ServicesPage = page(() => import('./pages/Services'), 'ServicesPage');
const ServicePage = page(() => import('./pages/Services'), 'ServicePage');
const ServersPage = page(() => import('./pages/Servers'), 'ServersPage');
const SoftwarePage = page(() => import('./pages/Software'), 'SoftwarePage');
const DnsPage = page(() => import('./pages/Dns'), 'DnsPage');
const DnsZonePage = page(() => import('./pages/Dns'), 'DnsZonePage');
const MailDomainsPage = page(() => import('./pages/Mailboxes'), 'MailDomainsPage');
const MailMigrationsPage = page(() => import('./pages/MailMigration'), 'MailMigrationsPage');
const MailMigrationPage = page(() => import('./pages/MailMigration'), 'MailMigrationPage');
const MailBackupsPage = page(() => import('./pages/MailBackups'), 'MailBackupsPage');
const MailArchivePage = page(() => import('./pages/MailBackups'), 'MailArchivePage');
const MailBackupSettingsPage = page(() => import('./pages/MailBackups'), 'MailBackupSettingsPage');
const MailDomainPage = page(() => import('./pages/Mailboxes'), 'MailDomainPage');
const WordPressFleetPage = page(() => import('./pages/WordPress'), 'WordPressFleetPage');
const ServerPage = page(() => import('./pages/Server'), 'ServerPage');
const LegacyServerRedirect = page(() => import('./pages/Server'), 'LegacyServerRedirect');
const AnnouncementsPage = page(() => import('./pages/Announcements'), 'AnnouncementsPage');
const IntegrationsPage = page(() => import('./pages/Integrations'), 'IntegrationsPage');
const BackupsAdminPage = page(() => import('./pages/BackupsAdmin'), 'BackupsAdminPage');
const ThemesPage = page(() => import('./pages/Themes'), 'ThemesPage');
const SettingsPage = page(() => import('./pages/Settings'), 'SettingsPage');
const UpdatesPage = page(() => import('./pages/Updates'), 'UpdatesPage');
const UpdateDialog = page(() => import('./pages/Updates'), 'UpdateDialog');

/**
 * Installed version at the top of the menu and, when a newer one exists, the button that opens the update dialog.
 * While an update runs, whoever started it, the button opens its follow-up instead: nothing to start again.
 */
function VersionLine({ version, behind, latest, canUpdate }: { version: string; behind: number; latest: string | null; canUpdate: boolean }) {
  const [open, setOpen] = useState(false);
  const info = useQuery({ queryKey: ['panel-update'], queryFn: () => get('/server/update'), enabled: open, retry: false });
  const run = useActivity().data?.active.find((i) => i.type === 'panel' && (i.kind === 'update' || i.kind === 'rollback'));
  const running = run?.target ?? null;
  // The panel stops answering when it restarts, and its new version no longer has these files: the follow-up and what
  // it shows are read before, so that it can be opened at any moment.
  useEffect(() => {
    if (!running) return;
    void import('./pages/Updates').catch(() => undefined);
    void queryClient.prefetchQuery({ queryKey: ['panel-update'], queryFn: () => get('/server/update') });
    const stop = keepRead(running);
    return () => { stop(); queryClient.invalidateQueries({ queryKey: ['panel-update'] }); queryClient.invalidateQueries({ queryKey: ['panel-update-badge'] }); };
  }, [running]);
  const tagged = /^\d+\.\d+\.\d+$/.test(version);
  return (
    <div className="mt-2 flex items-center gap-2">
      <NavLink to="/updates" className="rounded-sm font-mono text-[11.5px] text-shell-muted hover:text-shell-ink" title={t('Installed version')}>{releaseName(version)}</NavLink>
      {run && (
        <button onClick={() => setOpen(true)} title={t('Follow the progress')}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm bg-white/10 px-1.5 py-px text-[11px] font-semibold text-shell-ink ring-1 ring-shell-line transition-colors duration-150 hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500">
          <Loader2 aria-hidden className="h-3 w-3 animate-spin motion-reduce:animate-none" />{run.kind === 'rollback' ? t('Rollback in progress') : t('Update in progress')}
        </button>
      )}
      {!run && behind > 0 && canUpdate && (
        <button onClick={() => setOpen(true)} title={latest && tagged ? t('Update to {v}', { v: releaseName(latest) }) : t('{n} new change(s) available', { n: behind })}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm bg-brand-600 px-1.5 py-px text-[11px] font-semibold text-brand-ink transition-transform duration-150 ease-out-quick hover:bg-brand-hover active:scale-[.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500">
          <Sparkles aria-hidden className="h-3 w-3" />{t('Update')}
        </button>
      )}
      {!run && behind > 0 && !canUpdate && <NavLink to="/updates" className="text-[11px] font-semibold text-brand-500">{t('Update available')}</NavLink>}
      {open && <Suspense fallback={null}><UpdateDialog action={run?.kind === 'rollback' ? 'rollback' : 'update'} d={info.data} running={running} onClose={() => setOpen(false)} /></Suspense>}
    </div>
  );
}


function Shell({ me, children, setSlot }: { me: Me; children: ReactNode; setSlot: (el: HTMLElement | null) => void }) {
  const loc = useLocation();
  const brand = useBranding();
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  // Simple or full view: a local choice wins at once; it is saved for the person, except in a support session.
  const [modeOverride, setModeOverride] = useState<UiMode | null>(null);
  const mode: UiMode = modeOverride ?? me.uiMode ?? (isStaff(me) ? 'full' : 'simple');
  const setMode = (m: UiMode) => {
    setModeOverride(m);
    if (!me.impersonatorId) api('PUT', '/me/preferences', { ui_mode: m }).then(() => queryClient.invalidateQueries({ queryKey: ['me'] })).catch(() => {});
  };
  const links = usePanelLinks();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  useLiveInvalidation();
  useEffect(() => { connectLive(); return () => disconnectLive(); }, []);
  const stopImp = useMutation({ mutationFn: () => post<{ redirect?: string }>('/auth/stop-impersonation'), onSuccess: (r) => { queryClient.clear(); window.location.href = r?.redirect ?? '/clients'; } });
  const modMenu = useQuery({ queryKey: ['modules-menu'], queryFn: () => get('/modules/menu'), enabled: isStaff(me), staleTime: 60_000 });
  const sec = useQuery({ queryKey: ['security', 'summary'], queryFn: () => get('/security/summary'), staleTime: 60_000 });
  const upd = useQuery<{ version: string; behind: number; latest: string | null }>({ queryKey: ['panel-update-badge'], queryFn: () => get('/server/update/badge'), enabled: isStaff(me), staleTime: 5 * 60_000 });
  const extMain = useExtensionNav('main');
  const extAdmin = useExtensionNav('admin');
  const brandShown = useHasSlot('settings.brand');
  const lic = useExtensions().answer?.licence;
  const urgent = sec.data ? (sec.data.byPriority.P0 ?? 0) + (sec.data.byPriority.P1 ?? 0) : 0;
  const groups = buildNav({
    me, urgent, updatesBehind: upd.data?.behind ?? 0, extMain, moduleLinks: modMenu.data ?? [],
    simple: mode === 'simple', shortcuts: (links.data?.buttons ?? []).filter((b) => b.place === 'menu'),
  });
  const settingsInputs = {
    simple: mode === 'simple', updatesBehind: upd.data?.behind ?? 0, extAdmin, brandShown,
    licenceShown: !!lic && (lic.state !== 'none' || !!lic.module_present),
  };
  const { area, loading: areaLoading } = useArea(me, { ...settingsInputs, urgent });
  const sidebar = (
    <div className="flex h-full flex-col bg-shell text-shell-ink">
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3 pt-4 [scrollbar-width:thin]">
        <div className="mb-5 px-2">
          <BrandLogo b={brand} onDark className="h-7" />
          <div className="mt-1.5 truncate text-xs text-shell-muted">{isStaff(me) ? t('Administration') : me.client?.name}</div>
          {isStaff(me) && upd.data && <VersionLine version={upd.data.version} behind={upd.data.behind} latest={upd.data.latest} canUpdate={me.role === 'superadmin'} />}
        </div>
        <button onClick={() => { setOpen(false); setPalette(true); }} className="mb-4 flex w-full items-center gap-2 rounded-lg bg-white/6 px-3 py-2 text-sm text-shell-muted ring-1 ring-shell-line transition-colors duration-150 hover:bg-white/10 hover:text-shell-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500">
          <Search className="h-4 w-4" /><span className="flex-1 text-left">{t('Search…')}</span><kbd className="rounded bg-white/10 px-1.5 text-[11px]">{isMac ? '⌘' : 'Ctrl'} K</kbd>
        </button>
        {area ? <AreaNav area={area} /> : areaLoading ? <AreaNavLoading /> : <SideNav groups={groups} />}
      </div>
      <div className="border-t border-shell-line px-3 py-2.5"><AccountMenu me={me} help={links.data?.help ?? []} /></div>
    </div>
  );
  return (
    <ViewCtx.Provider value={{ mode, setMode }}>
    <div className="min-h-screen lg:flex">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 lg:block">{sidebar}</aside>
      <header className="sticky top-0 z-30 flex items-center justify-between bg-shell px-4 py-2.5 text-shell-ink lg:hidden">
        <BrandLogo b={brand} onDark className="h-6" />
        <div className="flex items-center gap-1">
          <button className="rounded-md p-1.5 hover:bg-white/10" aria-label={t('Search')} onClick={() => setPalette(true)}><Search className="h-5 w-5" /></button>
          <ActivityIndicator compact />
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
      <CommandPalette open={palette} onClose={() => setPalette(false)} groups={groups} area={area} settings={isStaff(me) ? settingsArea(me, settingsInputs) : null} />
      <main className="min-w-0 flex-1">
        <Topbar groups={groups} area={me.require2fa ? null : area} setSlot={setSlot} onMenu={() => setOpen(true)} />
        <AnnouncementBanner />
        <PanelStatusBanner />
        <TodoBanner />
        {lic?.message && ['grace', 'restricted', 'invalid'].includes(lic.state) && (
          <div role="status" className={`px-4 py-2 text-sm lg:px-8 ${lic.state === 'grace' ? 'bg-amber-100 text-amber-900' : 'bg-red-100 text-red-900'}`}>{lic.message} <a className="underline" href="/licence">{t('View the licence')}</a></div>
        )}
        {me.cloudReadOnly && (
          <div role="status" className="bg-red-100 px-4 py-2 text-sm text-red-900 lg:px-8">{t('Account suspended in Navirack Cloud: your sites keep running, but the panel is read-only until the invoice is paid.')}</div>
        )}
        {me.impersonatorId && (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-900 lg:px-8">
            <span>{t('You are acting as')}{' '}<b>{me.name}</b> ({me.client?.name}).{' '}
              {me.impersonation?.readOnly ? t('Read-only: you can look, not change anything.') : t('Every action is logged and shown to the customer.')}
              {me.impersonation?.reason && <span className="block text-xs text-amber-800">{t('Reason: {reason}', { reason: me.impersonation.reason })}</span>}</span>
            <button className="btn-ghost" onClick={() => stopImp.mutate()}>{t('Back to my account')}</button>
          </div>
        )}
        <div className="mx-auto max-w-6xl px-4 py-6 lg:px-8 lg:py-8"><Suspense fallback={<Loading />}>{me.require2fa ? <ProfilePage forced /> : children}</Suspense></div>
      </main>
    </div>
    </ViewCtx.Provider>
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
          <TopbarProvider>{(setSlot) => (
          <Shell me={meQ.data} setSlot={setSlot}>
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/sites" element={<SitesPage />} />
              <Route path="/sites/:id" element={<SitePage />} />
              <Route path="/services" element={<ServicesPage />} />
              <Route path="/services/:id" element={<ServicePage />} />
              <Route path="/environments/:id/*" element={<EnvironmentPage />} />
              <Route path="/clients" element={<StaffOnly><ClientsPage /></StaffOnly>} />
              <Route path="/clients/:id/:tab?" element={<ClientPage />} />
              <Route path="/catalog" element={<StaffOnly><CatalogPage /></StaffOnly>} />
              <Route path="/plans" element={<StaffOnly><PlansPage /></StaffOnly>} />
              <Route path="/team" element={<StaffOnly><TeamPage /></StaffOnly>} />
              <Route path="/server" element={<StaffOnly><LegacyServerRedirect /></StaffOnly>} />
              <Route path="/integrations/:tab?" element={<IntegrationsPage />} />
              <Route path="/backups/:tab?" element={<StaffOnly><BackupsAdminPage /></StaffOnly>} />
              <Route path="/announcements" element={<StaffOnly><AnnouncementsPage /></StaffOnly>} />
              <Route path="/audit" element={<StaffOnly><AuditPage /></StaffOnly>} />
              <Route path="/profile/:tab?" element={<ProfilePage />} />
              <Route path="/api-tokens" element={<ApiTokensPage />} />
              <Route path="/ai-access" element={<AiAccessPage />} />
              <Route path="/ai-approvals/:id" element={<Suspense fallback={<Loading />}><AiApprovalPage /></Suspense>} />
              <Route path="/ai-activity" element={<Suspense fallback={<Loading />}><AiActivityPage /></Suspense>} />
              <Route path="/licence" element={<StaffOnly><LicencePage /></StaffOnly>} />
              <Route path="/servers" element={<StaffOnly><ServersPage /></StaffOnly>} />
              <Route path="/software" element={<StaffOnly><SoftwarePage /></StaffOnly>} />
              <Route path="/servers/:id/:page?" element={<StaffOnly><ServerPage /></StaffOnly>} />
              <Route path="/dns" element={<DnsPage />} />
              <Route path="/dns/:id" element={<DnsZonePage />} />
              <Route path="/modules" element={<StaffOnly><ModulesPage /></StaffOnly>} />
              <Route path="/updates" element={<StaffOnly><UpdatesPage /></StaffOnly>} />
              <Route path="/themes" element={<StaffOnly><ThemesPage /></StaffOnly>} />
              <Route path="/settings/:section?" element={<StaffOnly><SettingsPage /></StaffOnly>} />
              <Route path="/security/:page?" element={<SecurityPage />} />
              <Route path="/mail" element={<MailDomainsPage />} />
              <Route path="/wordpress" element={<WordPressFleetPage />} />
              <Route path="/mail/import" element={<StaffOnly><MailMigrationsPage /></StaffOnly>} />
              <Route path="/mail/import/:id" element={<StaffOnly><MailMigrationPage /></StaffOnly>} />
              <Route path="/mail/backups" element={<MailBackupsPage />} />
              <Route path="/mail/backups/settings" element={<StaffOnly><MailBackupSettingsPage /></StaffOnly>} />
              <Route path="/mail/backups/:id" element={<MailArchivePage />} />
              <Route path="/mail/:id" element={<MailDomainPage />} />
              <Route path="/compliance" element={<StaffOnly><CompliancePage /></StaffOnly>} />
              <Route path="/abuse" element={<StaffOnly><AbusePage /></StaffOnly>} />
              <Route path="*" element={<ExtensionPage fallback={<div className="card p-8 text-center text-sm text-stone-600">Page introuvable. <a className="text-brand-700 underline" href="/">{t('Back to the dashboard')}</a></div>} />} />
            </Routes>
          </Shell>
          )}</TopbarProvider>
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
        <BrowserRouter><App /><FreshPanel /></BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
