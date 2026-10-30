// The React layer over the licence reader. Imported through 'bsv-kit/bsv/react', never from the main entry, so an app without React can use bsv alone.
export { LicenceProvider } from './LicenceProvider.js';
export { useLicence } from './useLicence.js';
export type { LicenceCheckOptions, LicenceState } from './useLicence.js';
export { useAiAllowed } from './useAiAllowed.js';
export { DEFAULT_LICENCE_GRACE_MS, DEFAULT_LICENCE_STORAGE_KEY } from './cache.js';
export type { KeyValueStorage } from './cache.js';
