import { StrictMode, useEffect, type ReactNode } from 'react';
import { MeCtx, isStaff, type Me } from './me';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useNavigate } from 'react-router';
import { QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import './index.css';
import { ApiError, connectLive, disconnectLive, get, post, queryClient, useLiveInvalidation } from './api';
import { Loading, ToastProvider } from './components/ui';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { SitesPage, SitePage } from './pages/Sites';
import { EnvironmentPage } from './pages/Environment';
import { ClientsPage, ClientPage } from './pages/Clients';
import { CatalogPage } from './pages/Catalog';
import { AuditPage } from './pages/Audit';
import { ProfilePage } from './pages/Profile';
import { AbusePage, CompliancePage, PublicAbusePage, SecurityPage } from './pages/Security';


function Shell({ me, children }: { me: Me; children: ReactNode }) {
  const nav = useNavigate();
  useLiveInvalidation();
  useEffect(() => { connectLive(); return () => disconnectLive(); }, []);
  const logout = useMutation({ mutationFn: () => post('/auth/logout'), onSuccess: () => { queryClient.clear(); nav('/login'); } });
  const stopImp = useMutation({ mutationFn: () => post('/auth/stop-impersonation'), onSuccess: () => { queryClient.clear(); window.location.href = '/clients'; } });
  const link = ({ isActive }: { isActive: boolean }) =>
    `block rounded-md px-3 py-1.5 text-sm ${isActive ? 'bg-brand-50 font-medium text-brand-700' : 'text-stone-600 hover:bg-stone-100'}`;
  return (
    <div className="flex min-h-screen">
      <aside className="w-56 shrink-0 border-r border-stone-200 bg-white p-4">
        <div className="mb-6 px-3">
          <div className="text-sm font-semibold tracking-tight">GSM</div>
          <div className="text-xs text-stone-500">{isStaff(me) ? 'Administration' : me.client?.name}</div>
        </div>
        <nav className="space-y-0.5">
          <NavLink to="/" end className={link}>Tableau de bord</NavLink>
          <NavLink to="/sites" className={link}>Sites</NavLink>
          <NavLink to="/security" className={link}>Sécurité</NavLink>
          {isStaff(me) && <NavLink to="/clients" className={link}>Clients</NavLink>}
          {isStaff(me) && <NavLink to="/catalog" className={link}>Catalogue</NavLink>}
          {isStaff(me) && <NavLink to="/compliance" className={link}>Conformité</NavLink>}
          {isStaff(me) && <NavLink to="/abuse" className={link}>Signalements</NavLink>}
          {isStaff(me) && <NavLink to="/audit" className={link}>Journal d'audit</NavLink>}
          {!isStaff(me) && me.clientRole === 'owner' && <NavLink to={`/clients/${me.clientId}`} className={link}>Mon compte</NavLink>}
        </nav>
        <div className="mt-8 border-t border-stone-100 px-3 pt-4 text-xs text-stone-500">
          <div className="truncate font-medium text-stone-700">{me.name}</div>
          <div className="truncate">{me.email}</div>
          <div className="mt-2 flex gap-3"><NavLink to="/profile" className="text-stone-600 underline hover:text-stone-900">Sécurité</NavLink><button className="text-stone-600 underline hover:text-stone-900" onClick={() => logout.mutate()}>Se déconnecter</button></div>
        </div>
      </aside>
      <main className="min-w-0 flex-1">
        {me.impersonatorId && (
          <div className="flex items-center justify-between bg-amber-100 px-6 py-2 text-sm text-amber-900">
            <span>Vous agissez en tant que <b>{me.name}</b> ({me.client?.name}). Toutes vos actions sont journalisées.</span>
            <button className="btn-ghost" onClick={() => stopImp.mutate()}>Revenir à mon compte</button>
          </div>
        )}
        <div className="mx-auto max-w-6xl p-6">{me.require2fa ? <ProfilePage forced /> : children}</div>
      </main>
    </div>
  );
}

function App() {
  const meQ = useQuery<Me>({ queryKey: ['me'], queryFn: () => get('/me'), retry: false });
  if (meQ.isLoading) return <Loading />;
  const unauth = meQ.error instanceof ApiError && meQ.error.status === 401;
  return (
    <Routes>
      <Route path="/login" element={meQ.data ? <Navigate to="/" /> : <LoginPage />} />
      <Route path="/signaler" element={<PublicAbusePage />} />
      <Route path="*" element={unauth || !meQ.data ? <Navigate to="/login" /> : (
        <MeCtx.Provider value={meQ.data}>
          <Shell me={meQ.data}>
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/sites" element={<SitesPage />} />
              <Route path="/sites/:id" element={<SitePage />} />
              <Route path="/environments/:id/*" element={<EnvironmentPage />} />
              <Route path="/clients" element={<ClientsPage />} />
              <Route path="/clients/:id" element={<ClientPage />} />
              <Route path="/catalog" element={<CatalogPage />} />
              <Route path="/audit" element={<AuditPage />} />
              <Route path="/profile" element={<ProfilePage />} />
              <Route path="/security" element={<SecurityPage />} />
              <Route path="/compliance" element={<CompliancePage />} />
              <Route path="/abuse" element={<AbusePage />} />
              <Route path="*" element={<div className="text-sm text-stone-500">Page introuvable.</div>} />
            </Routes>
          </Shell>
        </MeCtx.Provider>
      )} />
    </Routes>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter><App /></BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
