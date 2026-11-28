import { createContext, useContext } from 'react';

export interface Me {
  id: number; name: string; email: string; role: 'superadmin' | 'technician' | 'client';
  clientId: number | null; clientRole: 'owner' | 'collaborator' | null; impersonatorId: number | null;
  client: { id: number; name: string; status: string } | null;
  totp?: boolean; require2fa?: boolean;
}
export const MeCtx = createContext<Me | null>(null);
export const useMe = () => useContext(MeCtx)!;
export const isStaff = (m: Me) => m.role !== 'client';
