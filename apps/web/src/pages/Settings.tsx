import type { ReactNode } from 'react';
import { Navigate, useParams } from 'react-router';
import { PageHeader } from '../components/ui';
import { ExtensionSlot } from '../extensions';
import { t } from '../i18n';
import { useMe } from '../me';
import { ComplianceSetting } from './Clients';
import { MailSettings } from './MailRelay';
import { PanelAddressSettings } from './PanelAddress';

/**
 * Platform-wide settings, one page per subject; the menu of the area (areas.tsx) lists them with the themes, the
 * updates, the modules and the licence, which have pages of their own.
 */
const PAGES: Record<string, { title: string; subtitle: string; superadmin?: boolean; render: () => ReactNode }> = {
  email: { title: t('E-mail sending'), subtitle: t('Alerts and invitations of the panel, and the e-mails of your sites.'), render: () => <MailSettings /> },
  address: { title: t('Address of the panel'), subtitle: t('The domain name where you open the panel.'), render: () => <PanelAddressSettings /> },
  compliance: { title: t('Compliance'), subtitle: t('Legal checks and handling of abuse reports.'), superadmin: true, render: () => <ComplianceSetting /> },
  brand: { title: t('Brand'), subtitle: t('Name, logo and colour of the panel.'), render: () => <ExtensionSlot name="settings.brand" /> },
};

export function SettingsPage() {
  const { section = '' } = useParams();
  const me = useMe();
  const page = Object.hasOwn(PAGES, section) ? PAGES[section] : undefined;
  if (!page || (page.superadmin && me.role !== 'superadmin')) return <Navigate to="/settings/email" replace />;
  return (
    <>
      <PageHeader title={page.title} subtitle={page.subtitle} />
      {page.render()}
    </>
  );
}
