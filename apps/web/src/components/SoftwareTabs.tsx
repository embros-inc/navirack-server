import { Cpu, Layers } from 'lucide-react';
import { SectionTabs } from './SectionTabs';
import { t } from '../i18n';

const TABS = [
  { key: 'installed', label: t('On the servers'), to: '/software', icon: Cpu },
  { key: 'catalog', label: t('Version catalogue'), to: '/catalog', icon: Layers },
];
/** Software: what the servers have, and the versions offered to the sites. */
export const SoftwareTabs = ({ active }: { active: 'installed' | 'catalog' }) => <SectionTabs tabs={TABS} active={active} />;
