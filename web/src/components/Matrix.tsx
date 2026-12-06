import { useEffect, useMemo, useRef, useState } from 'react';
import { type HistoryItem, getHistory } from '../api';
import { type Badge, type Row, auditStats, matrixRows } from '../metrics';
import { metricsStore, useMetricsVersion } from '../metricsStore';

export const BADGE_TEXT: Record<Badge, string> = { PASS: 'Pass', FAIL: 'Fail', WAITING: 'Waiting for data' };

export function RowList({ rows, label }: { rows: Row[]; label: string }) {
  return (
    <ul className="mx" aria-label={label}>
      {rows.map((r) => (
        <li key={r.id} className={`mx-row mx-${r.status.toLowerCase()}`}>
          <div className="mx-head">
            <strong>{r.criterion}</strong>
            <span className={`badge badge-${r.status.toLowerCase()}`}>{BADGE_TEXT[r.status]}</span>
          </div>
          <p>{r.measured}</p>
          <p className="hint">Target: {r.target}</p>
        </li>
      ))}
    </ul>
  );
}

/** Newest audit rows for the junction, refreshed when something changes, never while the tab is hidden. */
export function useAudit(junctionId: string, signature: string, tick: number): HistoryItem[] {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const run = useRef<() => void>(() => {});
  const first = useRef(true);
  useEffect(() => {
    setItems([]);
    let ctrl: AbortController | null = null;
    const go = async () => {
      if (document.hidden) return;
      ctrl?.abort();
      const mine = (ctrl = new AbortController());
      try {
        const page = await getHistory(junctionId, { limit: 200 }, mine.signal);
        setItems(page.items);
      } catch { /* the matrix keeps its last rows; the console's own banners report outages */ }
    };
    run.current = () => void go();
    void go();
    const t = window.setInterval(() => void go(), 10000);
    const wake = () => { if (!document.hidden) void go(); };
    document.addEventListener('visibilitychange', wake);
    return () => { ctrl?.abort(); window.clearInterval(t); document.removeEventListener('visibilitychange', wake); };
  }, [junctionId]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const t = window.setTimeout(() => run.current(), 1200);
    return () => window.clearTimeout(t);
  }, [signature, tick]);
  return items;
}

export function Matrix({ junctionId, signature, tick }: { junctionId: string; signature: string; tick: number }) {
  const version = useMetricsVersion();
  const items = useAudit(junctionId, signature, tick);
  const [resetAt, setResetAt] = useState(0);
  const rows = useMemo(() => {
    const main = metricsStore.main();
    const since = Math.max(main.acc.startedAt ?? 0, resetAt);
    const elapsed = main.acc.startedAt === null ? 0 : metricsStore.serverNow() - since;
    return matrixRows({ acc: main.acc, audit: main.acc.startedAt === null ? null : auditStats(items, since), tally: main.tally, elapsedMs: elapsed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, items, resetAt]);
  const passed = rows.filter((r) => r.status === 'PASS').length;
  const failed = rows.filter((r) => r.status === 'FAIL').length;
  return (
    <section className="sec" id="matrix" aria-labelledby="matrix-h">
      <header className="sec-head">
        <div>
          <h2 id="matrix-h">Live evaluation matrix</h2>
          <p className="desc">Measured continuously from this junction while you use any button below or run a demo. Rows say Waiting until there is data, never Fail.</p>
        </div>
      </header>
      <div className="eval-summary" role="status" aria-live="polite">
        <strong>{passed} pass, {failed} fail</strong>
        <span className="muted">{rows.length - passed - failed} waiting for data</span>
        <span className="eval-btns">
          <button type="button" className="btn btn-ghost" onClick={() => { metricsStore.reset(); setResetAt(metricsStore.serverNow()); }}>Reset measurements</button>
        </span>
      </div>
      <RowList rows={rows} label="Live evaluation matrix" />
    </section>
  );
}
