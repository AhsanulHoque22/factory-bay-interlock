/**
 * Process-wide counters for the application layer. Plain numbers, no dependencies, O(1) per update.
 * The transport can serialise `getStats()` as-is (it returns a fresh plain object, never live references).
 */
export const WAIT_BUCKETS_MS = [0.1, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000] as const;

export interface Histogram {
  /** Upper bounds in ms, cumulative-free: each count is the observations with previous bound < x <= this bound. `inf` is above the last bound. */
  buckets: Record<string, number>;
  count: number;
  sumMs: number;
  maxMs: number;
}

export interface Stats {
  eventsProcessed: number;
  duplicates: number;
  stateTransitions: number;
  degradedEntries: number;
  /** Requests turned away because a junction's queue was full (HTTP 503 JUNCTION_BUSY). */
  rejectedBusy: number;
  queueDepthMax: number;
  /** Time a request waited for its junction's mutex. */
  mutexWaitMs: Histogram;
  /** One commit = one fsync under DURABILITY=full. `runs / commits` is the group-commit batching factor. */
  commits: number;
  failedCommits: number;
  batchedRuns: number;
  maxBatch: number;
  /** Wall time spent inside COMMIT (the fsync-equivalent cost). */
  commitMsTotal: number;
  controllerSendFailures: number;
  controllerSendTimeouts: number;
  writerConflicts: number;
}

const emptyHistogram = (): Histogram => ({
  buckets: Object.fromEntries([...WAIT_BUCKETS_MS.map((b) => [String(b), 0]), ['inf', 0]]),
  count: 0,
  sumMs: 0,
  maxMs: 0,
});
const fresh = (): Stats => ({
  eventsProcessed: 0, duplicates: 0, stateTransitions: 0, degradedEntries: 0, rejectedBusy: 0, queueDepthMax: 0,
  mutexWaitMs: emptyHistogram(), commits: 0, failedCommits: 0, batchedRuns: 0, maxBatch: 0, commitMsTotal: 0,
  controllerSendFailures: 0, controllerSendTimeouts: 0, writerConflicts: 0,
});

let s = fresh();

export const stats = {
  event: (duplicate: boolean) => {
    s.eventsProcessed++;
    if (duplicate) s.duplicates++;
  },
  transition: () => void s.stateTransitions++,
  degraded: () => void s.degradedEntries++,
  busy: () => void s.rejectedBusy++,
  depth: (d: number) => void (s.queueDepthMax = Math.max(s.queueDepthMax, d)),
  sendFailure: (timeout: boolean) => {
    s.controllerSendFailures++;
    if (timeout) s.controllerSendTimeouts++;
  },
  conflict: () => void s.writerConflicts++,
  wait(ms: number) {
    const h = s.mutexWaitMs;
    h.count++;
    h.sumMs += ms;
    h.maxMs = Math.max(h.maxMs, ms);
    const le = WAIT_BUCKETS_MS.find((b) => ms <= b);
    h.buckets[le === undefined ? 'inf' : String(le)]!++;
  },
  commit(c: { runs: number; ms: number; ok: boolean }) {
    if (!c.ok) return void s.failedCommits++;
    s.commits++;
    s.batchedRuns += c.runs;
    s.maxBatch = Math.max(s.maxBatch, c.runs);
    s.commitMsTotal += c.ms;
  },
};

/** A deep copy: safe to serialise or mutate. */
export function getStats(): Stats {
  return structuredClone(s);
}

/** Test helper. */
export function resetStats(): void {
  s = fresh();
}
