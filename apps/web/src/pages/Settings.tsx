import type { ReactNode } from 'react';
import { Navigate, useParams } from 'react-router';
import { PageHeader } from '../components/ui';
import { ExtensionSlot } from '../extensions';
import { t } from '../i18n';
import { useMe } from '../me';
import { CatalogPolicySettings } from './CatalogPolicy';
import { ComplianceSetting } from './Clients';
import { MailSettings } from './MailRelay';
import { PanelAddressSettings } from './PanelAddress';
import { PanelLinksSettings } from './PanelLinks';
import { TransferInSettings, TransferOutSettings } from './ServerMoves';
import { SitesDefaults } from './SitesDefaults';

/**
 * Platform-wide settings, one page per subject; the menu of the area (areas.tsx) lists them with the themes, the
 * updates, the modules and the licence, which have pages of their own.
 */
const PAGES: Record<string, { title: string; subtitle: string; superadmin?: boolean; render: () => ReactNode }> = {
  sites: { title: t('Sites'), subtitle: t('Defaults of the sites created on this platform.'), render: () => <SitesDefaults /> },
  email: { title: t('E-mail sending'), subtitle: t('The relay used by the whole platform. A server can have its own, from its page.'), render: () => <MailSettings /> },
  address: { title: t('Address of the panel'), subtitle: t('The domain name where you open the panel.'), render: () => <PanelAddressSettings /> },
  applications: { title: t('Applications offered'), subtitle: t('Which ready-made applications your customers can install.'), superadmin: true, render: () => <CatalogPolicySettings /> },
  compliance: { title: t('Compliance'), subtitle: t('Legal checks and handling of abuse reports.'), superadmin: true, render: () => <ComplianceSetting /> },
  links: { title: t('Links and buttons'), subtitle: t('Your help pages and your own tools, inside the panel.'), superadmin: true, render: () => <PanelLinksSettings /> },
  import: { title: t('Import from another Navirack'), subtitle: t('Bring its sites here, with their files, databases and customers.'), superadmin: true, render: () => <TransferInSettings /> },
  transfer: { title: t('Transfer to another Navirack'), subtitle: t('Give another server the right to take the sites of this one.'), superadmin: true, render: () => <TransferOutSettings /> },
  brand: { title: t('Brand'), subtitle: t('Name, logo and colour of the panel.'), render: () => <ExtensionSlot name="settings.brand" /> },
};

export function SettingsPage() {
  const { section = '' } = useParams();
  const me = useMe();
  const page = Object.hasOwn(PAGES, section) ? PAGES[section] : undefined;
  if (!page || (page.superadmin && me.role !== 'superadmin')) return <Navigate to="/settings/sites" replace />;
  return (
    <>
      <PageHeader title={page.title} subtitle={page.subtitle} />
      {page.render()}
    </>
  );
}
