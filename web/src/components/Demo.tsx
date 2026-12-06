import { useEffect, useRef, useState } from 'react';
import { type Direction, type JunctionCommand, type Snapshot, closeJunction, codeOf, createJunction, getHistory, getJunction, postCommand, postEvent, putController, send } from '../api';
import { holdVehicle, pauseAuto } from '../autoPause';
import { type Row, auditStats, matrixRows, pick, stressRows } from '../metrics';
import { metricsStore } from '../metricsStore';
import { arrivalEvent as makeArrival, clearedEvent, duplicateOf, staleOf } from '../sim';
import { ActionButton } from './ActionButton';
import { RowList } from './Matrix';
import { runStress } from './StressTest';
import type { Act } from './useNotices';

/** A demo's own vehicles: held back while a demo runs so its effect stays visible (other vehicles are not). */
const arrivalEvent: typeof makeArrival = (...a) => { const e = makeArrival(...a); holdVehicle(e.vehicle_id); return e; };
const nsGreen = (s: Snapshot) => s.actualState.startsWith('NS');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Phase = 'idle' | 'running' | 'started' | 'done';
interface CardState { phase: Phase; title?: string; step?: string; startedAt?: number; pass?: number; fail?: number; waiting?: number }
type Step = (text: string) => void;
interface Def { id: string; group: string; title: string; req: string; hint: string; time: string; variant?: 'primary' | 'danger'; run: (step: Step) => Promise<Result> }

const mk = (id: string, criterion: string, measured: string, target: string, ok: boolean | null): Row =>
  ({ id, criterion, measured, target, status: ok === null ? 'WAITING' : ok ? 'PASS' : 'FAIL' });
const errCode = (e: unknown) => (e as { code?: string }).code ?? 'ERROR';
const tryCmd = async (j: string, c: JunctionCommand) => { try { await postCommand(j, c); return 'accepted'; } catch (e) { return errCode(e); } };
const p95 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))]! : 0);
const bothGreen = (g: Snapshot['actualSignals']) => (g.NORTH === 'GREEN' || g.SOUTH === 'GREEN') && (g.EAST === 'GREEN' || g.WEST === 'GREEN');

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

/** Waits for the controller to confirm a fail-safe all red again, then asks to return to automatic. */
async function recoverJunction(j: string) {
  await putController(j, 'AUTO_ACK');
  for (let i = 0; i < 40 && (await getJunction(j)).controllerStatus !== 'ONLINE'; i++) await sleep(500);
  await postCommand(j, { command: 'RETURN_TO_AUTOMATIC' });
  await waitFor((s) => s.mode === 'AUTOMATIC' && !s.pendingCommand, 20000);
}
const resetToAuto = async (j: string) => {
  await putController(j, 'AUTO_ACK');
  await tryCmd(j, { command: 'RETURN_TO_AUTOMATIC' });
  await waitFor((s) => s.mode === 'AUTOMATIC' && !s.pendingCommand, 15000);
  if (metricsStore.latest()?.mode !== 'AUTOMATIC') await recoverJunction(j); // it was DEGRADED: do the full recovery
};
/** Request a manual green for a side that is NOT currently green and wait until the lamps really start changing. */
async function startChange(j: string, command: Omit<JunctionCommand, 'command' | 'phase'>, wait = true) {
  const from = (await getJunction(j)).actualState;
  const phase: 'NS' | 'EW' = from.startsWith('NS') ? 'EW' : 'NS';
  const code = await tryCmd(j, { command: 'MANUAL_GREEN_REQUEST', phase, ...command });
  if (code !== 'accepted' || !wait) return { phase, code, started: false };
  await waitFor((s) => s.actualState !== from, 8000);
  return { phase, code, started: metricsStore.latest()?.actualState !== from };
}

