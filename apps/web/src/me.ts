import { createContext, useContext } from 'react';

export interface Me {
  id: number; name: string; email: string; role: 'superadmin' | 'technician' | 'client';
  clientId: number | null; clientRole: 'owner' | 'collaborator' | null; impersonatorId: number | null;
  /** Support session: the reason given by the team member, and whether it may change anything. */
  impersonation?: { reason: string; readOnly: boolean };
  /** Simple or full view of this person (their choice, or the default of their role) and whether they chose it. */
  uiMode?: 'simple' | 'full'; uiModeChosen?: boolean;
  /** Collaborator allowed to manage the customer's mail. */
  mailAccess?: boolean;
  client: { id: number; name: string; slug?: string; status: string; is_reseller?: boolean; parent_id?: number | null } | null;
  totp?: boolean; require2fa?: boolean;
  /** Has a second factor: TOTP or a passkey. */
  mfa?: boolean;
  /** Features included in the client's plan (every feature for staff). */
  features?: string[];
  edition?: 'self-hosted' | 'cloud';
  /** Account suspended in Navirack Cloud: the panel only shows, changes are refused. */
  cloudReadOnly?: boolean;
  /** An SSH gateway is configured: SSH accounts can be offered on the sites, beside SFTP. */
  siteSsh?: boolean;
  /** Set up on this server (its key is given): the button is only shown then. */
  aiExplain?: boolean;
  vulnerabilityFeed?: boolean;
  /** Compliance and abuse reports switched on (staff only). */
  compliance?: boolean;
  /** A customer's user who is also in the team: they switch between the administration and their customer area. */
  spaces?: { staff: 'superadmin' | 'technician'; clientId: number };
}
export const MeCtx = createContext<Me | null>(null);
export const useMe = () => useContext(MeCtx)!;
export const isStaff = (m: Me) => m.role !== 'client';
/** Feature included in the plan; staff always have every feature. */
export const hasFeature = (m: Me, f: string) => isStaff(m) || !m.features || m.features.includes(f);
