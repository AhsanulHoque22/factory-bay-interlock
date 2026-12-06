import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyAuth } from '../src/auth';
import { BACKOFF_CAP_MS, backoffDelay, pollInterval } from '../src/backoff';
import { sameJson } from '../src/equal';
import { explain, explainReason } from '../src/explain';
import { ago, clock, countdown, label, score } from '../src/format';
import { arrivalEvent, clearedEvent, duplicateOf, nextSeq, staleOf } from '../src/sim';

test('backoffDelay doubles, stays in [exp/2, exp], and is capped', () => {
  assert.equal(backoffDelay(1, 1000, BACKOFF_CAP_MS, () => 0), 500);
  assert.equal(backoffDelay(1, 1000, BACKOFF_CAP_MS, () => 0.999999), 1000);
  assert.equal(backoffDelay(2, 1000, BACKOFF_CAP_MS, () => 0), 1000);
  assert.equal(backoffDelay(3, 1000, BACKOFF_CAP_MS, () => 0), 2000);
  assert.equal(backoffDelay(10, 1000, BACKOFF_CAP_MS, () => 0), BACKOFF_CAP_MS / 2);
  assert.ok(backoffDelay(500, 1000) <= BACKOFF_CAP_MS);
  for (let i = 0; i < 200; i++) {
    const d = backoffDelay(4, 1000);
    assert.ok(d >= 4000 && d <= 8000, `delay ${d}`);
  }
});

test('backoffDelay tolerates nonsense input', () => {
  assert.equal(backoffDelay(0, 1000, 15000, () => 0), 500);
  assert.equal(backoffDelay(-3, 1000, 15000, () => 0), 500);
});

test('pollInterval is fast when visible and never faster when hidden', () => {
  assert.equal(pollInterval(1000, 5000, false), 1000);
  assert.equal(pollInterval(1000, 5000, true), 5000);
  assert.equal(pollInterval(6000, 5000, true), 6000);
});

test('classifyAuth: 401 needs a token, 403 on a write is read-only, 403 on a read needs a token', () => {
  assert.equal(classifyAuth('GET', 401), 'needsAuth');
  assert.equal(classifyAuth('POST', 401), 'needsAuth');
  assert.equal(classifyAuth('POST', 403), 'readOnly');
  assert.equal(classifyAuth('PUT', 403), 'readOnly');
  assert.equal(classifyAuth('get', 403), 'needsAuth');
  assert.equal(classifyAuth('GET', 200), null);
  assert.equal(classifyAuth('POST', 409), null);
});

test('explain covers every conflict a normal operator hits, and the degraded reasons', () => {
  for (const code of ['LEASE_HELD', 'EMERGENCY_ACTIVE', 'JUNCTION_DEGRADED', 'CONTROLLER_FAULT', 'FORBIDDEN', 'HTTP_502', 'DUPLICATE_IGNORED', 'STALE_OUT_OF_ORDER_IGNORED']) {
    assert.ok(explain(code), code);
  }
  assert.equal(explain('ACCEPTED (MANUAL)'), 'Command accepted.');
  assert.equal(explain('NOPE'), undefined);
  for (const r of ['NACK', 'OFFLINE', 'ACK_TIMEOUT', 'DIVERGENCE', 'RECOVERY']) assert.match(explainReason(r), /\w+ \w+ \w+/);
  assert.ok(explainReason('SOMETHING_NEW').length > 10);
});

test('format helpers', () => {
  assert.equal(countdown(119_000), '1:59');
  assert.equal(countdown(-5), '0:00');
  assert.equal(countdown(61_001), '1:02');
  assert.equal(label('NS_GREEN'), 'NS GREEN');
  assert.equal(score(42.4242424), '42.4');
  assert.equal(score(54), '54');
  assert.equal(score(0.04), '0');
  assert.equal(ago(10_000, 4_000), '6 s ago');
  assert.equal(ago(100_000, 5_000), '1 min 35 s ago');
  assert.equal(ago(1, 5000), '0 s ago');
  assert.match(clock(0), /\d\d:\d\d:\d\d/);
});

