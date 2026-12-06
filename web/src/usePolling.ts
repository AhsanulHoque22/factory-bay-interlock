import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { type ApiError, toApiError } from './api';
import { backoffDelay, pollInterval } from './backoff';

export interface PollOptions<T> {
  /** Cadence while the tab is visible. */
  intervalMs: number;
  /** Cadence while the tab is hidden (Page Visibility API). Defaults to 5 s. */
  hiddenMs?: number;
  enabled: boolean;
  /** Changing this restarts polling from scratch (new junction, new filters). */
  resetKey: string;
  /** When true the previous data object is kept, so memoised children do not re-render. */
  isEqual?: (a: T, b: T) => boolean;
}

export interface Polled<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  /** Consecutive failures since the last success; 0 when healthy. */
  failures: number;
  /** Local time (ms) of the next scheduled retry while failing, else 0. */
  retryAt: number;
  /** Local time (ms) of the last success. A ref, so reading it never causes a render. */
  lastOkAt: RefObject<number>;
  refresh: () => void;
}

type PollState<T> = Pick<Polled<T>, 'data' | 'error' | 'loading' | 'failures' | 'retryAt'>;

/**
 * Adaptive poller. Next poll is scheduled after the previous one finishes.
 * - 1 s style cadence while visible, slower while the tab is hidden, immediate refresh on focus or when it becomes visible.
 * - Every request has an AbortController; a newer request or unmount aborts the older one.
 * - Failures back off exponentially with jitter, expose failures and retryAt, and keep the last good data.
 * - A render only happens when something observable changed (new data, error state, retry state).
 */
export function usePolling<T>(fetcher: (signal: AbortSignal) => Promise<T>, opts: PollOptions<T>): Polled<T> {
  const { intervalMs, hiddenMs = 5000, enabled, resetKey } = opts;
  const [state, setState] = useState<PollState<T>>({ data: null, error: null, loading: enabled, failures: 0, retryAt: 0 });
  const fetcherRef = useRef(fetcher);
  const equalRef = useRef(opts.isEqual);
  const kick = useRef<() => void>(() => {});
  const lastOkAt = useRef(0);
  useEffect(() => {
    fetcherRef.current = fetcher;
    equalRef.current = opts.isEqual;
  });

  useEffect(() => {
    if (!enabled) return;
    setState({ data: null, error: null, loading: true, failures: 0, retryAt: 0 });
    lastOkAt.current = 0;
    let stopped = false;
    let timer = 0;
    let failures = 0;
    let generation = 0;
    let startedAt = 0;
    let inflight: AbortController | null = null;

    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(run, ms);
    };

    async function run() {
      window.clearTimeout(timer);
      inflight?.abort();
      const ctrl = new AbortController();
      inflight = ctrl;
      const mine = ++generation;
      startedAt = Date.now();
      try {
        const data = await fetcherRef.current(ctrl.signal);
        if (stopped || mine !== generation) return;
        failures = 0;
        lastOkAt.current = Date.now();
        setState((s) => {
          const same = s.data !== null && equalRef.current?.(s.data, data) === true;
          if (same && s.error === null && !s.loading && s.failures === 0) return s;
          return { data: same ? s.data : data, error: null, loading: false, failures: 0, retryAt: 0 };
        });
        schedule(pollInterval(intervalMs, hiddenMs, document.hidden));
      } catch (e) {
        if (stopped || mine !== generation || ctrl.signal.aborted) return;
        failures += 1;
        const delay = backoffDelay(failures, intervalMs);
        setState((s) => ({ ...s, error: toApiError(e), loading: false, failures, retryAt: Date.now() + delay }));
        schedule(delay);
      }
    }

    kick.current = () => void run();
    // Focus and visibility often fire together; one refresh is enough.
    const wake = () => {
      if (!document.hidden && Date.now() - startedAt > 300) void run();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    void run();
    return () => {
      stopped = true;
      inflight?.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [intervalMs, hiddenMs, enabled, resetKey]);

  const refresh = useCallback(() => kick.current(), []);
  return { ...state, lastOkAt, refresh };
}

/** Re-renders every intervalMs and returns the current local time. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}
