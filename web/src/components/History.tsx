import { memo, useEffect, useRef, useState } from 'react';
import { DIRECTIONS, EVENT_TYPES, type HistoryItem, type HistoryPage, type HistoryQuery, MODES, getHistory, toApiError } from '../api';
import { sameJson } from '../equal';
import { clock, label } from '../format';
import { countRender } from '../perf';
import { ActionButton } from './ActionButton';

const HEAD = 50;

/** Merge a fresh newest-first page into what is already loaded; if the page no longer reaches back to it, start over. */
function merge(prev: HistoryItem[], head: HistoryItem[]): HistoryItem[] {
  if (prev.length === 0) return head;
  if (head.length >= HEAD && head[head.length - 1].id > prev[0].id) return head;
  const byId = new Map<number, HistoryItem>();
  for (const i of [...head, ...prev]) byId.set(i.id, i);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}

const Row = memo(function Row({ i }: { i: HistoryItem }) {
  countRender('HistoryRow');
  const details = JSON.stringify(i.details);
  return (
    <tr>
      <td className="num">{i.id}</td>
      <td>{clock(i.createdAt)}</td>
      <td><code>{i.eventType}</code></td>
      <td>{i.direction ?? 'n/a'}</td>
      <td>{i.mode}</td>
      <td>{label(i.desiredState)} / {label(i.actualState)}</td>
      <td className="details" title={details}>{details === '{}' ? '' : details}</td>
    </tr>
  );
});

interface RowsProps { junctionId: string; filters: HistoryQuery; open: boolean; signature: string; tick: number }

/**
 * Fetches the newest page on mount, when the junction snapshot changes (signature), after any operator action (tick),
 * and at most every 10 s as a safety net. Never while the tab is hidden: it catches up when the tab shows again.
 */
function Rows({ junctionId, filters, open, signature, tick }: RowsProps) {
  const [head, setHead] = useState<{ data: HistoryPage | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const runRef = useRef<() => void>(() => {});
  const first = useRef(true);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  useEffect(() => {
    if (!open) return;
    let ctrl: AbortController | null = null;
    const run = async () => {
      if (document.hidden) return;
      ctrl?.abort();
      const mine = (ctrl = new AbortController());
      try {
        const page = await getHistory(junctionId, { ...filtersRef.current, limit: HEAD }, mine.signal);
        setHead((h) => (h.data && sameJson(h.data, page) && !h.error ? h : { data: page, error: null, loading: false }));
      } catch (e) {
        if (!mine.signal.aborted) setHead((h) => ({ ...h, error: toApiError(e).message, loading: false }));
      }
    };
    runRef.current = () => void run();
    void run();
    const timer = window.setInterval(() => void run(), 10000);
    const wake = () => { if (!document.hidden) void run(); };
    document.addEventListener('visibilitychange', wake);
    return () => {
      ctrl?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [open, junctionId]);

  // A change in the snapshot or an operator action: refresh once, after a short pause so bursts collapse into one request.
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const t = window.setTimeout(() => runRef.current(), 300);
    return () => window.clearTimeout(t);
  }, [signature, tick]);

  useEffect(() => {
    if (!head.data) return;
    const { items: fresh, nextBeforeId } = head.data;
    setItems((prev) => {
      const next = merge(prev, fresh);
      if (next === fresh) setCursor(nextBeforeId);
      return next;
    });
  }, [head.data]);

  const loadOlder = async () => {
    if (cursor === null) return;
    try {
      const page = await getHistory(junctionId, { ...filters, limit: HEAD, before_id: cursor });
      setItems((prev) => merge(prev, page.items.slice().sort((a, b) => b.id - a.id)));
      setCursor(page.nextBeforeId);
      setLoadError(null);
    } catch (e) {
      setLoadError(toApiError(e).message);
    }
  };

  if (head.loading && items.length === 0) return <div className="skeleton" style={{ height: 160 }} aria-label="Loading history" />;
  if (head.error && items.length === 0) return <p className="muted" role="alert">History unavailable: {head.error}</p>;
  if (items.length === 0) return <p className="muted">No events match these filters.</p>;

  return (
    <>
      <div className="table-wrap history-scroll" tabIndex={0} role="region" aria-label="Audit history rows">
        <table>
          <caption className="sr-only">Audit history, newest first</caption>
          <thead>
            <tr>
              <th scope="col" className="num">#</th>
              <th scope="col">Time</th>
              <th scope="col">Event</th>
              <th scope="col">Direction</th>
              <th scope="col">Mode</th>
              <th scope="col">Desired / Actual</th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => <Row key={i.id} i={i} />)}
          </tbody>
        </table>
      </div>
      <div className="row">
        {cursor === null ? <span className="muted">End of history.</span> : <ActionButton mutating={false} onAction={loadOlder}>Load older</ActionButton>}
        {loadError && <span role="alert" className="err-text">Could not load older events: {loadError}</span>}
      </div>
    </>
  );
}

export function History({ junctionId, signature, tick }: { junctionId: string; signature: string; tick: number }) {
  const [open, setOpen] = useState(true);
  const [eventType, setEventType] = useState('');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const filters: HistoryQuery = { event_type: eventType, direction, mode };

  return (
    <details className="sec" id="history" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="sec-head">
        <span className="sec-n" aria-hidden="true">7</span>
        <div>
          <h2>History: the audit log</h2>
          <p className="desc">Every event the backend recorded, newest first. Refreshes when something changes (at most every 10 s), not on a timer.</p>
        </div>
      </summary>
      <p className="hint">Source: <code className="ep">GET /api/junctions/{junctionId}/history</code> with optional filters.</p>
      <div className="row filters">
        <label>
          Event type
          <select value={eventType} onChange={(e) => setEventType(e.target.value)}>
            <option value="">All</option>
            {EVENT_TYPES.map((t) => <option key={t}>{t}</option>)}
          </select>
        </label>
        <label>
          Direction
          <select value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option value="">All</option>
            {DIRECTIONS.map((d) => <option key={d}>{d}</option>)}
          </select>
        </label>
        <label>
          Mode
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="">All</option>
            {MODES.map((m) => <option key={m}>{m}</option>)}
          </select>
        </label>
      </div>
      <Rows key={`${junctionId}|${eventType}|${direction}|${mode}`} junctionId={junctionId} filters={filters} open={open} signature={signature} tick={tick} />
    </details>
  );
}
