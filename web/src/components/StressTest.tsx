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
export async function runStress(junctionId: string): Promise<StressOutcome[]> {
  const truck = arrivalEvent(junctionId, 'TRUCK', 'NORTH');
  const early = clearedEvent(junctionId, `LATE${Date.now().toString(36)}`, 'FORKLIFT');
  early.sequence_no = 1;
  const emergency = arrivalEvent(junctionId, 'EMERGENCY', 'EAST');
  // All five start in the same tick; Promise.all waits for every outcome.
  const out = await Promise.all([
    settle('1. Truck arrives (NORTH)', sendEvent(truck), truck.event_id),
    settle('2. Duplicate of request 1 (same event id)', sendEvent(truck), truck.event_id),
    settle('3. CLEARED seq 1 before any arrival (other vehicle)', sendEvent(early), early.event_id),
    settle('4. Emergency arrives (EAST, other axis)', sendEvent(emergency), emergency.event_id),
    settle('5. Manual green request (NS)', sendCommand(junctionId, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'stress-test' })),
  ]);
  metricsStore.idem('duplicate', out[1].code);
  setStress(out);
  return out;
}

export function StressTest({ junctionId, onChanged }: { junctionId: string; onChanged: () => void }) {
  const results = useStress();
  const run = async () => {
    await runStress(junctionId);
    onChanged();
  };

  return (
    <Section n={6} id="stress" title="Stress test" desc="Fires five conflicting requests at the same instant. Conflicts and ignored duplicates are expected, safe outcomes.">
      <ol className="plain">
        <li>A truck arrives from the north.</li>
        <li>The exact same event again (duplicate).</li>
        <li>A clear for a vehicle that never arrived.</li>
        <li>An emergency arrives from the east.</li>
        <li>A manual green request for North/South.</li>
      </ol>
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
