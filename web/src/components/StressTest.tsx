import { useState } from 'react';
import { type RawResponse, codeOf, sendCommand, sendEvent, toApiError } from '../api';
import { explain } from '../explain';
import { arrivalEvent, clearedEvent } from '../sim';
import { ActionButton } from './ActionButton';
import { Endpoint, Section } from './ui';

interface Result {
  name: string;
  status: number;
  code: string;
}

async function settle(name: string, p: Promise<RawResponse>): Promise<Result> {
  try {
    const r = await p;
    return { name, status: r.status, code: codeOf(r) };
  } catch (e) {
    return { name, status: 0, code: toApiError(e).code };
  }
}

export function StressTest({ junctionId, onChanged }: { junctionId: string; onChanged: () => void }) {
  const [results, setResults] = useState<Result[] | null>(null);

  const run = async () => {
    const truck = arrivalEvent(junctionId, 'TRUCK', 'NORTH');
    const early = clearedEvent(junctionId, `LATE${Date.now().toString(36)}`, 'FORKLIFT');
    early.sequence_no = 1;
    const emergency = arrivalEvent(junctionId, 'EMERGENCY', 'EAST');
    // All five start in the same tick; Promise.all waits for every outcome.
    const out = await Promise.all([
      settle('1. Truck arrives (NORTH)', sendEvent(truck)),
      settle('2. Duplicate of request 1 (same event id)', sendEvent(truck)),
      settle('3. CLEARED seq 1 before any arrival (other vehicle)', sendEvent(early)),
      settle('4. Emergency arrives (EAST, other axis)', sendEvent(emergency)),
      settle('5. Manual green request (NS)', sendCommand(junctionId, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'stress-test' })),
    ]);
    setResults(out);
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
