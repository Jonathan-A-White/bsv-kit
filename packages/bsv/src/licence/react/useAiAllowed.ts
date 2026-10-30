import { useLicence } from './useLicence.js';

/** Whether the AI may show: only on a licensed key. While the check is still out ('checking'), or when it found none, the answer is no. */
export function useAiAllowed(): boolean {
  return useLicence() === 'licensed';
}