function Badge({ st, now }: { st?: CardState; now: number }) {
  const phase = st?.phase ?? 'idle';
  if (phase === 'running') return <p className="demo-badge is-running"><span className="dot" aria-hidden="true" />Running: {st?.step} <span aria-hidden="true">({Math.round((now - (st?.startedAt ?? now)) / 1000)} s)</span></p>;
  if (phase === 'started') return <p className="demo-badge is-running"><span className="dot" aria-hidden="true" />Started: the controller is broken, now press Recover</p>;
  if (phase === 'done') {
    const total = (st?.pass ?? 0) + (st?.fail ?? 0) + (st?.waiting ?? 0);
    return <p className={`demo-badge ${st?.fail ? 'is-fail' : 'is-pass'}`}>Finished: {st?.pass} of {total} checks passed{st?.fail ? `, ${st.fail} failed` : ''}. </p>;
  }
  return <p className="demo-badge">Not started</p>;
}

/** One-click scenarios, one per thing the assignment asks us to be careful about, each ending in a measured result. */
export function Demo({ snap, act }: { snap: Snapshot; act: Act }) {
  const j = snap.id;
  const [result, setResult] = useState<Result | null>(null);
  const [cards, setCards] = useState<Record<string, CardState>>({});
  const [now, setNow] = useState(Date.now());
  const failWin = useRef<Win | null>(null);
  const opened = useRef<Win[]>([]);
  const win = () => { const w = metricsStore.window(); opened.current.push(w); return w; };
  const [lastId, setLastId] = useState<string | null>(null);
  const busy = Object.values(cards).some((c) => c.phase === 'running' || c.phase === 'started');
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [busy]);

  const patch = (id: string, c: Partial<CardState>) => setCards((cs) => ({ ...cs, [id]: { ...(cs[id] ?? { phase: 'idle' as Phase }), ...c } }));
  const done = (id: string, title: string, r: Result) => {
    setResult(r); setLastId(id);
    patch(id, { phase: 'done', title, pass: r.rows.filter((x) => x.status === 'PASS').length, fail: r.rows.filter((x) => x.status === 'FAIL').length, waiting: r.rows.filter((x) => x.status === 'WAITING').length });
  };
  const runDef = (d: Def) => act(`Demo: ${d.title}`, async () => {
    setNow(Date.now());
    patch(d.id, { phase: 'running', title: d.title, startedAt: Date.now(), step: 'Starting' });
    try { done(d.id, d.title, await d.run((s) => patch(d.id, { step: s }))); return 'Finished, measured result shown below the demo cards'; }
    catch (e) { patch(d.id, { phase: 'idle' }); throw e; }
    finally { opened.current.forEach((w) => w.stop()); opened.current = []; }
  });


  const defs: Def[] = [
    { id: 'normal', group: 'Scheduling', title: 'Normal traffic', req: 'Deterministic scheduling with queue size, vehicle priority, wait time (3B)',
      hint: 'Queues fill, the light waits its 10 s minimum green, then goes yellow (5 s), all red (2 s) and the busier side gets green.', time: 'about 40 s', variant: 'primary',
      run: async (step) => {
        const w = win();
        step('Setting the controller healthy'); await putController(j, 'AUTO_ACK');
        step('Sending 4 vehicles');
        for (const [t, d] of [['TRUCK', 'EAST'], ['FORKLIFT', 'EAST'], ['EMPLOYEE_VEHICLE', 'WEST'], ['TRUCK', 'NORTH']] as const) await postEvent(arrivalEvent(j, t, d));
        await sleep(3000);
        step('Waiting for them to drive through (up to 60 s)'); await waitFor((s) => s.activeVehicles.length === 0, 60000);
        step('Measuring'); return finish(w, j, 'Normal traffic', ['sequence', 'conflict', 'throughput', 'fairness']);
      } },
    { id: 'starve', group: 'Scheduling', title: 'Starvation protection', req: 'Starvation protection in the scoring formula (3B)',
      hint: 'North/South is kept busy on purpose while one lone vehicle waits on West. The 60 s cap must still give it a green.', time: 'about 80 s',
      run: async (step) => {
        const w = win();
        const resume = pauseAuto();
        let served = false; let waited = 0;
        try {
          step('Making North/South busy');
          for (let i = 0; i < 3; i++) await postEvent(arrivalEvent(j, 'TRUCK', 'NORTH'));
          await waitFor((s) => s.actualState === 'NS_GREEN', 30000);
          if (metricsStore.latest()?.actualState !== 'NS_GREEN') throw new Error('North/South never became green, so the test cannot start. Try again.');
          step('A lone vehicle arrives on West');
          const lone = arrivalEvent(j, 'EMPLOYEE_VEHICLE', 'WEST'); await postEvent(lone);
          const t0 = Date.now(); let last = 0;
          step('Keeping North busy while it waits (up to 100 s)');
          while (Date.now() - t0 < 100000) {
            const s = metricsStore.latest();
            if (s && s.actualSignals.WEST === 'GREEN' && s.activeVehicles.some((v) => v.vehicleId === lone.vehicle_id)) {
              await postEvent(clearedEvent(j, lone.vehicle_id, 'EMPLOYEE_VEHICLE')); served = true; waited = (Date.now() - t0) / 1000; break;
            }
            if (Date.now() - last > 3000 && (s?.queues.NORTH ?? 0) < 40) { last = Date.now(); await postEvent(arrivalEvent(j, 'TRUCK', 'NORTH')); }
            await sleep(500);
          }
        } finally { resume(); }
        step('Measuring');
        return finish(w, j, 'Starvation protection', ['conflict', 'fairness'],
          [mk('lone', 'Lone vehicle on a busy junction is served', served ? `served after ${waited.toFixed(0)} s` : 'not served within 100 s', 'within 60 s cap plus 17 s of safety steps', served && waited <= 77)]);
      } },
    { id: 'emergency', group: 'Scheduling', title: 'Emergency preemption', req: 'Emergency goes through yellow, all red, green for its direction (3C)',
      hint: 'Mode turns EMERGENCY and the emergency side gets green after a safe yellow and all red. Departures pause until it has been green for 4 s.', time: 'about 20 s', variant: 'danger',
      run: async (step) => {
        const w = win();
        const resume = pauseAuto();
        try {
          const dir: Direction = nsGreen(snap) ? 'EAST' : 'NORTH';
          step(`Emergency vehicle arrives on ${dir}`); await postEvent(arrivalEvent(j, 'EMERGENCY', dir));
          let greenAt = 0;
          step('Waiting for its green');
          await waitFor((s) => { if (s.mode === 'EMERGENCY' && s.actualSignals[dir] === 'GREEN') greenAt ||= Date.now(); return greenAt > 0 && Date.now() - greenAt > 4000; }, 45000);
        } finally { resume(); }
        step('Measuring'); return finish(w, j, 'Emergency preemption', ['emergency', 'sequence', 'conflict']);
      } },
    { id: 'idem', group: 'Telemetry ingestion', title: 'Duplicate and out-of-order events', req: 'Idempotent ingestion: dedupe by event_id, safe out-of-order, queues never below 0 (3A)',
      hint: 'Sends one arrival, replays it 4 times, sends an older sequence number, and clears a vehicle that never arrived.', time: 'about 5 s',
      run: async (step) => {
        const w = win(); const resume = pauseAuto();
        let first = '', stale = '', ghost = ''; let dups = 0;
        try {
          const e = arrivalEvent(j, 'FORKLIFT', 'WEST');
          step('Sending one arrival'); first = (await postEvent(e)).status;
          step('Replaying the same event 4 times'); for (let i = 0; i < 4; i++) if ((await postEvent(duplicateOf(e))).status === 'DUPLICATE_IGNORED') dups++;
          step('Sending an older sequence number'); stale = (await postEvent(staleOf(e))).status;
          step('Clearing a vehicle that never arrived'); ghost = (await postEvent(clearedEvent(j, `GHOST${Date.now() % 1e6}`, 'TRUCK'))).status;
          step('Clearing the real vehicle'); await postEvent(clearedEvent(j, e.vehicle_id, 'FORKLIFT'));
        } finally { resume(); }
        return finish(w, j, 'Duplicate and out-of-order events', ['queue'], [
          mk('first', 'First send is accepted', first, 'ENQUEUED', first === 'ENQUEUED'),
          mk('dups', 'Replays are ignored', `${dups} of 4 answered DUPLICATE_IGNORED`, '4 of 4', dups === 4),
          mk('stale', 'Older sequence number is ignored', stale, 'STALE_OUT_OF_ORDER_IGNORED', stale === 'STALE_OUT_OF_ORDER_IGNORED'),
          mk('ghost', 'Clear before arrival is remembered, queue stays at 0', ghost, 'CLEARED_BEFORE_ARRIVED_TOMBSTONED', ghost === 'CLEARED_BEFORE_ARRIVED_TOMBSTONED'),
        ]);
      } },
    { id: 'invalid', group: 'Telemetry ingestion', title: 'Bad input and raw state writes', req: 'Reject malformed payloads (3A) and no direct state writes (safety rule 3)',
      hint: 'Sends 7 malformed telemetry bodies and 3 attempts to write lamp states directly. Every one must be refused, none may crash the server.', time: 'about 3 s',
      run: async (step) => {
        const w = win();
        const before = Object.values((await getJunction(j)).queues).reduce((a, b) => a + b, 0);
        const v = () => ({ ...arrivalEvent(j, 'TRUCK', 'NORTH') });
        const bad: unknown[] = [{ event_id: 'x' }, { ...v(), event_type: 'VEHICLE_TELEPORTED' }, { ...v(), sequence_no: -1 }, { ...v(), vehicle_type: 'BICYCLE' }, { ...v(), direction: undefined }, { ...v(), vehicle_id: 'x'.repeat(10000) }, 'hello'];
        step('Sending 7 malformed telemetry bodies');
        let refused = 0; let five = 0;
        for (const b of bad) { const r = await send('POST', '/telemetry/events', b); if (r.status === 400) refused++; if (r.status >= 500) five++; }
        step('Trying to write lamp states directly');
        let raw = 0;
        for (const b of [{ command: 'MANUAL_GREEN_REQUEST', state: 'NS_GREEN' }, { command: 'MANUAL_GREEN_REQUEST', desired_state: 'EW_GREEN' }, { command: 'MANUAL_GREEN_REQUEST', signals: { NORTH: 'GREEN', EAST: 'GREEN' } }]) {
          const r = await send('POST', `/junctions/${j}/commands`, b); if (r.status === 400 && codeOf(r) === 'RAW_STATE_WRITE_REJECTED') raw++; if (r.status >= 500) five++;
        }
        const after = Object.values((await getJunction(j)).queues).reduce((a, b) => a + b, 0);
        return finish(w, j, 'Bad input and raw state writes', ['conflict'], [
          mk('bad', 'Malformed payloads are refused', `${refused} of ${bad.length} answered 400`, `${bad.length} of ${bad.length}`, refused === bad.length),
          mk('raw', 'Direct lamp-state writes are refused', `${raw} of 3 answered RAW_STATE_WRITE_REJECTED`, '3 of 3', raw === 3),
          mk('no5', 'The server never fails on bad input', `${five} server errors`, '0', five === 0),
          mk('q', 'Refused input changed nothing', `queue total ${before} before, ${after} after`, 'unchanged', before === after),
        ]);
      } },
    { id: 'manual', group: 'Manual override', title: 'Conflicting operators and emergency during manual', req: 'Policy for conflicting operator commands and an EMERGENCY during MANUAL (3C)',
      hint: 'Operator 1 takes a manual green, operator 2 asks for the other side, then an emergency arrives. The lease must block operator 2 and the emergency must win.', time: 'about 30 s',
      run: async (step) => {
        const w = win(); const resume = pauseAuto();
        let a1 = '', a2 = ''; let preempted = false; let back = false;
        try {
          step('Returning to automatic'); await resetToAuto(j);
          step('Operator 1 takes manual green for North/South'); a1 = await tryCmd(j, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'demo-op1', ttl_seconds: 60 });
          step('Operator 2 asks for East/West'); a2 = await tryCmd(j, { command: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'demo-op2', ttl_seconds: 60 });
          step('An emergency vehicle arrives on East'); const em = arrivalEvent(j, 'EMERGENCY', 'EAST'); await postEvent(em);
          await waitFor((s) => s.mode === 'EMERGENCY', 15000); preempted = metricsStore.latest()?.mode === 'EMERGENCY';
          step('Waiting for the emergency green'); await waitFor((s) => s.actualSignals.EAST === 'GREEN', 30000); await sleep(3000);
          step('Clearing the emergency'); await postEvent(clearedEvent(j, em.vehicle_id, 'EMERGENCY'));
          await waitFor((s) => s.mode === 'AUTOMATIC' && !s.pendingCommand, 30000); back = metricsStore.latest()?.mode === 'AUTOMATIC';
        } finally { resume(); await tryCmd(j, { command: 'RETURN_TO_AUTOMATIC', operator_id: 'demo-op1' }); }
        return finish(w, j, 'Conflicting operators and emergency during manual', ['sequence', 'conflict'], [
          mk('l1', 'Operator 1 gets the lease', a1, 'accepted', a1 === 'accepted'),
          mk('l2', 'Operator 2 is refused while the lease is held', a2 === 'LEASE_HELD' ? 'LEASE_HELD' : a2, 'LEASE_HELD', a2 === 'LEASE_HELD' ? true : a2 === 'accepted' ? null : false),
          mk('em', 'An emergency overrides the manual lease', preempted ? 'mode became EMERGENCY' : 'mode did not change', 'EMERGENCY', preempted),
          mk('back', 'Automatic mode resumes after the emergency', back ? 'AUTOMATIC' : 'not back in time', 'AUTOMATIC', back),
        ]);
      } },
    { id: 'expiry', group: 'Manual override', title: 'Manual override expires by itself', req: 'Manual override expiration policy (3C)',
      hint: 'An operator takes manual green with a 5 s lease and does nothing. The junction must return to automatic on its own.', time: 'about 15 s',
      run: async (step) => {
        const w = win();
        step('Returning to automatic'); await resetToAuto(j);
        step('Operator takes a 5 s manual lease'); const t0 = Date.now();
        const a = (await startChange(j, { operator_id: 'demo-expiry', ttl_seconds: 5 }, false)).code;
        await waitFor((s) => s.mode === 'MANUAL', 8000);
        step('Waiting for the lease to run out'); await waitFor((s) => s.mode === 'AUTOMATIC', 30000);
        const sec = (Date.now() - t0) / 1000; const ok = metricsStore.latest()?.mode === 'AUTOMATIC';
        let audited = false;
        try { audited = (await getHistory(j, { limit: 100 })).items.some((i) => i.eventType === 'MANUAL_EXPIRED' && i.createdAt >= w.since); } catch { /* shown as FAIL below */ }
        return finish(w, j, 'Manual override expires by itself', ['conflict'], [
          mk('g', 'Lease was granted', a, 'accepted', a === 'accepted'),
          mk('e', 'Junction returns to automatic without any command', ok ? `after ${sec.toFixed(0)} s` : 'did not return', 'about 5 s plus the light sequence', ok && sec < 25),
          mk('a', 'The expiry is in the audit log', audited ? 'MANUAL_EXPIRED recorded' : 'not found', 'MANUAL_EXPIRED', audited),
        ]);
      } },
    { id: 'slow', group: 'Controller and fail-safe', title: 'Controller too slow (timeout)', req: 'A command that times out enters DEGRADED / FAIL_SAFE (safety rule 4, delayed ACK)',
      hint: 'The controller answers after 4 s but the watchdog allows 3 s. The junction must fail safe to all red, then recover once the controller is healthy.', time: 'about 25 s',
      run: async (step) => {
        const w = win();
        let s1: Snapshot | null | undefined;
        try {
          step('Making the controller slow'); await resetToAuto(j); await putController(j, 'SLOW_ACK', 4000);
          step('Requesting a lamp change'); await startChange(j, { operator_id: 'demo-slow' }, false);
          step('Waiting for the 3 s watchdog'); await waitFor((s) => s.mode === 'DEGRADED', 12000);
          s1 = metricsStore.latest();
        } catch (e) { await putController(j, 'AUTO_ACK').catch(() => undefined); throw e; }
        const degraded = s1?.mode === 'DEGRADED'; const reason = degraded ? s1?.modeReason ?? 'none' : 'not degraded'; const red = degraded && s1?.desiredState === 'ALL_RED';
        step('Fixing the controller and recovering'); await recoverJunction(j);
        return finish(w, j, 'Controller too slow (timeout)', ['failsafe', 'conflict'], [
          mk('r', 'The timeout is detected', reason, 'ACK_TIMEOUT', reason === 'ACK_TIMEOUT'),
          mk('d', 'Desired state falls back to ALL_RED', red ? 'ALL_RED' : s1?.desiredState ?? 'unknown', 'ALL_RED', red),
        ]);
      } },
    { id: 'stress', group: 'Concurrency', title: 'Concurrent stress test', req: 'Events milliseconds apart must not corrupt the state machine (3D)',
      hint: 'Five conflicting requests hit at the same instant and every one must get a safe, explained answer.', time: 'about 5 s',
      run: async (step) => { const w = win(); step('Firing 5 requests at once'); const out = await runStress(j); return finish(w, j, 'Concurrent stress test', ['conflict', 'queue'], stressRows(out)); } },
    { id: 'async', group: 'Concurrency', title: 'Server stays responsive during a light change', req: 'No blocking sleep() inside request handlers (3B)',
      hint: 'While the yellow and all-red timers run, the page calls the API 60 times. If any handler blocked on a timer, answers would stall for seconds.', time: 'about 15 s',
      run: async (step) => {
        const w = win();
        step('Returning to automatic'); await resetToAuto(j);
        step('Starting a light change (yellow 5 s, all red 2 s)');
        const ch = await startChange(j, { operator_id: 'demo-async', ttl_seconds: 20 });
        const ph = ch.phase;
        const lat: number[] = []; let errors = 0; let reached = false;
        try {
          step('Calling the API 60 times while the timers run');
          for (let i = 0; i < 60; i++) { const t = performance.now(); try { const r = await send('GET', `/junctions/${j}`); if (r.status >= 500) errors++; } catch { errors++; } lat.push(performance.now() - t); await sleep(120); }
          step('Waiting for the new green'); await waitFor((s) => s.actualState === `${ph}_GREEN`, 15000);
          reached = metricsStore.latest()?.actualState === `${ph}_GREEN`;
        } finally { await tryCmd(j, { command: 'RETURN_TO_AUTOMATIC' }); }
        return finish(w, j, 'Server stays responsive during a light change', ['sequence', 'conflict'], [
          mk('go', 'A light change really started', ch.started ? 'lamps started changing' : ch.code === 'accepted' ? 'no change seen' : `request refused: ${ch.code}`, 'change in progress', ch.started ? true : null),
          mk('lat', 'Answers stay fast while timers are pending', `p95 ${p95(lat).toFixed(0)} ms, slowest ${Math.max(...lat).toFixed(0)} ms over 60 calls`, 'p95 under 100 ms', ch.started ? p95(lat) < 100 : null),
          mk('err', 'No errors during the light change', `${errors} errors`, '0', errors === 0),
          mk('sw', 'The light change still completed', reached ? `${ph} is green` : 'not reached', 'new side green', ch.started ? reached : null),
        ]);
      } },
    { id: 'multi', group: 'Multiple junctions', title: 'Junctions are independent', req: 'Engine and UI must not hardcode Junction A (junctions B to D planned)',
      hint: 'Uses two scratch junctions (QA1, QA2): sends 3 vehicles to one and 2 to the other and checks nothing leaks across.', time: 'about 8 s',
      run: async (step) => {
        const t0 = Date.now(); const ids = ['QA1', 'QA2'];
        step('Creating or reusing the scratch junctions');
        const created: string[] = [];
        for (const id of ids) {
          try { await createJunction({ id, name: `Scratch ${id}` }); created.push(id); } catch (e) {
            if (errCode(e) !== 'JUNCTION_EXISTS') return { title: 'Junctions are independent', windowS: 0, rows: [mk('c', 'Create a second junction', errCode(e) === 'FORBIDDEN' || errCode(e) === 'UNAUTHENTICATED' ? 'needs an admin token' : errCode(e), 'created', null)] };
          }
        }
        const before = await Promise.all(ids.map((id) => getJunction(id)));
        step('Sending 3 vehicles to QA1 and 2 to QA2');
        const sent: Array<[string, ReturnType<typeof arrivalEvent>]> = [];
        for (let i = 0; i < 3; i++) sent.push(['QA1', arrivalEvent('QA1', 'TRUCK', 'EAST')]);
        for (let i = 0; i < 2; i++) sent.push(['QA2', arrivalEvent('QA2', 'FORKLIFT', 'NORTH')]);
        let after: Snapshot[];
        try {
          await Promise.all(sent.map(([, e]) => postEvent(e)));
          await sleep(1500);
          after = await Promise.all(ids.map((id) => getJunction(id)));
        } finally {
          step('Cleaning up');
          await Promise.all(sent.map(([id, e]) => postEvent(clearedEvent(id, e.vehicle_id, e.vehicle_type === 'TRUCK' ? 'TRUCK' : 'FORKLIFT')).catch(() => undefined)));
          for (const id of created) await closeJunction(id).catch(() => undefined); // close only what this demo created
        }
        const d1 = after[0]!.queues.EAST - before[0]!.queues.EAST; const d2 = after[1]!.queues.NORTH - before[1]!.queues.NORTH;
        const leak = (after[0]!.queues.NORTH - before[0]!.queues.NORTH) + (after[1]!.queues.EAST - before[1]!.queues.EAST);
        return { title: 'Junctions are independent', windowS: Math.round((Date.now() - t0) / 1000), rows: [
          mk('a', 'QA1 received only its 3 vehicles', `${d1} added`, '3', d1 === 3), mk('b', 'QA2 received only its 2 vehicles', `${d2} added`, '2', d2 === 2),
          mk('c', 'Nothing leaked between junctions', `${leak} vehicles in the wrong place`, '0', leak === 0),
          mk('d', 'Neither junction ever shows two conflicting greens', after.some((s) => bothGreen(s.actualSignals) || bothGreen(s.desiredSignals)) ? 'conflict seen' : 'none seen', 'none', !after.some((s) => bothGreen(s.actualSignals) || bothGreen(s.desiredSignals))),
        ] };
      } },
  ];

  const groups = [...new Set(defs.map((d) => d.group))];
  const active = Object.values(cards).find((c) => c.phase === 'running' || c.phase === 'started');
  const last = lastId ? cards[lastId] : undefined;
  const startBreak = act('Demo: break controller', async () => {
    failWin.current?.stop(); failWin.current = metricsStore.window();
    failWin.current && opened.current.push(failWin.current);
    patch('fail', { phase: 'started', title: 'Controller failure, then recovery' });
    try { await putController(j, 'ALWAYS_NACK'); await startChange(j, {}, false); await waitFor((s) => s.mode === 'DEGRADED', 10000); }
    catch (e) { await putController(j, 'AUTO_ACK').catch(() => undefined); patch('fail', { phase: 'idle' }); throw e; }
    return 'Controller set to ALWAYS_NACK and a lamp change requested';
  });
  const recover = act('Demo: recover controller', async () => {
    const w = failWin.current ?? metricsStore.window(); failWin.current = null;
    setNow(Date.now()); patch('fail', { phase: 'running', title: 'Controller failure, then recovery', startedAt: Date.now(), step: 'Fixing the controller and waiting for ONLINE' });
    try { await recoverJunction(j); done('fail', 'Controller failure, then recovery', await finish(w, j, 'Controller failure and recovery', ['failsafe', 'conflict'])); return 'Recovered'; }
    catch (e) { patch('fail', { phase: 'idle' }); throw e; }
  });
  const failBusy = Object.entries(cards).some(([id, c]) => id !== 'fail' && (c.phase === 'running' || c.phase === 'started'));

  return (
    <section className="demo" aria-labelledby="demo-h">
      <h2 id="demo-h">Guided demo <span className="muted">one-click scenarios for each thing the assignment asks us to get right, each ends with measured results</span></h2>
      <p className={`demo-status${active ? ' is-running' : ''}`} role="status" aria-live="polite">
        {active ? <><span className="dot" aria-hidden="true" /> Demo running: {active.title}</> : last ? <>Last demo finished: {last.title}, {last.pass} checks passed{last.fail ? `, ${last.fail} failed` : ''}.</> : 'No demo running. Pick one below; each card shows Not started, Running, then Finished. Do not add vehicles by hand during a demo: the results measure everything on the junction.'}
      </p>
      {groups.map((g) => (
        <div key={g} className="demo-group">
          <h3 className="demo-group-h">{g}</h3>
          <ol className="demo-grid">
            {defs.filter((d) => d.group === g).map((d) => (
              <li key={d.id}>
                <h4>{d.title}</h4>
                <p className="req">Assignment: {d.req}</p>
                <p className="hint">{d.hint} <span className="muted">({d.time})</span></p>
                <Badge st={cards[d.id]} now={now} />
                <ActionButton variant={d.variant ?? 'ghost'} disabled={busy} onAction={runDef(d)}>Run scenario</ActionButton>
              </li>
            ))}
            {g === 'Controller and fail-safe' && (
              <li key="fail">
                <h4>Controller failure, then recovery</h4>
                <p className="req">Assignment: desired vs actual state, NACK or offline controller enters DEGRADED (safety rule 4)</p>
                <p className="hint">The controller refuses, the mode becomes DEGRADED and lamps go all red. Break it first, then Recover fixes the controller and returns to automatic. <span className="muted">(about 30 s)</span></p>
                <Badge st={cards.fail} now={now} />
                <div className="row">
                  <ActionButton disabled={busy} onAction={startBreak}>Break it</ActionButton>
                  <ActionButton disabled={failBusy || cards.fail?.phase === 'running'} onAction={recover}>Recover</ActionButton>
                </div>
              </li>
            )}
            {g === 'Concurrency' && (
              <li key="crash" className="demo-info">
                <h4>Crash recovery</h4>
                <p className="req">Assignment: state, queues and audit survive a restart; mid-transition crash recovery (3D)</p>
                <p className="hint">A browser cannot kill the server, so this one runs in a terminal. It kills the process in the middle of a yellow, restarts it, and checks it comes back ALL_RED and safe.</p>
                <code className="ep">MODE=tsx node scripts/chaos/crash-drill.mjs</code>
                <p className="demo-badge">Run in a terminal</p>
              </li>
            )}
          </ol>
        </div>
      ))}
      {result && !busy && (
        <div className="demo-result" aria-live="polite">
          <h3>Result: {result.title} <span className="muted">measured over {result.windowS} s</span></h3>
          <RowList rows={result.rows} label={`Result of ${result.title}`} />
        </div>
      )}
    </section>
  );
}
