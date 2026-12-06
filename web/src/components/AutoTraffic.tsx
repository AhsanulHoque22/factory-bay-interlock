import { useEffect, useRef, useState } from 'react';
import { type Direction, type Snapshot, postEvent } from '../api';
import { clearedEvent, pickDepartures } from '../sim';
import { heldVehicles, useAutoPaused } from '../autoPause';
import { Endpoint } from './ui';

const SPEEDS = [
  { id: 'slow', label: 'Slow, one vehicle every 3 s', ms: 3000 },
  { id: 'normal', label: 'Normal, one vehicle every 1.5 s', ms: 1500 },
  { id: 'fast', label: 'Fast, one vehicle every 0.7 s', ms: 700 },
] as const;
const KEY = 'bay.autoTraffic';

/** The scratch junctions of the evaluation suite are managed by the tests, never by this. */
const isScratch = (id: string) => /^QA\d+$/.test(id);

export function AutoTraffic({ snap }: { snap: Snapshot }) {
  const [on, setOn] = useState(() => localStorage.getItem(KEY + '.on') !== 'false');
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]['id']>(() => (localStorage.getItem(KEY + '.speed') as 'normal') || 'normal');
  const [left, setLeft] = useState(0);
  const latest = useRef(snap);
  latest.current = snap;
  const last = useRef<Partial<Record<Direction, number>>>({});
  const inFlight = useRef(new Set<string>());
  const headway = SPEEDS.find((s) => s.id === speed)?.ms ?? 1500;
  const paused = useAutoPaused();
  const resumeAt = useRef(0);
  const active = on && !isScratch(snap.id);

  useEffect(() => {
    localStorage.setItem(KEY + '.on', String(on));
    localStorage.setItem(KEY + '.speed', speed);
  }, [on, speed]);

  useEffect(() => {
    if (!active) return;
    // Back from a hidden tab the snapshot is stale: wait for a fresh poll so nothing leaves on an old lamp.
    const wake = () => { if (!document.hidden) resumeAt.current = Date.now() + 2000; };
    document.addEventListener('visibilitychange', wake);
    const t = setInterval(() => {
      if (document.hidden || Date.now() < resumeAt.current) return;
      const s = latest.current;
      for (const v of pickDepartures(s, last.current, Date.now(), headway, new Set([...inFlight.current, ...heldVehicles]))) {
        last.current[v.direction] = Date.now();
        inFlight.current.add(v.vehicleId);
        postEvent(clearedEvent(s.id, v.vehicleId, v.vehicleType))
          .then(() => setLeft((n) => n + 1))
          .catch(() => undefined) // a failed clear is simply retried on a later tick
          .finally(() => setTimeout(() => inFlight.current.delete(v.vehicleId), 1500)); // until the next poll shows it gone
      }
    }, 250);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [active, headway]);

  return (
    <div className="auto-traffic">
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
        Vehicles drive through by themselves when their light is green
      </label>
      <label>
        Traffic speed
        <select value={speed} onChange={(e) => setSpeed(e.target.value as 'normal')} disabled={!on}>
          {SPEEDS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
      </label>
      {paused && on && <p role="status" className="tag tag-warn">A guided demo is holding back its own vehicles so you can see the effect. Vehicles you add still leave on green.</p>}
      <p className="muted small">
        Add as many vehicles as you like. While a direction shows a real GREEN lamp, one vehicle per approach leaves at the chosen speed
        (emergencies first, then the longest waiting), exactly as a road sensor would report it. Nothing leaves on yellow or red, or while the junction is DEGRADED, so the backend decides who is served and when.
        {on ? <> Left so far this session: <strong>{left}</strong>.</> : null} <Endpoint>POST /api/telemetry/events (VEHICLE_CLEARED)</Endpoint>
      </p>
    </div>
  );
}
