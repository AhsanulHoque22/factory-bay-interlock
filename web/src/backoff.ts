/** Pure timing helpers for the polling hook, kept free of React so they can be unit tested. */

export const BACKOFF_CAP_MS = 15_000;

/**
 * Delay before retry number `failures` (1 for the first failure): exponential from baseMs,
 * capped, with "equal jitter" so the result is always in [exp/2, exp] and clients do not retry in lockstep.
 * `rand` returns a number in [0, 1).
 */
export function backoffDelay(failures: number, baseMs: number, capMs = BACKOFF_CAP_MS, rand: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(failures));
  const exp = Math.min(capMs, baseMs * 2 ** Math.min(n - 1, 30));
  return Math.round(exp / 2 + rand() * (exp / 2));
}

/** Normal polling cadence: the fast interval while the tab is visible, the slow one while hidden. */
export const pollInterval = (visibleMs: number, hiddenMs: number, hidden: boolean): number => (hidden ? Math.max(visibleMs, hiddenMs) : visibleMs);
