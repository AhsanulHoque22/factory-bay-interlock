// Guided demos pause automatic vehicle departures so their effect stays visible, then give them back.
import { useSyncExternalStore } from 'react';

let pauses = 0;
/** Vehicles a guided demo created: only these are held back while a demo runs, so vehicles you add yourself still drive through. */
export const heldVehicles = new Set<string>();
export const holdVehicle = (id: string) => { heldVehicles.add(id); };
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
    if (pauses === 0) heldVehicles.clear();
    notify();
  };
}
export const useAutoPaused = () =>
  useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => pauses > 0);