test('sim: sequence numbers rise per vehicle, clear is never stale, duplicate and stale shapes', () => {
  const a = arrivalEvent('A', 'TRUCK', 'NORTH', 'V1');
  assert.equal(a.sequence_no, 1);
  assert.equal(a.event_type, 'VEHICLE_ARRIVED');
  assert.equal(nextSeq('V1'), 2);
  const c = clearedEvent('A', 'OTHER', 'FORKLIFT');
  assert.equal(c.sequence_no, 1000);
  assert.equal(c.direction, undefined);
  const dup = duplicateOf(a);
  assert.deepEqual(dup, a);
  assert.notEqual(dup, a);
  const stale = staleOf(a);
  assert.equal(stale.vehicle_id, a.vehicle_id);
  assert.notEqual(stale.event_id, a.event_id);
  assert.ok(stale.sequence_no < a.sequence_no);
  assert.notEqual(arrivalEvent('A', 'TRUCK', 'EAST').event_id, arrivalEvent('A', 'TRUCK', 'EAST').event_id);
  assert.match(arrivalEvent('A', 'EMERGENCY', 'WEST').vehicle_id, /^EM/);
});

test('sameJson ignores identity but not content', () => {
  assert.ok(sameJson({ a: [1, 2] }, { a: [1, 2] }));
  assert.ok(!sameJson({ a: [1, 2] }, { a: [2, 1] }));
});

import type { Snapshot } from '../src/api';
import { describeStatus } from '../src/explain';

const base = (o: Partial<Snapshot>): Snapshot => ({
  id: 'A', name: 'A', mode: 'AUTOMATIC', modeReason: null, controllerStatus: 'ONLINE',
  desiredState: 'NS_GREEN', actualState: 'NS_GREEN',
  desiredSignals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' },
  actualSignals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' },
  queues: { NORTH: 0, SOUTH: 0, EAST: 20, WEST: 6 },
  activeVehicles: [{ vehicleId: 'T1', direction: 'EAST', vehicleType: 'TRUCK', arrivedAt: 1, waitSec: 80 }],
  scores: { NS: { score: 0, maxWaitSec: 0 }, EW: { score: 9, maxWaitSec: 80 } },
  manual: null, pendingCommand: null, controller: { behavior: 'AUTO_ACK', delayMs: 0 }, serverTime: 0, updatedAt: 0, ...o,
});

test('describeStatus: automatic names the green side, the waiting side and the next change', () => {
  const r = describeStatus(base({}), 0);
  assert.equal(r.tone, 'ok');
  assert.match(r.headline, /North\/South is GREEN/);
  assert.match(r.detail, /East\/West has 26 vehicles waiting \(longest wait 80 s\)/);
  assert.match(r.next, /10 s minimum green/);
  assert.match(describeStatus(base({ queues: { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 }, activeVehicles: [] }), 0).detail, /No vehicles are waiting on the red side/);
  assert.match(describeStatus(base({ actualState: 'NS_YELLOW' }), 0).next, /yellow lasts 5 s/);
});

test('describeStatus: emergency names the vehicle and how to release it', () => {
  const r = describeStatus(base({ mode: 'EMERGENCY', activeVehicles: [{ vehicleId: 'EMx1', direction: 'WEST', vehicleType: 'EMERGENCY', arrivedAt: 1, waitSec: 3 }] }), 0);
  assert.equal(r.tone, 'err');
  assert.match(r.headline, /EMx1 \(WEST\)/);
  assert.match(r.next, /Clear button next to EMx1/);
});

test('describeStatus: degraded gives the reason and the fix, manual gives holder and time left', () => {
  const d = describeStatus(base({ mode: 'DEGRADED', modeReason: 'NACK', controller: { behavior: 'ALWAYS_NACK', delayMs: 0 } }), 0);
  assert.match(d.detail, /refused/);
  assert.match(d.next, /set AUTO_ACK.*Return to automatic/);
  assert.match(describeStatus(base({ mode: 'DEGRADED', modeReason: 'NACK', controllerStatus: 'DEGRADED' }), 0).next, /Wait for its status to show ONLINE/);
  assert.match(describeStatus(base({ mode: 'DEGRADED', modeReason: 'NACK' }), 0).next, /ONLINE again/);
  const m = describeStatus(base({ mode: 'MANUAL', manual: { phase: 'EW', operatorId: 'op1', expiresAt: 65000 } }), 5000);
  assert.match(m.headline, /op1 holds green for East\/West/);
  assert.match(m.detail, /1:00/);
});

import { clearanceReport, conflictingGreens, pagesMatch, percentile, segmentsFromHistory, summarize, verdict } from '../src/evals/pure';
import type { HistoryItem } from '../src/api';

