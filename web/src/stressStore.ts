import { useSyncExternalStore } from 'react';
import type { StressOutcome } from './metrics';

let results: StressOutcome[] | null = null;
const listeners = new Set<() => void>();
export const setStress = (r: StressOutcome[]) => {
  results = r;
  listeners.forEach((l) => l());
};
export const useStress = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => results);
