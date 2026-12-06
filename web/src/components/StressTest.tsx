import { useState } from 'react';
import { type RawResponse, codeOf, sendCommand, sendEvent, toApiError } from '../api';
import { metricsStore } from '../metricsStore';
import type { StressOutcome } from '../metrics';
import { setStress, useStress } from '../stressStore';
import { explain } from '../explain';
import { arrivalEvent, clearedEvent } from '../sim';
import { ActionButton } from './ActionButton';
import { Endpoint, Section } from './ui';

async function settle(name: string, p: Promise<RawResponse>, eventId?: string): Promise<StressOutcome> {
  try {
    const r = await p;
    return { name, status: r.status, code: codeOf(r), eventId };
  } catch (e) {
    return { name, status: 0, code: toApiError(e).code, eventId };
  }
}

/** Five conflicting requests in the same tick. Shared by the stress section and the guided demo. */
export async function runStress(junctionId: string, onStep?: (index: number, outcome: StressOutcome) => void): Promise<StressOutcome[]> {
  const truck = arrivalEvent(junctionId, 'TRUCK', 'NORTH');
  const early = clearedEvent(junctionId, `LATE${Date.now().toString(36)}`, 'FORKLIFT');
  early.sequence_no = 1;
  const emergency = arrivalEvent(junctionId, 'EMERGENCY', 'EAST');
  // All five start in the same tick; Promise.all waits for every outcome.
  const track = (i: number, p: Promise<StressOutcome>) => p.then((o) => { onStep?.(i, o); return o; });
  const out = await Promise.all([
    track(0, settle('1. Truck arrives (NORTH)', sendEvent(truck), truck.event_id)),
    track(1, settle('2. Duplicate of request 1 (same event id)', sendEvent(truck), truck.event_id)),
    track(2, settle('3. CLEARED seq 1 before any arrival (other vehicle)', sendEvent(early), early.event_id)),
    track(3, settle('4. Emergency arrives (EAST, other axis)', sendEvent(emergency), emergency.event_id)),
    track(4, settle('5. Manual green request (NS)', sendCommand(junctionId, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'stress-test' }))),
  ]);
  metricsStore.idem('duplicate', out[1].code);
  setStress(out);
  return out;
}

const STEPS = [
  'A truck arrives from the north.',
  'The exact same event again (duplicate).',
  'A clear for a vehicle that never arrived.',
  'An emergency arrives from the east.',
  'A manual green request for North/South.',
];

function StepMark({ state }: { state: 'idle' | 'wait' | 'done' | 'bad' }) {
  return (
    <svg className="step-mark" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      {state === 'done' && <><circle cx="12" cy="12" r="11" fill="currentColor" /><path d="M6.5 12.5l3.5 3.5 7.5-8" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></>}
      {state === 'bad' && <><circle cx="12" cy="12" r="11" fill="currentColor" /><path d="M8 8l8 8M16 8l-8 8" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" /></>}
      {state === 'wait' && <circle className="step-spin" cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="3" strokeDasharray="30 60" />}
      {state === 'idle' && <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />}
    </svg>
  );
}

export function StressTest({ junctionId, onChanged }: { junctionId: string; onChanged: () => void }) {
  const results = useStress();
  const [steps, setSteps] = useState<Array<StressOutcome | null>>([]);
  const [running, setRunning] = useState(false);
  const run = async () => {
    setSteps([null, null, null, null, null]);
    setRunning(true);
    try {
      await runStress(junctionId, (i, o) => setSteps((prev) => prev.map((x, k) => (k === i ? o : x))));
    } finally {
      setRunning(false);
    }
    onChanged();
  };
  const done = steps.filter(Boolean).length;

  return (
    <Section n={2} id="stress" title="Stress test" desc="Fires five conflicting requests at the same instant. Conflicts and ignored duplicates are expected, safe outcomes.">
      <ol className="steps" aria-live="polite">
        {STEPS.map((text, i) => {
          const o = steps[i] ?? null;
          const state = o ? (o.status >= 500 || o.status === 0 ? 'bad' : 'done') : running ? 'wait' : 'idle';
          return (
            <li key={text} className={`step step-${state}`}>
              <StepMark state={state} />
              <span className="step-text">{text}</span>
              {o && <span className="step-res"><span className={`tag ${o.status >= 200 && o.status < 300 ? 'tag-ok' : o.status >= 500 || o.status === 0 ? 'tag-err' : 'tag-warn'}`}>{o.status || 'NETWORK'}</span> <code>{o.code}</code></span>}
              {state === 'done' && <span className="step-state">Cleared</span>}
              {state === 'bad' && <span className="step-state">Failed</span>}
            </li>
          );
        })}
      </ol>
      {(running || done > 0) && <p className="hint" role="status">{done} of 5 cleared{running ? ', waiting for the rest' : ''}.</p>}
      <p className="hint">Sent together with Promise.all to <Endpoint>POST /api/telemetry/events</Endpoint> and <Endpoint>{`POST /api/junctions/${junctionId}/commands`}</Endpoint></p>
      <div><ActionButton id="stress-run" variant="primary" onAction={run}>Run concurrent stress test</ActionButton></div>
      {results && (
        <div className="table-wrap" aria-live="polite">
          <table>
            <caption className="sr-only">Stress test outcomes</caption>
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">HTTP</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r) => {
                const ok = r.status >= 200 && r.status < 300;
                return (
                  <tr key={r.name}>
                    <td>{r.name}</td>
                    <td><span className={`tag ${ok ? 'tag-ok' : r.status >= 500 || r.status === 0 ? 'tag-err' : 'tag-warn'}`}>{r.status || 'NETWORK'}</span></td>
                    <td>
                      <code>{r.code}</code>
                      {explain(r.code) && <div className="muted">{explain(r.code)}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