test('evals: percentile uses nearest rank', () => {
  const v = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(v, 50), 50);
  assert.equal(percentile(v, 95), 95);
  assert.equal(percentile(v, 99), 99);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 95), 0);
});

test('evals: verdict treats skipped steps as neither pass nor fail', () => {
  assert.equal(verdict([{ label: 'a', ok: true }, { label: 'b', ok: false, skipped: true }]), 'PASS');
  assert.equal(verdict([{ label: 'a', ok: true }, { label: 'b', ok: false }]), 'FAIL');
  assert.equal(verdict([{ label: 'b', ok: false, skipped: true }]), 'SKIP');
});

test('evals: conflicting greens needs green on both axes', () => {
  const s = { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } as const;
  assert.equal(conflictingGreens(s), false);
  assert.equal(conflictingGreens({ ...s, WEST: 'GREEN' }), true);
  assert.equal(conflictingGreens({ ...s, EAST: 'YELLOW' }), false);
});

const row = (id: number, t: number, actualState: string, eventType = 'STATE_CHANGED'): HistoryItem =>
  ({ id, junctionId: 'Q', eventType, direction: null, mode: 'AUTOMATIC', desiredState: 'ALL_RED', actualState, details: {}, createdAt: t }) as HistoryItem;

test('evals: durations come from audit rows, yellow then all red then green', () => {
  const items = [row(5, 17000, 'NS_GREEN'), row(4, 12000, 'ALL_RED'), row(3, 7000, 'EW_YELLOW'), row(2, 1000, 'EW_GREEN'), row(9, 1500, 'EW_GREEN', 'COMMAND_SENT')];
  const segs = segmentsFromHistory(items);
  assert.deepEqual(segs.map((s) => s.state), ['EW_GREEN', 'EW_YELLOW', 'ALL_RED', 'NS_GREEN']);
  const r = clearanceReport(segs);
  assert.deepEqual(r.clearances, [{ yellowMs: 5000, allRedMs: 5000, from: 'EW_YELLOW', to: 'NS_GREEN' }]);
  assert.equal(r.directGreenToGreen, 0);
});

test('evals: direct green to green and skipped yellow are counted', () => {
  const r = clearanceReport(segmentsFromHistory([row(1, 0, 'EW_GREEN'), row(2, 10, 'NS_GREEN'), row(3, 20, 'ALL_RED')]));
  assert.equal(r.directGreenToGreen, 1);
  assert.equal(r.greenSkippedYellow, 1);
  assert.equal(clearanceReport(segmentsFromHistory([row(1, 0, 'EW_GREEN'), row(2, 10, 'ALL_RED')])).greenSkippedYellow, 1);
});

test('evals: pagination detects repeats, wrong order and gaps', () => {
  assert.equal(pagesMatch([9, 8, 7, 6], [[9, 8], [7, 6]]).ok, true);
  assert.equal(pagesMatch([9, 8, 7, 6], [[9, 8], [8, 7]]).ok, false);
  assert.equal(pagesMatch([9, 8, 7, 6], [[9, 8], [7]]).ok, false);
  assert.equal(pagesMatch([9, 8, 7], [[8, 9]]).ok, false);
});

test('evals: summary counts info cards out of the total', () => {
  const s = summarize([{ status: 'PASS', ms: 5 }, { status: 'FAIL', ms: 7 }, { status: 'INFO', ms: 0 }, { status: 'NEEDS_TOKEN', ms: 1 }]);
  assert.deepEqual(s, { passed: 1, failed: 1, skipped: 0, needsToken: 1, scored: 3, totalMs: 13 });
});

// ---- automatic departures: vehicles leave only when their REAL (actual) light is green ----
import { pickDepartures } from '../src/sim';
import type { Snapshot } from '../src/api';

const mkSnap = (actual: Record<string, string>, vehicles: Array<[string, string, string, number]>): Snapshot =>
  ({
    id: 'A', mode: 'AUTOMATIC', pendingCommand: null, actualSignals: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED', ...actual },
    desiredSignals: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED', ...actual },
    activeVehicles: vehicles.map(([vehicleId, direction, vehicleType, arrivedAt]) => ({ vehicleId, direction, vehicleType, arrivedAt, waitSec: 0 })),
  }) as unknown as Snapshot;

test('pickDepartures: nobody leaves on red or yellow', () => {
  const s = mkSnap({ NORTH: 'YELLOW' }, [['a', 'NORTH', 'TRUCK', 1], ['b', 'EAST', 'TRUCK', 2]]);
  assert.deepEqual(pickDepartures(s, {}, 10_000, 1500, new Set()), []);
});

