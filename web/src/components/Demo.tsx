import { useRef, useState } from 'react';
import { type Direction, type Snapshot, getHistory, getJunction, postCommand, postEvent, putController } from '../api';
import { pauseAuto } from '../autoPause';
import { type Row, auditStats, matrixRows, pick, stressRows } from '../metrics';
import { metricsStore } from '../metricsStore';
import { arrivalEvent } from '../sim';
import { ActionButton } from './ActionButton';
import { RowList } from './Matrix';
import { runStress } from './StressTest';
import type { Act } from './useNotices';

const nsGreen = (s: Snapshot) => s.actualState.startsWith('NS');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Result {
  title: string;
  rows: Row[];
  windowS: number;
}

/** Wait until the polled snapshot satisfies done(), or give up after timeoutMs. */
async function waitFor(done: (s: Snapshot) => boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const s = metricsStore.latest();
    if (s && done(s)) return;
    await sleep(400);
  }
}

type Win = ReturnType<typeof metricsStore.window>;

/** Close a measuring window and turn it into result rows, using the same pure functions as the live matrix. */
async function finish(w: Win, junction: string, title: string, ids: string[], extra: Row[] = []): Promise<Result> {
  await sleep(1200); // let the last poll land
  let audit = null;
  try { audit = auditStats((await getHistory(junction, { limit: 200 })).items, w.since); } catch { /* rows fall back to samples only */ }
  const elapsed = metricsStore.serverNow() - w.since;
  const rows = [...pick(matrixRows({ acc: w.meter.acc, audit, tally: w.meter.tally, elapsedMs: elapsed }), ids), ...extra];
  w.stop();
  return { title, rows, windowS: Math.round(elapsed / 1000) };
}

/** Four one-click scenarios built from the same API calls as the sections below, each ending in a measured result. */
export function Demo({ snap, act }: { snap: Snapshot; act: Act }) {
  const j = snap.id;
  const [result, setResult] = useState<Result | null>(null);
  const [measuring, setMeasuring] = useState<string | null>(null);
  const failWin = useRef<Win | null>(null);

  const scenario = (title: string, body: () => Promise<Result>) =>
    act(`Demo: ${title}`, async () => {
      setMeasuring(title);
      try { setResult(await body()); return 'Finished, measured result shown in the demo strip'; } finally { setMeasuring(null); }
    });

  const normal = async () => {
    const w = metricsStore.window();
    await putController(j, 'AUTO_ACK');
    for (const [t, d] of [['TRUCK', 'EAST'], ['FORKLIFT', 'EAST'], ['EMPLOYEE_VEHICLE', 'WEST'], ['TRUCK', 'NORTH']] as const) await postEvent(arrivalEvent(j, t, d));
    await sleep(3000);
    await waitFor((s) => s.activeVehicles.length === 0, 60000);
    return finish(w, j, 'Normal traffic', ['sequence', 'conflict', 'throughput', 'fairness']);
  };

  const emergency = async () => {
    const w = metricsStore.window();
    const resume = pauseAuto();
    try {
      const dir: Direction = nsGreen(snap) ? 'EAST' : 'NORTH';
      await postEvent(arrivalEvent(j, 'EMERGENCY', dir));
      let greenAt = 0;
      await waitFor((s) => {
        if (s.mode === 'EMERGENCY' && s.actualSignals[dir] === 'GREEN') greenAt ||= Date.now();
        return greenAt > 0 && Date.now() - greenAt > 4000; // hold it visibly for a few seconds
      }, 45000);
    } finally { resume(); }
    return finish(w, j, 'Emergency preemption', ['emergency', 'sequence', 'conflict']);
  };

  const breakIt = async () => {
    failWin.current?.stop();
    failWin.current = metricsStore.window();
    await putController(j, 'ALWAYS_NACK');
    await postCommand(j, { command: 'MANUAL_GREEN_REQUEST', phase: nsGreen(snap) ? 'EW' : 'NS' });
    await waitFor((s) => s.mode === 'DEGRADED', 10000);
    return 'Controller set to ALWAYS_NACK and a lamp change requested';
  };

  const recover = async () => {
    const w = failWin.current ?? metricsStore.window();
    failWin.current = null;
    await putController(j, 'AUTO_ACK');
    // The junction refuses to return until the controller has acknowledged a fail-safe all red again.
    for (let i = 0; i < 40 && (await getJunction(j)).controllerStatus !== 'ONLINE'; i++) await sleep(500);
    await postCommand(j, { command: 'RETURN_TO_AUTOMATIC' });
    await waitFor((s) => s.mode === 'AUTOMATIC' && !s.pendingCommand, 20000);
    return finish(w, j, 'Controller failure and recovery', ['failsafe', 'conflict']);
  };

  const stress = async () => {
    const w = metricsStore.window();
    const out = await runStress(j);
    return finish(w, j, 'Concurrent stress test', ['conflict', 'queue'], stressRows(out));
  };

  return (
    <section className="demo" aria-labelledby="demo-h">
      <h2 id="demo-h">Guided demo <span className="muted">four one-click scenarios, each ends with measured results</span></h2>
      <ol className="demo-grid">
        <li>
          <h3>Normal traffic</h3>
          <p className="hint">Watch: queues fill, the light waits its 10 s minimum green, then goes yellow (5 s), all red (2 s), and the busier side gets green. Vehicles leave on their own when green (see section 3).</p>
          <ActionButton variant="primary" onAction={scenario('Normal traffic', normal)}>Run scenario</ActionButton>
        </li>
        <li>
          <h3>Emergency preemption</h3>
          <p className="hint">Watch: mode turns EMERGENCY and the emergency side gets green after a safe yellow and all red. Automatic departures are paused until it has been green for 4 s, then resume and clear it.</p>
          <ActionButton variant="danger" onAction={scenario('Emergency preemption', emergency)}>Run scenario</ActionButton>
        </li>
        <li>
          <h3>Controller failure, then recovery</h3>
          <p className="hint">Watch: the controller refuses, the mode becomes DEGRADED and lamps go all red. Break it first, then Recover fixes the controller, waits for ONLINE, returns to automatic and shows the result.</p>
          <div className="row">
            <ActionButton onAction={act('Demo: break controller', breakIt)}>Break it</ActionButton>
            <ActionButton onAction={scenario('Controller failure and recovery', recover)}>Recover</ActionButton>
          </div>
        </li>
        <li>
          <h3>Stress test</h3>
          <p className="hint">Watch: five conflicting requests hit at once and every one gets a safe, explained outcome. Details also appear in section 6.</p>
          <ActionButton onAction={scenario('Concurrent stress test', stress)}>Run scenario</ActionButton>
        </li>
      </ol>
      {measuring && <p role="status" className="tag tag-warn">Measuring: {measuring}. Results appear here when it finishes.</p>}
      {result && !measuring && (
        <div className="demo-result" aria-live="polite">
          <h3>Result: {result.title} <span className="muted">measured over {result.windowS} s</span></h3>
          <RowList rows={result.rows} label={`Result of ${result.title}`} />
        </div>
      )}
    </section>
  );
}
