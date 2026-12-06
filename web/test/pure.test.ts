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
