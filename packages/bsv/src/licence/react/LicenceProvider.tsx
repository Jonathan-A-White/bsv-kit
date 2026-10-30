// The app-wide licence state: one check, read anywhere beneath through useLicence() and useAiAllowed().
// Lifted from Lampas's gate/LicenceProvider.tsx.
import type { ReactNode } from 'react';
import { LicenceContext, useLicenceCheck, type LicenceCheckOptions } from './useLicence.js';

export function LicenceProvider({ children, ...options }: LicenceCheckOptions & { children?: ReactNode }) {
  const state = useLicenceCheck(options);
  return <LicenceContext.Provider value={state}>{children}</LicenceContext.Provider>;
}
