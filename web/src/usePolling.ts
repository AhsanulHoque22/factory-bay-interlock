import { useCallback, useEffect, useRef, useState } from 'react';
import { type ApiError, toApiError } from './api';

export interface Polled<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  /** Local time (ms) when data last arrived, used with serverTime for countdowns. */
  fetchedAt: number;
  refresh: () => void;
}

/**
 * Polls fetcher every intervalMs (next poll scheduled after the previous finishes).
 * Keeps the last good data on failure, clears the error on the next success, and
 * resets when resetKey changes. Late responses from superseded requests are dropped.
 */
export function usePolling<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  intervalMs: number,
  enabled: boolean,
  resetKey: string,
): Polled<T> {
  const [state, setState] = useState<Omit<Polled<T>, 'refresh'>>({ data: null, error: null, loading: enabled, fetchedAt: 0 });
  const fetcherRef = useRef(fetcher);
  const kick = useRef<() => void>(() => {});
  useEffect(() => {
    fetcherRef.current = fetcher;
  });

  useEffect(() => {
    if (!enabled) return;
    setState({ data: null, error: null, loading: true, fetchedAt: 0 });
    const ctrl = new AbortController();
    let stopped = false;
    let timer = 0;
    let latest = 0;
    const run = async () => {
      const mine = ++latest;
      try {
        const data = await fetcherRef.current(ctrl.signal);
        if (!stopped && mine === latest) setState({ data, error: null, loading: false, fetchedAt: Date.now() });
      } catch (e) {
        if (!stopped && mine === latest) setState((s) => ({ ...s, error: toApiError(e), loading: false }));
      }
      if (!stopped && mine === latest) timer = window.setTimeout(run, intervalMs);
    };
    kick.current = () => {
      window.clearTimeout(timer);
      void run();
    };
    void run();
    return () => {
      stopped = true;
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [intervalMs, enabled, resetKey]);

  const refresh = useCallback(() => kick.current(), []);
  return { ...state, refresh };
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
