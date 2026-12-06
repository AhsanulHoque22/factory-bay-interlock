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
