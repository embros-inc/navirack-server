/**
 * Where a new environment goes. All environments of a site stay on the same server (copies between
 * environments and their backups work on local volumes). Otherwise: the active server with the most
 * memory left, judged on what the plans of the environments already there reserve; ties go to the
 * server with fewer environments, then to the local one.
 */
import { t } from './i18n.js';
export interface ServerLoad {
  id: number; name: string; is_local: boolean; status: 'active' | 'draining' | 'disabled';
  capacity_sites: number | null; capacity_memory_mb: number | null;
  sites: number; memory_mb: number; agent_ok: boolean;
}

export function placeEnvironment(servers: ServerLoad[], needMemoryMb: number, siteServerId: number | null): { serverId: number } | { error: string } {
  if (siteServerId != null) {
    const s = servers.find((x) => x.id === siteServerId);
    if (s && s.status !== 'disabled') return { serverId: s.id };
  }
  const fits = servers.filter((s) => s.status === 'active' && s.agent_ok
    && (s.capacity_sites == null || s.sites < s.capacity_sites)
    && (s.capacity_memory_mb == null || s.memory_mb + needMemoryMb <= s.capacity_memory_mb));
  if (!fits.length) return { error: t('No server available: capacity reached everywhere (add a server or raise a capacity)') };
  const free = (s: ServerLoad) => (s.capacity_memory_mb == null ? Number.MAX_SAFE_INTEGER : s.capacity_memory_mb - s.memory_mb);
  fits.sort((a, b) => free(b) - free(a) || a.sites - b.sites || Number(b.is_local) - Number(a.is_local) || a.id - b.id);
  return { serverId: fits[0].id };
}
