import type { RefObject } from 'react';
import type { Snapshot } from '../api';
import { describeStatus } from '../explain';
import { useNow } from '../usePolling';

/** The one plain-English sentence block that says what the junction is doing and what to do next. */
export function StatusBanner({ snap, skew }: { snap: Snapshot; skew: RefObject<number> }) {
  const now = useNow(1000);
  const s = describeStatus(snap, now + skew.current);
  return (
    <section className={`status status-${s.tone}`} aria-label="Plain-English status">
      <p className="status-head">{s.headline}</p>
      <p>{s.detail}</p>
      <p className="status-next">{s.next}</p>
    </section>
  );
}