test('pickDepartures: one vehicle per green approach, emergencies first, then oldest', () => {
  const s = mkSnap({ NORTH: 'GREEN', SOUTH: 'GREEN' }, [
    ['n-old', 'NORTH', 'TRUCK', 1], ['n-em', 'NORTH', 'EMERGENCY', 5], ['s1', 'SOUTH', 'FORKLIFT', 2], ['e1', 'EAST', 'TRUCK', 0],
  ]);
  const got = pickDepartures(s, {}, 10_000, 1500, new Set()).map((v) => v.vehicleId).sort();
  assert.deepEqual(got, ['n-em', 's1']);
});

test('pickDepartures: respects the headway per approach and skips clears already in flight', () => {
  const s = mkSnap({ EAST: 'GREEN' }, [['e1', 'EAST', 'TRUCK', 1], ['e2', 'EAST', 'TRUCK', 2]]);
  assert.deepEqual(pickDepartures(s, { EAST: 9_000 }, 10_000, 1500, new Set()), []); // only 1000 ms since the last one
  assert.deepEqual(pickDepartures(s, { EAST: 8_000 }, 10_000, 1500, new Set()).map((v) => v.vehicleId), ['e1']);
  assert.deepEqual(pickDepartures(s, {}, 10_000, 1500, new Set(['e1'])).map((v) => v.vehicleId), ['e2']);
});

test('pickDepartures: never departs while DEGRADED or when the junction is unknown', () => {
  const s = { ...mkSnap({ NORTH: 'GREEN' }, [['a', 'NORTH', 'TRUCK', 1]]), mode: 'DEGRADED' } as Snapshot;
  assert.deepEqual(pickDepartures(s, {}, 10_000, 1500, new Set()), []);
});

test('pickDepartures: nobody leaves once the server asked for another colour or a command is in flight', () => {
  const s = mkSnap({ EAST: 'GREEN' }, [['e1', 'EAST', 'TRUCK', 1]]);
  const asked = { ...s, desiredSignals: { ...s.desiredSignals, EAST: 'YELLOW' } } as Snapshot;
  assert.deepEqual(pickDepartures(asked, {}, 10_000, 1500, new Set()), []);
  const pending = { ...s, pendingCommand: { commandId: 'x', state: 'EW_YELLOW', purpose: 'TRANSITION' } } as Snapshot;
  assert.deepEqual(pickDepartures(pending, {}, 10_000, 1500, new Set()), []);
});

// ---- long lists ----
import { orderVehicles, sliceList } from '../src/list';
import type { ActiveVehicle } from '../src/api';

test('list: emergencies first, then longest wait; slices to ten with a hidden count', () => {
  const vs = Array.from({ length: 37 }, (_, i): ActiveVehicle => ({ vehicleId: `v${i}`, direction: 'EAST', vehicleType: i === 30 ? 'EMERGENCY' : 'TRUCK', arrivedAt: i, waitSec: i }));
  const ordered = orderVehicles(vs);
  assert.equal(ordered[0].vehicleId, 'v30');
  assert.equal(ordered[1].vehicleId, 'v36');
  const s = sliceList(ordered, false);
  assert.deepEqual([s.shown.length, s.hidden, s.total], [10, 27, 37]);
  const all = sliceList(ordered, true);
  assert.deepEqual([all.shown.length, all.hidden], [37, 0]);
  assert.deepEqual(sliceList([1, 2], false).hidden, 0);
});

// ---- live evaluation matrix ----
import { auditStats, feedSample, matrixRows, newAcc, newTally, pick, stressRows, tallyCall, tallyIdem } from '../src/metrics';

const snapAt = (o: Partial<Snapshot>, t: number): Snapshot => base({ serverTime: t, ...o });

test('metrics: conflicts, lowest queue and red waits come from samples', () => {
  let a = newAcc();
  a = feedSample(a, snapAt({}, 1000));
  a = feedSample(a, snapAt({ desiredSignals: { NORTH: 'GREEN', SOUTH: 'RED', EAST: 'GREEN', WEST: 'RED' } }, 2000));
  assert.deepEqual([a.checked, a.violDesired, a.violActual], [2, 1, 0]);
  assert.equal(a.minQueue, 0);
  assert.equal(a.maxRed.EAST, 1000); // east has 20 waiting while not green: seen at 1000 and 2000
  const rows = matrixRows({ acc: a, audit: null, tally: newTally(), elapsedMs: 5000 });
  assert.equal(rows.find((r) => r.id === 'conflict')?.status, 'FAIL');
  assert.equal(rows.find((r) => r.id === 'sequence')?.status, 'WAITING');
  assert.equal(rows.find((r) => r.id === 'idempotency')?.status, 'WAITING');
});

