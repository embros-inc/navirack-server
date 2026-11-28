import { createContext, useContext } from 'react';

/** Effective permissions of the current user on the environment being viewed (from the API). */
export const CanCtx = createContext<(perm: string) => boolean>(() => true);
export const useCan = () => useContext(CanCtx);
