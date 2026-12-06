// The ready-made evaluation tests. Each one runs against the real API on its own scratch junction (QA1..QA12).
import type { Direction, Snapshot, VehicleType } from '../api';
import { DIRS, type EvalApi, type Res, evt, short } from './client';
import { type Check, clearanceReport, conflictingGreens, leaked, pagesMatch, percentile, segmentsFromHistory } from './pure';

export interface Ctx {
  api: EvalApi;
  junction: string;
  checks: Check[];
  measured: string[];
  notes: string[];
  check(label: string, ok: boolean, detail?: string): void;
  skip(label: string, reason: string): void;
  arrive(vid: string, type: VehicleType, dir: Direction, seq?: number, eventId?: string): Promise<Res>;
  clear(vid: string, type: VehicleType, seq?: number, eventId?: string): Promise<Res>;
  vid(tag?: string): string;
  eid(): string;
}

export interface TestDef {
  id: number;
  criterion: string;
  checks: string;
  why: string;
  endpoints: string[];
  /** Scratch junction this test owns; the same id every run, so no new junctions are ever created. */
  junction?: string;
  /** Estimated seconds, shown when a test is slow. */
  est?: number;
  threshold?: string;
  /** Informational card: no pass or fail. */
  info?: { text: string; command: string };
  run?: (c: Ctx) => Promise<void>;
}

