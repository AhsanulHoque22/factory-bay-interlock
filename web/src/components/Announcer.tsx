import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from '../api';
import { explainReason } from '../explain';

/**
 * Screen reader announcements for mode changes. Normal changes are polite;
 * DEGRADED and EMERGENCY interrupt (assertive). The first value is not announced.
 */
export function ModeAnnouncer({ snap }: { snap: Snapshot }) {
  const [polite, setPolite] = useState('');
  const [assertive, setAssertive] = useState('');
  const prev = useRef<{ id: string; mode: string } | null>(null);

  useEffect(() => {
    const before = prev.current;
    prev.current = { id: snap.id, mode: snap.mode };
    if (!before || before.id !== snap.id || before.mode === snap.mode) return;
    if (snap.mode === 'DEGRADED') setAssertive(`${snap.name} is degraded. ${explainReason(snap.modeReason ?? '')}`);
    else if (snap.mode === 'EMERGENCY') setAssertive(`${snap.name}: emergency vehicle preemption active.`);
    else setPolite(`${snap.name} mode is now ${snap.mode.toLowerCase()}.`);
  }, [snap.id, snap.name, snap.mode, snap.modeReason]);

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{polite}</div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">{assertive}</div>
    </>
  );
}
