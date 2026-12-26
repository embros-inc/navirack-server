import { RefreshCw } from 'lucide-react';
import { usePanelStatus } from '../api';
import { t } from '../i18n';

/**
 * Says what happens while the panel restarts for an update (the page waits and reconnects by itself, nothing typed
 * is lost). Once a newer version answers, fresh.tsx takes over.
 */
export function PanelStatusBanner() {
  const s = usePanelStatus();
  if (s.unreachable) {
    return (
      <div role="status" className="flex items-center gap-2 bg-amber-100 px-4 py-2 text-sm text-amber-900 lg:px-8">
        <RefreshCw className="h-4 w-4 motion-safe:animate-spin" aria-hidden />
        {t('The panel is restarting (update). The page reconnects by itself; what you typed stays here.')}
      </div>
    );
  }
  return null;
}
