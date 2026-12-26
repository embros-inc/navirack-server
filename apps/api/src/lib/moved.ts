/** Where a site is at between two Navirack servers (environments.moved, services/server-switch.ts). */
import { t } from './i18n.js';

export interface MovedDns { zone: number; name: string; id: string; before: { type: string; content: string; proxied: boolean | null; ttl: number | null }[] }
export interface Moved {
  /** closing, relay: on the old server, which runs nothing of it any more. here: on the new one.
   *  restoring: back on the old server, with DNS records still to be put back. */
  state: 'closing' | 'relay' | 'here' | 'restoring';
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
}

/** Given away: nothing starts nor changes here any more. */
export const isAway = (m: Moved | null | undefined): m is Moved & { state: 'closing' | 'relay' } => m?.state === 'closing' || m?.state === 'relay';
export const awayMessage = (m: Moved) => t('This site now belongs to {server}: take it back first (Settings, Change of server)', { server: m.server ?? '?' });
