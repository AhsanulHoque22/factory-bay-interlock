// Guided demos pause automatic vehicle departures so their effect stays visible, then give them back.
import { useSyncExternalStore } from 'react';

let pauses = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function pauseAuto(): () => void {
  pauses++;
  notify();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    pauses--;
    notify();
  };
}
export const useAutoPaused = () =>
  useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => pauses > 0);
