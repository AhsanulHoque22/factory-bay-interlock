// Holds the running measurements for the selected junction and any open measuring windows (guided-demo scenarios).
import { useSyncExternalStore } from 'react';
import { type Snapshot, callListeners } from './api';
import { type Acc, type Tally, feedSample, newAcc, newTally, tallyCall, tallyIdem } from './metrics';

export interface Meter {
  acc: Acc;
  tally: Tally;
}
const fresh = (): Meter => ({ acc: newAcc(), tally: newTally() });

let junctionId: string | null = null;
let main: Meter = fresh();
let latest: Snapshot | null = null;
let latestLocal = 0;
let version = 0;
const windows = new Set<{ meter: Meter }>();
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  listeners.forEach((l) => l());
};

const each = (f: (m: Meter) => Meter) => {
  main = f(main);
  windows.forEach((w) => { w.meter = f(w.meter); });
};

export const metricsStore = {
  /** Feed every polled snapshot. A different junction starts a fresh measurement. */
  feed(s: Snapshot) {
    if (s.id !== junctionId) { junctionId = s.id; main = fresh(); }
    latest = s;
    latestLocal = Date.now();
    each((m) => ({ ...m, acc: feedSample(m.acc, s) }));
    bump();
  },
  idem(kind: 'duplicate' | 'stale', status: string) {
    each((m) => ({ ...m, tally: tallyIdem(m.tally, kind, status) }));
    bump();
  },
  reset() {
    main = fresh();
    bump();
  },
  latest: () => latest,
  /** Best estimate of the server clock now. */
  serverNow: () => (latest ? latest.serverTime + (Date.now() - latestLocal) : Date.now()),
  main: () => main,
  version: () => version,
  /** Open a separate measuring window; stop() closes it. */
  window() {
    const w = { meter: fresh() };
    windows.add(w);
    return { get meter() { return w.meter; }, since: metricsStore.serverNow(), stop: () => { windows.delete(w); } };
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => { listeners.delete(l); };
  },
};

// Every request the console makes counts towards the responsiveness row.
callListeners.add((c) => {
  each((m) => ({ ...m, tally: tallyCall(m.tally, c.ms, c.status) }));
});

export const useMetricsVersion = () => useSyncExternalStore(metricsStore.subscribe, metricsStore.version);