test('metrics: emergency response is measured to its first green and never twice', () => {
  const em = (dir: 'EAST'): ActiveVehicle => ({ vehicleId: 'EM1', direction: dir, vehicleType: 'EMERGENCY', arrivedAt: 1000, waitSec: 0 });
  let a = newAcc();
  a = feedSample(a, snapAt({ activeVehicles: [em('EAST')] }, 2000));
  assert.equal(a.emResponses.length, 0);
  const green = { EAST: 'GREEN', WEST: 'GREEN', NORTH: 'RED', SOUTH: 'RED' } as const;
  a = feedSample(a, snapAt({ activeVehicles: [em('EAST')], actualSignals: green }, 8500));
  a = feedSample(a, snapAt({ activeVehicles: [em('EAST')], actualSignals: green }, 9500));
  assert.deepEqual(a.emResponses, [7500]);
  assert.equal(matrixRows({ acc: a, audit: null, tally: newTally(), elapsedMs: 0 }).find((r) => r.id === 'emergency')?.status, 'PASS');
});

test('metrics: an emergency first seen already on green is not timed (it was served before we looked)', () => {
  const em: ActiveVehicle = { vehicleId: 'EM2', direction: 'EAST', vehicleType: 'EMERGENCY', arrivedAt: 1000, waitSec: 0 };
  const green = { EAST: 'GREEN', WEST: 'GREEN', NORTH: 'RED', SOUTH: 'RED' } as const;
  const a = feedSample(newAcc(), snapAt({ activeVehicles: [em], actualSignals: green }, 72_000));
  assert.deepEqual(a.emResponses, []);
  assert.equal(matrixRows({ acc: a, audit: null, tally: newTally(), elapsedMs: 0 }).find((r) => r.id === 'emergency')?.status, 'WAITING');
});

const hr = (id: number, createdAt: number, eventType: string, actualState = 'NS_GREEN', mode = 'AUTOMATIC'): HistoryItem =>
  ({ id, junctionId: 'A', eventType, direction: null, mode, desiredState: 'ALL_RED', actualState, details: {}, createdAt }) as HistoryItem;

test('metrics: audit rows give throughput, tombstones, degraded recovery and the clearance sequence', () => {
  const rows = [
    hr(1, 100, 'VEHICLE_ARRIVED'), hr(2, 200, 'VEHICLE_ARRIVED'), hr(3, 300, 'VEHICLE_CLEARED'), hr(4, 310, 'CLEARED_BEFORE_ARRIVED_TOMBSTONED'),
    hr(5, 1000, 'STATE_CHANGED', 'EW_YELLOW'), hr(6, 6000, 'STATE_CHANGED', 'ALL_RED'), hr(7, 8000, 'STATE_CHANGED', 'NS_GREEN'),
    hr(8, 9000, 'DEGRADED_ENTERED', 'ALL_RED', 'DEGRADED'), hr(9, 14000, 'DEGRADED_CLEARED'),
  ];
  const a = auditStats(rows, 0);
  assert.deepEqual([a.arrived, a.served, a.tombstones, a.degradedEntered, a.recoveriesMs], [2, 1, 1, 1, [5000]]);
  assert.deepEqual(a.clearance.clearances.map((c) => [c.yellowMs, c.allRedMs]), [[5000, 2000]]);
  assert.equal(auditStats(rows, 5000).arrived, 0);
  const out = matrixRows({ acc: newAcc(), audit: a, tally: newTally(), elapsedMs: 60_000 });
  assert.equal(out.find((r) => r.id === 'sequence')?.status, 'PASS');
  assert.match(out.find((r) => r.id === 'throughput')?.measured ?? '', /2 arrived, 1 served, 1\.0 per minute/);
  const short = auditStats([hr(1, 0, 'STATE_CHANGED', 'EW_YELLOW'), hr(2, 3000, 'STATE_CHANGED', 'ALL_RED'), hr(3, 5000, 'STATE_CHANGED', 'NS_GREEN')], 0);
  assert.equal(matrixRows({ acc: newAcc(), audit: short, tally: newTally(), elapsedMs: 0 }).find((r) => r.id === 'sequence')?.status, 'FAIL');
});

