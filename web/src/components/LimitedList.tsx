import { useState } from 'react';
import { type Sliced, sliceList } from '../list';

export function useLimited<T>(items: T[]) {
  const [expanded, setExpanded] = useState(false);
  const s: Sliced<T> = sliceList(items, expanded);
  return { ...s, expanded, toggle: () => setExpanded((e) => !e), canToggle: items.length > 10 };
}

/** "Showing 10 of 37" with a Show N more / Show less button. Hidden when the list is short. */
export function MoreBar({ lim, controls }: { lim: { shown: unknown[]; hidden: number; total: number; expanded: boolean; toggle: () => void; canToggle: boolean }; controls: string }) {
  if (!lim.canToggle) return null;
  return (
    <div className="more-bar">
      <span className="muted" aria-live="polite">Showing {lim.shown.length} of {lim.total}</span>
      <button type="button" className="btn btn-ghost" aria-expanded={lim.expanded} aria-controls={controls} onClick={lim.toggle}>
        {lim.expanded ? 'Show less' : `Show ${lim.hidden} more`}
      </button>
    </div>
  );
}
