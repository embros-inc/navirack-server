import { Boxes, Globe, Link2, Mail, type LucideIcon } from 'lucide-react';
import { t } from '../i18n';

/** The sections of Settings, shared by the page and the quick search (Ctrl+K). */
export interface SettingsSection { id: string; label: string; icon: LucideIcon; superadmin?: boolean; keywords?: string }
export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: 'email', label: t('E-mail'), icon: Mail, keywords: 'smtp relay mail' },
  { id: 'sites', label: t('Sites'), icon: Globe, keywords: 'preview domain defaults' },
  { id: 'links', label: t('Links and buttons'), icon: Link2, superadmin: true, keywords: 'help buttons shortcuts' },
  { id: 'applications', label: t('Applications'), icon: Boxes, superadmin: true, keywords: 'catalogue licence resale n8n hidden' },
];
