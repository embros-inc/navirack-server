/** Where a site or a catalogue application is at between two Navirack servers (environments.moved, service_instances.moved; services/server-switch.ts, server-move-apps.ts). */
import { t } from './i18n.js';

export interface MovedDns { zone: number; name: string; id: string; before: { type: string; content: string; proxied: boolean | null; ttl: number | null }[] }
export interface Moved {
  /** closing, relay: on the old server, which runs nothing of it any more. here: on the new one.
   *  copy: an application on the new one, not in service yet. restoring: back on the old server, with DNS records still to be put back. */
  state: 'closing' | 'relay' | 'here' | 'restoring' | 'copy';
  /** Old server: the code that closed it, and a number for this closing: a site opened again meanwhile is never taken for the same. */
  code?: number; id?: string; server?: string | null; was?: string; at?: string;
  to?: string | null; certs?: string[]; dns?: MovedDns[];
  /** Being given back to this server; kept until everything is done, so that it can be taken up again. */
  reopening?: boolean;
  /** New server: address of the old one, and what its proxy says to be recognised (relay on both sides). */
  from?: string[]; token?: string; closing?: string;
  /** New server: since when the DNS of each domain has led here. */
  right?: Record<string, string>;
  /** Addresses the site was limited to at the switch: the old server applies that list to its visitors. */
  allow?: string[];
  /** New server, application: the certificate brought from the old one, until when. */
  cert?: string; until?: string;
}

/** Given away: nothing starts nor changes here any more. */
export const isAway = (m: Moved | null | undefined): m is Moved & { state: 'closing' | 'relay' } => m?.state === 'closing' || m?.state === 'relay';
export const awayMessage = (m: Moved) => t('This site now belongs to {server}: take it back first (Settings, Change of server)', { server: m.server ?? '?' });
/** An application that nobody may change for now: given away, or a copy that is not in service yet. */
export const appLocked = (m: Moved | null | undefined): m is Moved => isAway(m) || m?.state === 'copy';
export const lockedMessage = (m: Moved) => (m.state === 'copy' ? t('This application is a copy of the one on another server: put it in service first (Settings, Change of server)')
  : t('This application now belongs to {server}: take it back first (Settings, Change of server)', { server: m.server ?? '?' }));
/** The same, in SQL. */
export const APP_FREE = `COALESCE(moved->>'state','') NOT IN ('closing','relay','copy')`;
