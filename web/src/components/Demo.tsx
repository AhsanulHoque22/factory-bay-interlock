import { type Snapshot, getJunction, postCommand, postEvent, putController } from '../api';
import { arrivalEvent } from '../sim';
import { ActionButton } from './ActionButton';
import type { Act } from './useNotices';

const nsGreen = (s: Snapshot) => s.actualState.startsWith('NS');

/** Four one-click scenarios built from the same API calls as the sections below. */
export function Demo({ snap, act }: { snap: Snapshot; act: Act }) {
  const j = snap.id;
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  return (
    <section className="demo" aria-labelledby="demo-h">
      <h2 id="demo-h">Guided demo <span className="muted">four one-click scenarios</span></h2>
      <ol className="demo-grid">
        <li>
          <h3>Normal traffic</h3>
          <p className="hint">Watch: queues fill, the light waits its 10 s minimum green, then goes yellow (5 s), all red (2 s), and the busier side gets green.</p>
          <ActionButton variant="primary" onAction={act('Demo: normal traffic', async () => {
            await putController(j, 'AUTO_ACK');
            for (const [t, d] of [['TRUCK', 'EAST'], ['FORKLIFT', 'EAST'], ['EMPLOYEE_VEHICLE', 'WEST'], ['TRUCK', 'NORTH']] as const) await postEvent(arrivalEvent(j, t, d));
            return 'Four vehicles queued';
          })}>Run scenario</ActionButton>
        </li>
        <li>
          <h3>Emergency preemption</h3>
          <p className="hint">Watch: mode turns EMERGENCY and the emergency side gets green after a safe yellow and all red. Press Clear on it in section 3 to release.</p>
          <ActionButton variant="danger" onAction={act('Demo: emergency', async () => {
            const e = arrivalEvent(j, 'EMERGENCY', nsGreen(snap) ? 'EAST' : 'NORTH');
            return `${e.vehicle_id}: ${(await postEvent(e)).status}`;
          })}>Run scenario</ActionButton>
        </li>
        <li>
          <h3>Controller failure, then recovery</h3>
          <p className="hint">Watch: the controller refuses, the mode becomes DEGRADED and lamps go all red. Then Recover fixes the controller, waits for it to report ONLINE, and returns to automatic.</p>
          <div className="row">
            <ActionButton onAction={act('Demo: break controller', async () => {
              await putController(j, 'ALWAYS_NACK');
              await postCommand(j, { command: 'MANUAL_GREEN_REQUEST', phase: nsGreen(snap) ? 'EW' : 'NS' });
              return 'Controller set to ALWAYS_NACK and a lamp change requested';
            })}>Break it</ActionButton>
            <ActionButton onAction={act('Demo: recover', async () => {
              await putController(j, 'AUTO_ACK');
              // The junction refuses to return until the controller has acknowledged a fail-safe all red again.
              for (let i = 0; i < 40 && (await getJunction(j)).controllerStatus !== 'ONLINE'; i++) await new Promise((r) => setTimeout(r, 500));
              const r = await postCommand(j, { command: 'RETURN_TO_AUTOMATIC' });
              return `Recovering, mode ${r.mode}`;
            })}>Recover</ActionButton>
          </div>
        </li>
        <li>
          <h3>Stress test</h3>
          <p className="hint">Watch: five conflicting requests hit at once and every one gets a safe, explained outcome.</p>
          <button type="button" className="btn btn-ghost" onClick={() => { jump('stress'); document.getElementById('stress-run')?.click(); }}>Run scenario</button>
        </li>
      </ol>
    </section>
  );
}