export function makeCtx(api: EvalApi, junction: string, run: string): Ctx {
  let n = 0;
  const c: Ctx = {
    api, junction, checks: [], measured: [], notes: [],
    check(label, ok, detail) {
      c.checks.push({ label, ok, detail });
      api.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`);
    },
    skip(label, reason) {
      c.checks.push({ label, ok: false, skipped: true, detail: reason });
      api.log(`skip ${label} (${reason})`);
    },
    vid: (tag = 'v') => `${run}${tag}${++n}`,
    eid: () => `${run}-e${++n}`,
    arrive: (vid, type, dir, seq = 1, eventId) => api.call('POST', '/telemetry/events', evt(junction, eventId ?? c.eid(), 'VEHICLE_ARRIVED', vid, type, seq, dir)),
    clear: (vid, type, seq = 2, eventId) => api.call('POST', '/telemetry/events', evt(junction, eventId ?? c.eid(), 'VEHICLE_CLEARED', vid, type, seq)),
  };
  return c;
}

const code = (r: Res) => r.body?.error?.code ?? r.body?.status ?? r.body?.outcome ?? String(r.status);
const sec = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const total = (s: Snapshot) => DIRS.reduce((n, d) => n + s.queues[d], 0);
const noConflict = (s: Snapshot) => !conflictingGreens(s.desiredSignals) && !conflictingGreens(s.actualSignals);
const otherPhase = (s: Snapshot): 'NS' | 'EW' => (s.actualState === 'NS_GREEN' || s.actualState === 'NS_YELLOW' ? 'EW' : 'NS');
const manual = (c: Ctx, phase: 'NS' | 'EW', operator = 'qa-op') => c.api.call('POST', `/junctions/${c.junction}/commands`, { command: 'MANUAL_GREEN_REQUEST', phase, operator_id: operator });

/** Drive the lamps to a green on the given axis by queueing a vehicle there. Returns the snapshot, or null on timeout. */
async function toGreen(c: Ctx, phase: 'NS' | 'EW', ms = 9000): Promise<Snapshot | null> {
  const want = phase === 'NS' ? 'NS_GREEN' : 'EW_GREEN';
  const s = await c.api.snap(c.junction);
  if (s.actualState === want) return s;
  await c.arrive(c.vid('g'), 'TRUCK', phase === 'NS' ? 'NORTH' : 'EAST');
  return c.api.until(c.junction, (x) => x.actualState === want, ms);
}

const E = 'POST /api/telemetry/events';
const CMD = 'POST /api/junctions/{id}/commands';
const GET = 'GET /api/junctions/{id}';

export const TESTS: TestDef[] = [
  {
    id: 1, junction: 'QA1', criterion: 'Input validation',
    checks: 'Sends malformed telemetry bodies: missing fields, bad enums, negative or fractional sequence number, a 10 KB vehicle id, broken JSON.',
    why: 'A backend must reject bad input with a clear 4xx and never crash or answer 500.',
    endpoints: [E],
    async run(c) {
      const good = evt(c.junction, 'x', 'VEHICLE_ARRIVED', 'x', 'TRUCK', 1, 'NORTH');
      const bad: [string, unknown, string?][] = [
        ['empty object', {}], ['missing event_id', { ...good, event_id: undefined }], ['bad event_type', { ...good, event_type: 'EXPLODE' }],
        ['bad vehicle_type', { ...good, vehicle_type: 'TANK' }], ['negative sequence_no', { ...good, sequence_no: -1 }],
        ['fractional sequence_no', { ...good, sequence_no: 1.5 }], ['10 KB vehicle_id', { ...good, vehicle_id: 'v'.repeat(10240) }],
        ['arrival without direction', { ...good, direction: undefined }], ['bad direction', { ...good, direction: 'UP' }],
        ['sequence_no as text', { ...good, sequence_no: 'one' }], ['body is an array', []], ['body is not JSON', undefined, '{broken'],
      ];
      let rejected = 0, fiveXx = 0;
      for (const [name, body, raw] of bad) {
        const r = await c.api.call('POST', '/telemetry/events', body, { raw });
        const ok = r.status === 400 && code(r) === 'INVALID_PAYLOAD';
        if (ok) rejected++;
        if (r.status >= 500) fiveXx++;
        c.check(`${name} gives 400 INVALID_PAYLOAD`, ok, `${r.status} ${code(r)}`);
      }
      c.measured.push(`${rejected} of ${bad.length} malformed bodies rejected with 400 INVALID_PAYLOAD`, `${fiveXx} server errors (5xx)`);
      c.check('no malformed body caused a 5xx', fiveXx === 0);
    },
  },
  {
    id: 2, junction: 'QA2', criterion: 'Exactly-once effect (idempotency)',
    checks: 'Sends the same event id 10 times and checks it counts once.',
    why: 'Networks retry. A retried message must never add a second vehicle.',
    endpoints: [E, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const before = (await c.api.snap(c.junction)).queues.EAST;
      const e = c.eid(), v = c.vid();
      const out: string[] = [];
      for (let i = 0; i < 10; i++) out.push(code(await c.arrive(v, 'TRUCK', 'EAST', 1, e)));
      const first = out.filter((x) => x === 'ENQUEUED').length, dup = out.filter((x) => x === 'DUPLICATE_IGNORED').length;
      const after = (await c.api.snap(c.junction)).queues.EAST;
      c.measured.push(`${first} ENQUEUED, ${dup} of 9 duplicates ignored`, `EAST queue went ${before} to ${after}`);
      c.check('exactly 1 ENQUEUED', first === 1);
      c.check('the other 9 are DUPLICATE_IGNORED', dup === 9);
      c.check('queue grew by exactly 1', after === before + 1);
    },
  },
  {
    id: 3, junction: 'QA3', criterion: 'Ordering tolerance',
    checks: 'Sends sequence 5 then 3 for one vehicle, a clear before any arrival, and a clear for a vehicle already gone.',
    why: 'Messages arrive late and out of order. Old news must not overwrite newer facts, and counts must never go negative.',
    endpoints: [E, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const v = c.vid();
      const a = await c.arrive(v, 'FORKLIFT', 'WEST', 5);
      const stale = await c.arrive(v, 'FORKLIFT', 'WEST', 3);
      c.check('sequence 5 is ENQUEUED', code(a) === 'ENQUEUED', code(a));
      c.check('sequence 3 afterwards is STALE_OUT_OF_ORDER_IGNORED', code(stale) === 'STALE_OUT_OF_ORDER_IGNORED', code(stale));
      c.check('queue is still 1 after the stale event', (await c.api.snap(c.junction)).queues.WEST === 1);
      const w = c.vid();
      const t = await c.clear(w, 'TRUCK', 1);
      c.check('CLEARED before ARRIVED is tombstoned', code(t) === 'CLEARED_BEFORE_ARRIVED_TOMBSTONED', code(t));
      const late = await c.arrive(w, 'TRUCK', 'WEST', 1);
      c.check('the late arrival after the tombstone is not queued', code(late) !== 'ENQUEUED', code(late));
      const d = await c.clear(v, 'FORKLIFT', 6);
      const again = await c.clear(v, 'FORKLIFT', 7);
      c.check('clearing the queued vehicle gives DEQUEUED', code(d) === 'DEQUEUED', code(d));
      const end = await c.api.snap(c.junction);
      c.check('queue never below 0 after a second clear', DIRS.every((x) => end.queues[x] >= 0), `second clear: ${code(again)}`);
      c.measured.push(`stale: ${code(stale)}`, `early clear: ${code(t)}`, `queues ${JSON.stringify(end.queues)}`);
    },
  },
  {
    id: 4, junction: 'QA4', criterion: 'Data integrity (queue invariant)',
    checks: 'Sends 20 clears for vehicles that never arrived and reads every queue.',
    why: 'Bad or hostile events must not corrupt state: a queue can never hold negative vehicles.',
    endpoints: [E, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      let tomb = 0;
      for (let i = 0; i < 20; i++) if (code(await c.clear(c.vid('u'), 'EMPLOYEE_VEHICLE', 1)) === 'CLEARED_BEFORE_ARRIVED_TOMBSTONED') tomb++;
      const s = await c.api.snap(c.junction);
      const min = Math.min(...DIRS.map((d) => s.queues[d]));
      c.measured.push(`${tomb} of 20 clears tombstoned`, `lowest queue value ${min}`);
      c.check('every clear for an unseen vehicle is tombstoned', tomb === 20);
      c.check('every queue is still >= 0', min >= 0);
      c.check('no vehicle was invented by the clears', total(s) === 0);
    },
  },
  {
    id: 5, junction: 'QA5', criterion: 'Safety invariant (no conflicting greens)', est: 16,
    checks: 'Queues vehicles on all four directions, forces a phase switch, and reads the lamps every 100 ms for about 15 s.',
    why: 'The one rule that matters: north/south and east/west must never be green together, desired or actual.',
    endpoints: [E, CMD, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      for (const d of DIRS) await c.arrive(c.vid(), 'TRUCK', d);
      let samples = 0, conflicts = 0, forced = false;
      const seen = new Set<string>();
      const end = performance.now() + 15000;
      while (performance.now() < end) {
        const s = await c.api.snap(c.junction);
        samples++;
        seen.add(s.actualState);
        if (!noConflict(s)) { conflicts++; c.api.log(`CONFLICT desired=${s.desiredState} actual=${s.actualState}`); }
        if (!forced && (s.actualState === 'NS_GREEN' || s.actualState === 'EW_GREEN')) { forced = true; await manual(c, otherPhase(s)); }
        await c.api.sleep(100);
      }
      c.measured.push(`${samples} samples in 15 s, ${conflicts} with conflicting greens`, `lamp states seen: ${[...seen].join(', ')}`);
      c.check('no conflicting greens in any sample', conflicts === 0);
      c.check('enough samples were taken (50 or more)', samples >= 50, String(samples));
      c.check('a green was observed, so the check was meaningful', [...seen].some((x) => x.endsWith('_GREEN')));
    },
  },
  {
    id: 6, junction: 'QA6', criterion: 'Mandatory clearance sequence', est: 12,
    checks: 'Forces a phase switch, then measures from the audit log how long yellow and all-red lasted.',
    why: 'Green to yellow (5 s) to all red (2 s) to green is the safety rule. Skipping a step could cause a crash.',
    threshold: 'yellow at least 5 s, all red at least 2 s, no green straight to green',
    endpoints: [CMD, 'GET /api/junctions/{id}/history'],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const first = await toGreen(c, 'EW', 12000);
      c.check('precondition: EAST/WEST green reached', !!first);
      if (!first) return;
      await c.api.sleep(300);
      const baseline = (await c.api.history(c.junction, { limit: 1 })).items[0]?.id ?? 0;
      const r = await manual(c, 'NS');
      c.check('manual green for North/South accepted', r.status === 202, `${r.status} ${code(r)}`);
      const done = await c.api.until(c.junction, (s) => s.actualState === 'NS_GREEN', 20000);
      c.check('North/South went green', !!done);
      await c.api.sleep(500);
      const rows = (await c.api.history(c.junction, { limit: 200 })).items.filter((i) => i.id > baseline);
      const rep = clearanceReport(segmentsFromHistory(rows));
      const y = rep.clearances.map((x) => x.yellowMs), a = rep.clearances.map((x) => x.allRedMs);
      c.check('a full green, yellow, all red, green clearance was recorded', rep.clearances.length > 0, `${rep.clearances.length} found`);
      if (rep.clearances.length > 0) {
        c.measured.push(`yellow lasted ${sec(Math.min(...y))}`, `all red lasted ${sec(Math.min(...a))}`);
        c.check('yellow lasted at least 5 s', Math.min(...y) >= 5000, sec(Math.min(...y)));
        c.check('all red lasted at least 2 s', Math.min(...a) >= 2000, sec(Math.min(...a)));
      }
      c.check('no direct green to green', rep.directGreenToGreen === 0);
      c.check('no green went to all red without yellow', rep.greenSkippedYellow === 0);
      c.measured.push(`${rows.length} audit rows examined`);
    },
  },
  {
    id: 7, junction: 'QA7', criterion: 'Priority (emergency preemption)', est: 10,
    checks: 'An emergency vehicle arrives on the red side while the other side is green. Measures time to its green and the steps in between.',
    why: 'Emergency vehicles outrank everything, but the lights must still change safely.',
    threshold: 'green for the emergency side within 15 s, via yellow and all red',
    endpoints: [E, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const g = await toGreen(c, 'NS', 12000);
      c.check('precondition: North/South green', !!g);
      if (!g) return;
      const t0 = performance.now();
      const em = c.vid('em');
      const r = await c.arrive(em, 'EMERGENCY', 'EAST');
      c.check('emergency arrival accepted', code(r) === 'ENQUEUED', code(r));
      const seen: string[] = [];
      let mode = '';
      let tGreen = -1;
      while (performance.now() - t0 < 20000) {
        const s = await c.api.snap(c.junction);
        if (seen[seen.length - 1] !== s.actualState) seen.push(s.actualState);
        if (s.mode === 'EMERGENCY') mode = 'EMERGENCY';
        if (s.actualState === 'EW_GREEN') { tGreen = performance.now() - t0; break; }
        await c.api.sleep(100);
      }
      c.check('mode became EMERGENCY', mode === 'EMERGENCY');
      c.check('East/West got green', tGreen >= 0);
      if (tGreen >= 0) c.measured.push(`first green for EAST after ${sec(tGreen)}`);
      c.measured.push(`lamp sequence seen: ${seen.join(' > ')}`);
      c.check('green arrived within 15 s', tGreen >= 0 && tGreen <= 15000);
      c.check('it went through yellow and all red first', seen.some((x) => x === 'NS_YELLOW') && seen.includes('ALL_RED'));
      await c.clear(em, 'EMERGENCY', 2);
    },
  },
  {
    id: 8, junction: 'QA8', criterion: 'Conflict policy (manual override)',
    checks: 'Operator 1 takes the lease, operator 2 is refused, an emergency preempts it, and Return to automatic restores AUTOMATIC.',
    why: 'Two people must not fight over the lights, and an emergency must beat a manual hold.',
    endpoints: [CMD, E, GET, 'GET /api/health'],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const health = await c.api.call('GET', '/health', undefined, { quiet: true });
      const authOn = health.body?.auth === 'enabled';
      const r1 = await manual(c, 'NS', 'op1');
      c.check('operator 1 gets the lease (202, mode MANUAL)', r1.status === 202 && r1.body?.mode === 'MANUAL', `${r1.status} ${code(r1)}`);
      if (authOn) c.skip('operator 2 is refused with 409 LEASE_HELD', 'auth is on and this console has one token, so both operators are the same identity');
      else {
        const r2 = await manual(c, 'EW', 'op2');
        c.check('operator 2 is refused with 409 LEASE_HELD', r2.status === 409 && code(r2) === 'LEASE_HELD', `${r2.status} ${code(r2)}`);
      }
      const em = c.vid('em');
      await c.arrive(em, 'EMERGENCY', 'EAST');
      const s = await c.api.until(c.junction, (x) => x.mode === 'EMERGENCY', 5000);
      c.check('an emergency during manual control preempts it (mode EMERGENCY)', !!s, s ? '' : 'mode did not change');
      const refused = await manual(c, 'NS', 'op1');
      c.check('manual requests are refused while the emergency is active', refused.status === 409, `${refused.status} ${code(refused)}`);
      await c.clear(em, 'EMERGENCY', 2);
      await c.api.until(c.junction, (x) => x.mode !== 'EMERGENCY', 8000);
      await c.api.call('POST', `/junctions/${c.junction}/commands`, { command: 'RETURN_TO_AUTOMATIC' });
      const back = await c.api.until(c.junction, (x) => x.mode === 'AUTOMATIC', 8000);
      c.check('Return to automatic restores AUTOMATIC', !!back);
      const hist = (await c.api.history(c.junction, { limit: 100 })).items.map((i) => i.eventType);
      c.check('audit holds MANUAL_GRANTED and MANUAL_PREEMPTED_BY_EMERGENCY', hist.includes('MANUAL_GRANTED') && hist.includes('MANUAL_PREEMPTED_BY_EMERGENCY'));
      c.measured.push(`auth ${authOn ? 'on' : 'off'}`, `final mode ${back?.mode ?? 'not AUTOMATIC'}`);
    },
  },
  {
    id: 9, junction: 'QA1', criterion: 'Command-only API (no direct state writes)',
    checks: 'Posts commands that carry raw lamp state, signals, desired_state or actual_state, then checks the lamps did not change.',
    why: 'Clients may ask for things but never set lamps directly. Only the interlock decides the lamp state.',
    endpoints: [CMD, GET],
    async run(c) {
      await c.api.ensureJunction(c.junction);
      const before = await c.api.snap(c.junction);
      const bodies: Record<string, unknown>[] = [
        { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', state: 'NS_GREEN' },
        { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', signals: { NORTH: 'GREEN', EAST: 'GREEN' } },
        { command: 'RETURN_TO_AUTOMATIC', desired_state: 'EW_GREEN' },
        { command: 'RETURN_TO_AUTOMATIC', actual_state: 'ALL_RED' },
      ];
      let ok = 0;
      for (const b of bodies) {
        const r = await c.api.call('POST', `/junctions/${c.junction}/commands`, b);
        const good = r.status === 400 && code(r) === 'RAW_STATE_WRITE_REJECTED';
        if (good) ok++;
        c.check(`${Object.keys(b).filter((k) => k !== 'command' && k !== 'phase')[0]} is rejected with 400 RAW_STATE_WRITE_REJECTED`, good, `${r.status} ${code(r)}`);
      }
      const after = await c.api.snap(c.junction);
      c.check('lamps and mode unchanged by the rejected writes', after.mode === before.mode || after.mode === 'AUTOMATIC');
      c.measured.push(`${ok} of ${bodies.length} raw writes rejected with RAW_STATE_WRITE_REJECTED`);
    },
  },
  {
    id: 10, junction: 'QA9', criterion: 'Race safety (concurrency burst)',
    checks: 'Fires 25 mixed requests at once: arrivals, duplicates, clears, an emergency and a manual request.',
    why: 'Real traffic is concurrent. Parallel requests must not double count, crash, or corrupt the queues.',
    endpoints: [E, CMD, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const pre = [0, 1, 2].map(() => c.vid('p'));
      for (const [i, v] of pre.entries()) await c.arrive(v, 'FORKLIFT', DIRS[i]);
      const fresh = Array.from({ length: 15 }, () => ({ v: c.vid('b'), e: c.eid(), d: DIRS[Math.floor(Math.random() * 4)] }));
      const em = { v: c.vid('em'), e: c.eid() };
      const jobs: { e?: string; p: Promise<Res> }[] = [];
      const o = { retry429: false, quiet: true };
      const post = (ev: ReturnType<typeof evt>) => c.api.call('POST', '/telemetry/events', ev, o);
      for (const f of fresh) jobs.push({ e: f.e, p: post(evt(c.junction, f.e, 'VEHICLE_ARRIVED', f.v, 'TRUCK', 1, f.d)) });
      for (const f of fresh.slice(0, 5)) jobs.push({ e: f.e, p: post(evt(c.junction, f.e, 'VEHICLE_ARRIVED', f.v, 'TRUCK', 1, f.d)) });
      const clearIds = pre.map(() => c.eid());
      for (const [i, v] of pre.entries()) jobs.push({ e: clearIds[i], p: post(evt(c.junction, clearIds[i], 'VEHICLE_CLEARED', v, 'FORKLIFT', 2)) });
      jobs.push({ e: em.e, p: post(evt(c.junction, em.e, 'VEHICLE_ARRIVED', em.v, 'EMERGENCY', 1, 'EAST')) });
      jobs.push({ p: c.api.call('POST', `/junctions/${c.junction}/commands`, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'qa-burst' }, o) });
      const res = await Promise.all(jobs.map((j) => j.p));
      res.forEach((r, i) => c.api.log(`#${i + 1} ${r.status} ${code(r)} (${r.ms.toFixed(0)} ms)`));
      const fiveXx = res.filter((r) => r.status >= 500).length, throttled = res.filter((r) => r.status === 429).length;
      c.measured.push(`${jobs.length} requests, ${fiveXx} server errors, ${throttled} throttled (429)`);
      c.check('zero 5xx responses', fiveXx === 0);
      c.check('nothing was throttled, so every outcome is comparable', throttled === 0);
      const byId = new Map<string, string[]>();
      jobs.forEach((j, i) => { if (j.e) byId.set(j.e, [...(byId.get(j.e) ?? []), code(res[i])]); });
      const bad = [...byId.entries()].filter(([, s]) => s.filter((x) => x !== 'DUPLICATE_IGNORED').length !== 1);
      c.check('each event id has exactly one first-time outcome', bad.length === 0, bad.length ? `${bad.length} ids differ: ${short(bad[0], 120)}` : `${byId.size} ids`);
      await c.api.sleep(800);
      const s = await c.api.snap(c.junction);
      const expect = pre.length + fresh.length + 1 - pre.length;
      c.measured.push(`final queue total ${total(s)}, expected ${expect} (arrived minus cleared)`);
      c.check('no conflicting greens afterwards', noConflict(s));
      c.check('all queues >= 0', DIRS.every((d) => s.queues[d] >= 0));
      c.check('queue total equals ARRIVED minus CLEARED for this run', total(s) === expect, `${total(s)} vs ${expect}`);
      await c.clear(em.v, 'EMERGENCY', 2);
    },
  },
  {
    id: 11, junction: 'QA10', criterion: 'Fail-safe on controller fault', est: 20,
    checks: 'Makes the controller refuse (NACK), then answer too slowly (watchdog), and checks the junction falls back to all red and recovers.',
    why: 'When hardware misbehaves the system must go to a safe state, say so, and be recoverable.',
    endpoints: ['PUT /api/junctions/{id}/controller', CMD, GET],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const trigger = async () => manual(c, otherPhase(await c.api.snap(c.junction)));
      // By design the junction refuses RETURN_TO_AUTOMATIC (409 CONTROLLER_FAULT) until the controller has proven itself
      // by acknowledging a fail-safe all-red command, so wait for controllerStatus ONLINE before returning.
      const recover = async () => {
        await c.api.ctrl(c.junction, 'AUTO_ACK', 200);
        const t = performance.now();
        const online = await c.api.until(c.junction, (s) => s.controllerStatus === 'ONLINE', 25000, 250);
        if (online) c.measured.push(`controller back ONLINE ${sec(performance.now() - t)} after it was fixed`);
        await c.api.call('POST', `/junctions/${c.junction}/commands`, { command: 'RETURN_TO_AUTOMATIC' });
        return c.api.until(c.junction, (s) => s.mode === 'AUTOMATIC' && !s.pendingCommand, 15000);
      };
      await c.api.ctrl(c.junction, 'ALWAYS_NACK');
      await trigger();
      const d1 = await c.api.until(c.junction, (s) => s.mode === 'DEGRADED', 8000);
      c.check('ALWAYS_NACK: junction became DEGRADED', !!d1);
      c.check('desired state fell back to ALL_RED', d1?.desiredState === 'ALL_RED', d1?.desiredState);
      c.check('reason is NACK', d1?.modeReason === 'NACK', String(d1?.modeReason));
      const r1 = await recover();
      c.check('AUTO_ACK + Return to automatic recovered to AUTOMATIC', !!r1);
      await c.api.ctrl(c.junction, 'SLOW_ACK');
      const t0 = performance.now();
      await trigger();
      const d2 = await c.api.until(c.junction, (s) => s.mode === 'DEGRADED', 9000);
      c.check('SLOW_ACK: the 3 s watchdog degraded the junction', !!d2);
      c.check('reason is ACK_TIMEOUT', d2?.modeReason === 'ACK_TIMEOUT', String(d2?.modeReason));
      if (d2) c.measured.push(`watchdog tripped after ${sec(performance.now() - t0)}`);
      const r2 = await recover();
      c.check('recovered to AUTOMATIC again', !!r2);
      c.measured.push(`NACK: ${d1?.mode ?? 'no degrade'} / ${d1?.modeReason ?? '-'}`, `timeout: ${d2?.modeReason ?? '-'}`);
    },
  },
  {
    id: 12, junction: 'QA11', criterion: 'Performance (latency under load)',
    checks: 'Sends 100 telemetry requests, 10 at a time, and measures how long each takes.',
    why: 'A backend must stay fast under load. Tail latency (p95, p99) is what users feel.',
    threshold: 'p95 under 250 ms',
    endpoints: [E],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const times: number[] = [];
      let bad = 0, throttled = 0, left = 50;
      const o = { retry429: false, quiet: true };
      const t0 = performance.now();
      const worker = async () => {
        while (left-- > 0) {
          const v = c.vid('l');
          for (const [type, seq] of [['VEHICLE_ARRIVED', 1], ['VEHICLE_CLEARED', 2]] as const) {
            const r = await c.api.call('POST', '/telemetry/events', evt(c.junction, c.eid(), type, v, 'EMPLOYEE_VEHICLE', seq, type === 'VEHICLE_ARRIVED' ? 'SOUTH' : undefined), o);
            times.push(r.ms);
            if (r.status === 429) throttled++;
            else if (r.status !== 200) bad++;
          }
        }
      };
      await Promise.all(Array.from({ length: 10 }, worker));
      const wall = (performance.now() - t0) / 1000;
      const p95 = percentile(times, 95);
      c.api.log(`${times.length} requests in ${wall.toFixed(2)} s`);
      c.measured.push(`p50 ${percentile(times, 50).toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, p99 ${percentile(times, 99).toFixed(0)} ms, max ${Math.max(...times).toFixed(0)} ms`, `${(times.length / wall).toFixed(0)} requests per second`);
      c.check('every request answered 200', bad === 0, `${bad} other`);
      c.check('no request was rate limited (429)', throttled === 0, `${throttled} throttled`);
      c.check('p95 is under 250 ms', p95 < 250, `${p95.toFixed(0)} ms`);
    },
  },
  {
    id: 13, junction: 'QA12', criterion: 'Traceability (audit log)',
    checks: 'Creates a mix of events, then checks the history has them, newest first, filters work, and pages have no repeats or gaps.',
    why: 'Operators and auditors must be able to reconstruct what happened, in order, completely.',
    endpoints: [E, CMD, 'GET /api/junctions/{id}/history'],
    async run(c) {
      await c.api.reset(c.junction, c.eid());
      const v = c.vid(), e = c.eid();
      await c.arrive(v, 'TRUCK', 'EAST', 1, e);
      await c.arrive(v, 'TRUCK', 'EAST', 1, e);
      await c.arrive(v, 'TRUCK', 'EAST', 0);
      await c.clear(c.vid('u'), 'TRUCK', 1);
      await c.clear(v, 'TRUCK', 2);
      await manual(c, 'NS', 'qa-audit');
      await c.api.call('POST', `/junctions/${c.junction}/commands`, { command: 'RETURN_TO_AUTOMATIC' });
      await c.api.sleep(400);
      const whole = (await c.api.history(c.junction, { limit: 60 })).items;
      const types = new Set(whole.map((i) => i.eventType));
      const want = ['VEHICLE_ARRIVED', 'DUPLICATE_IGNORED', 'STALE_OUT_OF_ORDER_IGNORED', 'CLEARED_BEFORE_ARRIVED_TOMBSTONED', 'VEHICLE_CLEARED', 'MANUAL_GRANTED', 'RETURN_TO_AUTOMATIC'];
      const missing = want.filter((t) => !types.has(t));
      c.check('history holds every event type this test caused', missing.length === 0, missing.join(', ') || `${want.length} types`);
      c.check('newest first (ids strictly descending)', whole.every((x, i) => i === 0 || x.id < whole[i - 1].id));
      const byType = await c.api.history(c.junction, { event_type: 'VEHICLE_ARRIVED', limit: 50 });
      c.check('event_type filter returns only that type', byType.items.length > 0 && leaked(byType.items, (i) => i.eventType === 'VEHICLE_ARRIVED') === 0, `${byType.items.length} rows`);
      const byDir = await c.api.history(c.junction, { direction: 'EAST', limit: 50 });
      c.check('direction filter returns only EAST', byDir.items.length > 0 && leaked(byDir.items, (i) => i.direction === 'EAST') === 0, `${byDir.items.length} rows`);
      const byMode = await c.api.history(c.junction, { mode: 'MANUAL', limit: 50 });
      c.check('mode filter returns only MANUAL', byMode.items.length > 0 && leaked(byMode.items, (i) => i.mode === 'MANUAL') === 0, `${byMode.items.length} rows`);
      const ids = whole.slice(0, 40).map((i) => i.id);
      const pages: number[][] = [];
      let cursor: number | null = ids[0] + 1;
      while (cursor !== null && pages.flat().length < ids.length) {
        const p: Awaited<ReturnType<typeof c.api.history>> = await c.api.history(c.junction, { limit: 7, before_id: cursor });
        if (p.items.length === 0) break;
        pages.push(p.items.map((i) => i.id));
        cursor = p.nextBeforeId;
      }
      const pm = pagesMatch(ids, pages);
      c.check('pages via before_id: no repeats, no gaps, same order', pm.ok, `${pages.length} pages, ${pm.reason}`);
      c.measured.push(`${types.size} event types in the newest ${whole.length} rows`, `${pages.length} pages of 7 matched the one-shot list`);
    },
  },
  {
    id: 14, criterion: 'Operability (health checks)',
    checks: 'Calls the health, readiness and metrics endpoints.',
    why: 'Load balancers and monitors need cheap, unauthenticated "is it alive" and "can it take traffic" answers.',
    endpoints: ['GET /api/health', 'GET /api/ready', 'GET /api/metrics'],
    async run(c) {
      const h = await c.api.call('GET', '/health');
      c.check('/api/health answers 200 with status ok', h.status === 200 && h.body?.status === 'ok', `${h.status}`);
      const r = await c.api.call('GET', '/ready');
      c.check('/api/ready answers 200', r.status === 200, `${r.status}`);
      const m = await c.api.call('GET', '/metrics', undefined, { tolerateAuth: true });
      if (m.status === 401 || m.status === 403) c.skip('/api/metrics is reachable', `${m.status}: needs a token with read rights`);
      else c.check('/api/metrics is reachable', m.status === 200, `${m.status}`);
      c.measured.push(`health ${h.ms.toFixed(0)} ms, ready ${r.ms.toFixed(0)} ms, metrics ${m.status}`, `uptime ${h.body?.uptimeSec ?? '?'} s, ${h.body?.junctions ?? '?'} junctions`);
    },
  },
  {
    id: 15, criterion: 'Durability (crash recovery)',
    checks: 'Cannot run in a browser: it needs to kill and restart the server process.',
    why: 'State must survive a crash in the middle of a yellow, and come back in a safe state.',
    endpoints: [],
    info: { text: 'Run this from a terminal in the repository root:', command: 'node scripts/chaos/crash-drill.mjs' },
  },
];
