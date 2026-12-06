import { useState } from 'react';

const KEY = 'bay.legend.seen';
const seen = () => {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
};

/** Open on the first visit, collapsed afterwards. */
export function Legend() {
  const [open, setOpen] = useState(() => !seen());
  return (
    <details className="legend" open={open} onToggle={(e) => {
      setOpen(e.currentTarget.open);
      try { if (!e.currentTarget.open) localStorage.setItem(KEY, '1'); } catch { /* storage may be blocked */ }
    }}>
      <summary>What am I looking at?</summary>
      <ol>
        <li><strong>Desired vs actual lamp.</strong> Desired is what the server commanded. Actual is what the controller confirmed it is really showing. They differ while a command is in flight or after a fault.</li>
        <li><strong>Queues.</strong> Vehicles waiting per direction. Priority is EMERGENCY, then TRUCK, then FORKLIFT, then EMPLOYEE_VEHICLE. The side with the higher score gets the next green.</li>
        <li><strong>Modes.</strong> AUTOMATIC: the scheduler decides. MANUAL: an operator holds a green for a limited time. EMERGENCY: an emergency vehicle has priority. DEGRADED: a controller fault forced a safe all-red fallback.</li>
        <li><strong>Controller status.</strong> ONLINE answers commands (ACK). A refusal is NACK. OFFLINE is silence. Two failures in a row or a timeout push the junction to DEGRADED.</li>
        <li><strong>How a light change works.</strong> New side goes green, the old side turns yellow for 5 s, then all red for 2 s, and only then does the other side go green. Each step waits for the controller to confirm.</li>
      </ol>
      <p className="hint">Section 8 holds 14 ready-made backend tests (input validation, idempotency, ordering, safety, timing, priority, locking, fault handling, latency under 250 ms p95, audit, health). Each has its pass rule on its card.</p>
    </details>
  );
}