test('metrics: idempotency tally and latency percentiles', () => {
  let t = newTally();
  t = tallyIdem(t, 'duplicate', 'DUPLICATE_IGNORED');
  t = tallyIdem(t, 'stale', 'STALE_OUT_OF_ORDER_IGNORED');
  const ok = matrixRows({ acc: newAcc(), audit: null, tally: t, elapsedMs: 0 });
  assert.equal(ok.find((r) => r.id === 'idempotency')?.status, 'PASS');
  assert.equal(matrixRows({ acc: newAcc(), audit: null, tally: tallyIdem(t, 'duplicate', 'ENQUEUED'), elapsedMs: 0 }).find((r) => r.id === 'idempotency')?.status, 'FAIL');
  for (let i = 0; i < 10; i++) t = tallyCall(t, 20 + i, 200);
  assert.equal(matrixRows({ acc: newAcc(), audit: null, tally: t, elapsedMs: 0 }).find((r) => r.id === 'latency')?.status, 'PASS');
  t = tallyCall(t, 10, 500);
  assert.equal(matrixRows({ acc: newAcc(), audit: null, tally: t, elapsedMs: 0 }).find((r) => r.id === 'latency')?.status, 'FAIL');
  assert.equal(tallyCall(newTally(), 5, 0, 3).errors5xx, 1);
  assert.equal([1, 2, 3, 4].reduce((tt) => tallyCall(tt, 1, 200, 3), newTally()).latencies.length, 3);
});

test('metrics: stress rows need one first-time outcome per event id and no 5xx', () => {
  const good = [
    { name: 'a', status: 200, code: 'ENQUEUED', eventId: 'e1' }, { name: 'b', status: 200, code: 'DUPLICATE_IGNORED', eventId: 'e1' },
    { name: 'c', status: 409, code: 'EMERGENCY_ACTIVE' },
  ];
  assert.deepEqual(stressRows(good).map((r) => r.status), ['PASS', 'PASS']);
  assert.deepEqual(stressRows([...good, { name: 'd', status: 500, code: 'X' }]).map((r) => r.status), ['FAIL', 'PASS']);
  assert.equal(stressRows([{ name: 'a', status: 200, code: 'ENQUEUED', eventId: 'e1' }, { name: 'b', status: 200, code: 'ENQUEUED', eventId: 'e1' }])[1].status, 'FAIL');
  assert.deepEqual(stressRows([]).map((r) => r.status), ['WAITING', 'WAITING']);
  assert.deepEqual(pick(matrixRows({ acc: newAcc(), audit: null, tally: newTally(), elapsedMs: 0 }), ['conflict', 'nope']).map((r) => r.id), ['conflict']);
});

test('metrics: time spent waiting for an older emergency on the other side is not counted against the junction', () => {
  const n: ActiveVehicle = { vehicleId: 'EMN', direction: 'NORTH', vehicleType: 'EMERGENCY', arrivedAt: 1000, waitSec: 0 };
  const e: ActiveVehicle = { vehicleId: 'EME', direction: 'EAST', vehicleType: 'EMERGENCY', arrivedAt: 1500, waitSec: 0 };
  const ns = { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } as const;
  const ew = { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN', WEST: 'GREEN' } as const;
  const red = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' } as const;
  let a = newAcc();
  a = feedSample(a, snapAt({ activeVehicles: [n, e], actualSignals: red }, 2000));
  a = feedSample(a, snapAt({ activeVehicles: [n, e], actualSignals: ns }, 3000)); // north served, east blocked 1 s
  a = feedSample(a, snapAt({ activeVehicles: [n, e], actualSignals: ns }, 30_000)); // east blocked 27 s more
  a = feedSample(a, snapAt({ activeVehicles: [e], actualSignals: red }, 32_000)); // the older one left: the switch is the junction's own time
  a = feedSample(a, snapAt({ activeVehicles: [e], actualSignals: ew }, 39_000));
  assert.deepEqual(a.emResponses, [2000, 9500]); // 39000 - 1500 - 28000 for east, instead of 37500
  assert.equal(matrixRows({ acc: a, audit: null, tally: newTally(), elapsedMs: 0 }).find((r) => r.id === 'emergency')?.status, 'PASS');
});
