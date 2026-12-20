import type { ReactNode } from 'react';
import { Navigate, NavLink, useParams } from 'react-router';
import { PageHeader } from '../components/ui';
import { t } from '../i18n';
import { MailSettings } from './MailRelay';
import { SitesDefaults } from './SitesDefaults';
import { PanelLinksSettings } from './PanelLinks';
import { CatalogPolicySettings } from './CatalogPolicy';
import { useMe } from '../me';
import { SETTINGS_SECTIONS } from './settings-sections';

/** Platform-wide settings, one section per entry of the side list (more sections join it over time). */
const RENDER: Record<string, () => ReactNode> = {
  email: () => <MailSettings />,
  sites: () => <SitesDefaults />,
  links: () => <PanelLinksSettings />,
  applications: () => <CatalogPolicySettings />,
};
const SECTIONS = SETTINGS_SECTIONS.map((s) => ({ ...s, render: RENDER[s.id] }));

export function SettingsPage() {
  const { section } = useParams();
  const me = useMe();
  const sections = SECTIONS.filter((s) => !s.superadmin || me.role === 'superadmin');
  const current = sections.find((s) => s.id === section);
  if (!current) return <Navigate to={`/settings/${sections[0].id}`} replace />;
  return (
    <>
      <PageHeader title={t('Settings')} subtitle={t('Defaults for the whole platform. A server can override some of them from its own page.')} />
      <div className="grid gap-6 md:grid-cols-[12rem_minmax(0,1fr)]">
        <nav aria-label={t('Settings')} className="flex gap-1 md:flex-col">
          {sections.map((s) => (
            <NavLink key={s.id} to={`/settings/${s.id}`}
              className={({ isActive }) => `flex items-center gap-2 rounded-md px-3 py-2 text-sm ${isActive ? 'bg-brand-50 font-medium text-brand-800' : 'text-stone-700 hover:bg-stone-100'}`}>
              <s.icon className="h-4 w-4" aria-hidden="true" />{s.label}
            </NavLink>
          ))}
        </nav>
        <div className="min-w-0">{current.render()}</div>
      </div>
    </>
  );
}
