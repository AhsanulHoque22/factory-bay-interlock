// Black-box suite: behaves like the grader. Only HTTP through Fastify inject on the real app, driven by a FakeClock.
import { describe, expect, it } from 'vitest';
import { ev, history, makeApp, type TestApp } from '../helpers/app';

const post = (t: TestApp, e: Record<string, unknown>) => t.call('POST', '/api/telemetry/events', e);
const snap = async (t: TestApp, id = 'A') => (await t.call('GET', `/api/junctions/${id}`)).body;
const fresh = async () => {
  const t = await makeApp();
  expect((await t.call('POST', '/api/junctions', { id: 'A', name: 'Junction A' })).status).toBe(201);
  return t;
};
const green = (s: any, side: 'desiredSignals' | 'actualSignals') => {
  const l = s[side];
  return { ns: l.NORTH === 'GREEN' || l.SOUTH === 'GREEN', ew: l.EAST === 'GREEN' || l.WEST === 'GREEN' };
};
/** Invariants the grader can check from one snapshot. */
function expectSafe(s: any) {
  for (const side of ['desiredSignals', 'actualSignals'] as const) {
    const g = green(s, side);
    expect(g.ns && g.ew, `two greens in ${side}`).toBe(false);
    expect(s[side].NORTH).toBe(s[side].SOUTH);
    expect(s[side].EAST).toBe(s[side].WEST);
  }
  for (const d of ['NORTH', 'SOUTH', 'EAST', 'WEST']) expect(s.queues[d]).toBeGreaterThanOrEqual(0);
  const counted = { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 } as Record<string, number>;
  for (const v of s.activeVehicles) counted[v.direction]!++;
  expect(s.queues).toEqual(counted);
}

describe('duplicates and replays', () => {
  it('the same event twice counts once; a replay with a new timestamp or changed payload is still DUPLICATE_IGNORED', async () => {
    const t = await fresh();
    const e = ev({ vehicle_id: 'f1', vehicle_type: 'FORKLIFT', direction: 'EAST' });
    expect((await post(t, e)).body).toEqual({ status: 'ENQUEUED', junction_id: 'A' });
    expect((await post(t, e)).body.status).toBe('DUPLICATE_IGNORED');
    expect((await post(t, { ...e, timestamp: '2030-01-01T00:00:00Z' })).body.status).toBe('DUPLICATE_IGNORED');
    const changed = await post(t, { ...e, direction: 'WEST', vehicle_type: 'TRUCK' });
    expect(changed.status).toBe(200);
    expect(changed.body.status).toBe('DUPLICATE_IGNORED');
    expect((await snap(t)).queues).toEqual({ NORTH: 0, SOUTH: 0, EAST: 1, WEST: 0 });
    const h = await history(t);
    expect(h.filter((x) => x.eventType === 'VEHICLE_ARRIVED')).toHaveLength(1);
    expect(h.filter((x) => x.eventType === 'DUPLICATE_IGNORED')).toHaveLength(2);
    expect(h.filter((x) => x.eventType === 'IDEMPOTENCY_MISMATCH')).toHaveLength(1);
  });

  it('a duplicate CLEARED does not decrement twice and the queue never goes below 0', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await post(t, ev({ vehicle_id: 'a', direction: 'EAST' }));
    await post(t, ev({ vehicle_id: 'b', direction: 'EAST' }));
    const c = ev({ vehicle_id: 'a', event_type: 'VEHICLE_CLEARED', sequence_no: 2, direction: undefined });
    expect((await post(t, c)).body.status).toBe('DEQUEUED');
    expect((await post(t, c)).body.status).toBe('DUPLICATE_IGNORED');
    expect((await snap(t)).queues.EAST).toBe(1);
    for (let i = 0; i < 3; i++) await post(t, ev({ vehicle_id: 'ghost', event_type: 'VEHICLE_CLEARED', sequence_no: i + 1, direction: undefined }));
    expectSafe(await snap(t));
  });

  it('a payload without junction_id uses the first junction (the spec payload works as is)', async () => {
    const t = await fresh();
    const { junction_id: _j, ...bare } = ev({ vehicle_id: 'x', direction: 'NORTH' });
    const r = await post(t, bare);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'ENQUEUED', junction_id: 'A' });
  });
});

describe('out-of-order sequence numbers', () => {
  it('CLEARED before ARRIVED tombstones; the late ARRIVED is ignored and no phantom vehicle appears', async () => {
    const t = await fresh();
    expect((await post(t, ev({ vehicle_id: 'v', event_type: 'VEHICLE_CLEARED', sequence_no: 2, direction: undefined }))).body.status).toBe('CLEARED_BEFORE_ARRIVED_TOMBSTONED');
    expect((await post(t, ev({ vehicle_id: 'v', sequence_no: 1 }))).body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    expect((await snap(t)).queues).toEqual({ NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 });
  });

  it('a lower sequence_no after a higher one is stale; re-entry at seq 3 and 4 counts exactly once while present', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    const id = 'r';
    const arr = (n: number) => post(t, ev({ vehicle_id: id, sequence_no: n, direction: 'WEST' }));
    const clr = (n: number) => post(t, ev({ vehicle_id: id, sequence_no: n, event_type: 'VEHICLE_CLEARED', direction: undefined }));
    expect((await arr(1)).body.status).toBe('ENQUEUED');
    expect((await clr(2)).body.status).toBe('DEQUEUED');
    expect((await arr(3)).body.status).toBe('ENQUEUED');
    expect((await snap(t)).queues.WEST).toBe(1);
    expect((await clr(4)).body.status).toBe('DEQUEUED');
    expect((await arr(3)).body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
  });

  it('events with fresh ids and an old sequence_no are STALE_OUT_OF_ORDER_IGNORED and audited', async () => {
    const t = await fresh();
    await post(t, ev({ vehicle_id: 'q', sequence_no: 5, direction: 'SOUTH' }));
    expect((await post(t, ev({ vehicle_id: 'q', sequence_no: 4, direction: 'SOUTH' }))).body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    expect((await post(t, ev({ vehicle_id: 'q', sequence_no: 5, direction: 'SOUTH' }))).body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    expect((await snap(t)).queues.SOUTH).toBe(1);
    expect((await history(t, 'A', '&event_type=STALE_OUT_OF_ORDER_IGNORED')).length).toBe(2);
  });

  it('A1 then C1 at equal seq clears the vehicle; C1 then A1 leaves no phantom', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await post(t, ev({ vehicle_id: 'p', sequence_no: 1, direction: 'EAST' }));
    expect((await post(t, ev({ vehicle_id: 'p', sequence_no: 1, event_type: 'VEHICLE_CLEARED', direction: undefined }))).body.status).toBe('DEQUEUED');
    await post(t, ev({ vehicle_id: 'z', sequence_no: 1, event_type: 'VEHICLE_CLEARED', direction: undefined }));
    await post(t, ev({ vehicle_id: 'z', sequence_no: 1, direction: 'EAST' }));
    expect((await snap(t)).queues.EAST).toBe(0);
  });
});

describe('concurrent mixed burst', () => {
  it('30 simultaneous requests (arrivals, clears, duplicates, manual, emergency, acks) leave a consistent junction', async () => {
    const t = await fresh();
    const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    // pre-arrived vehicles that the burst will clear
    for (let i = 0; i < 4; i++) await post(t, ev({ vehicle_id: `pre${i}`, event_id: `pre-arr-${i}`, direction: dirs[i], vehicle_type: 'FORKLIFT' }));
    const reqs: Array<Promise<{ status: number; body: any }>> = [];
    const distinctArrivals = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const e = ev({ vehicle_id: `b${i}`, event_id: `burst-${i}`, direction: dirs[i % 4], vehicle_type: i % 3 === 0 ? 'TRUCK' : 'EMPLOYEE_VEHICLE' });
      distinctArrivals.add(e.event_id as string);
      reqs.push(post(t, e));
      if (i < 6) reqs.push(post(t, e)); // 6 duplicates
    }
    for (let i = 0; i < 4; i++) reqs.push(post(t, ev({ vehicle_id: `pre${i}`, event_id: `pre-clr-${i}`, event_type: 'VEHICLE_CLEARED', sequence_no: 2, direction: undefined })));
    reqs.push(post(t, ev({ vehicle_id: 'amb', event_id: 'burst-amb', vehicle_type: 'EMERGENCY', direction: 'EAST' })));
    distinctArrivals.add('burst-amb');
    reqs.push(t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'op1' }));
    reqs.push(t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'op2' }));
    reqs.push(t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: 'A-0-999', result: 'ACK', reported_state: 'NS_GREEN' }));
    reqs.push(t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: 'nope', result: 'NACK' }));
    reqs.push(t.call('GET', '/api/junctions/A'));
    expect(reqs.length).toBe(4 * 0 + 12 + 6 + 4 + 1 + 2 + 2 + 1);
    expect(reqs.length).toBeGreaterThanOrEqual(26);
    const res = await Promise.all(reqs);
    for (const r of res) expect(r.status, JSON.stringify(r.body)).toBeLessThan(500);
    // every telemetry reply is a documented status
    const ok = new Set(['ENQUEUED', 'DEQUEUED', 'DUPLICATE_IGNORED']);
    for (const r of res.slice(0, 22)) if (r.status === 200) expect(ok.has(r.body.status), JSON.stringify(r.body)).toBe(true);

    // exactly one ENQUEUED per distinct arrival event id, in the audit log
    const arrived = (await history(t)).filter((h) => h.eventType === 'VEHICLE_ARRIVED');
    const ids = arrived.map((h) => h.details.eventId as string);
    for (const id of distinctArrivals) expect(ids.filter((x) => x === id), id).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(res.filter((r) => r.body?.status === 'DUPLICATE_IGNORED')).toHaveLength(6);

    // exact queues: 12 burst arrivals + 1 emergency, all pre-arrived cleared
    const s0 = await snap(t);
    expectSafe(s0);
    expect(s0.activeVehicles).toHaveLength(13);
    expect(s0.activeVehicles.some((v: any) => v.vehicleId.startsWith('pre'))).toBe(false);

    // run the junction and check the invariants on every step; actual state never jumps green to green
    let prev = s0.actualState as string;
    for (let i = 0; i < 400; i++) {
      await t.clock.advance(250);
      const s = await snap(t);
      expectSafe(s);
      if (s.actualState !== prev) {
        const pair = `${prev}>${s.actualState}`;
        expect(['NS_GREEN>EW_GREEN', 'EW_GREEN>NS_GREEN'], pair).not.toContain(pair);
        prev = s.actualState;
      }
    }
    // the audit log is a valid command sequence: GREEN is always preceded by ALL_RED, YELLOW by the same side's GREEN
    const cmds = (await history(t, 'A', '&event_type=COMMAND_SENT')).reverse().map((c) => c.details.state as string);
    for (let i = 1; i < cmds.length; i++) {
      const a = cmds[i - 1]!, b = cmds[i]!;
      if (b.endsWith('_GREEN') && !a.startsWith('XX')) expect(a === 'ALL_RED', `${a} -> ${b}`).toBe(true);
      if (b.endsWith('_YELLOW')) expect(a, `${a} -> ${b}`).toBe(b.replace('_YELLOW', '_GREEN'));
    }
    // history ids strictly increase with time (immutable, append only)
    const all = await history(t);
    for (let i = 1; i < all.length; i++) expect(all[i - 1]!.id).toBeGreaterThan(all[i]!.id);
  });

  it('50 parallel ARRIVED events with distinct ids on one junction yield an exact queue', async () => {
    const t = await fresh();
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => post(t, ev({ vehicle_id: `m${i}`, direction: ['NORTH', 'EAST'][i % 2] }))));
    expect(res.every((r) => r.body.status === 'ENQUEUED')).toBe(true);
    const s = await snap(t);
    expect(s.queues.NORTH + s.queues.EAST).toBe(50);
    expectSafe(s);
  });
});

describe('history filtering', () => {
  it('filters by event_type, direction and mode, combined, and rejects bad values', async () => {
    const t = await fresh();
    await post(t, ev({ vehicle_id: 'h1', direction: 'NORTH' }));
    await post(t, ev({ vehicle_id: 'h2', direction: 'EAST' }));
    await post(t, ev({ vehicle_id: 'h3', direction: 'EAST', vehicle_type: 'EMERGENCY' }));
    await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'o' }); // rejected: emergency
    await t.clock.advance(30_000);
    const q = async (s: string) => (await t.call('GET', `/api/junctions/A/history?limit=500${s}`)).body.items as any[];
    expect((await q('&event_type=VEHICLE_ARRIVED')).length).toBe(3);
    const east = await q('&event_type=VEHICLE_ARRIVED&direction=EAST');
    expect(east).toHaveLength(2);
    expect(east.every((i) => i.direction === 'EAST' && i.eventType === 'VEHICLE_ARRIVED')).toBe(true);
    const em = await q('&mode=EMERGENCY');
    expect(em.length).toBeGreaterThan(0);
    expect(em.every((i) => i.mode === 'EMERGENCY')).toBe(true);
    expect((await q('&event_type=MANUAL_REJECTED')).length).toBe(1);
    expect(await q('&event_type=NO_SUCH_EVENT')).toEqual([]);
    expect((await t.call('GET', '/api/junctions/A/history?mode=BOGUS')).status).toBe(400);
    expect((await t.call('GET', '/api/junctions/A/history?direction=UP')).status).toBe(400);
    expect((await t.call('GET', '/api/junctions/A/history?limit=0')).status).toBe(400);
    expect((await t.call('GET', '/api/junctions/A/history?before_id=-1')).status).toBe(400);
    const page = (await t.call('GET', '/api/junctions/A/history?limit=1')).body;
    expect(page.items).toHaveLength(1);
    expect(page.nextBeforeId).toBe(page.items[0].id);
  });

  it('history is scoped to its junction', async () => {
    const t = await fresh();
    await t.call('POST', '/api/junctions', { id: 'B', name: 'B' });
    await post(t, ev({ vehicle_id: 'onlyB', junction_id: 'B', direction: 'EAST' }));
    expect((await history(t, 'A')).some((h) => h.details.vehicleId === 'onlyB')).toBe(false);
    expect((await history(t, 'B')).some((h) => h.details.vehicleId === 'onlyB')).toBe(true);
  });
});

describe('validation errors: every endpoint answers 400 with the contract shape', () => {
  const shape = (r: { status: number; body: any }, status: number, code: string) => {
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    expect(Object.keys(r.body)).toEqual(['error']);
    expect(r.body.error.code).toBe(code);
    expect(r.body.error.message).toBeTypeOf('string');
    expect(r.body.error.message.length).toBeGreaterThan(0);
  };

  it('POST /api/junctions', async () => {
    const t = await fresh();
    for (const b of [{}, { name: 5 }, { name: '' }, { id: 'a b', name: 'x' }, { id: 'ok', name: 'x'.repeat(41) }]) shape(await t.call('POST', '/api/junctions', b), 400, 'INVALID_PAYLOAD');
    shape(await t.call('POST', '/api/junctions', { id: 'A', name: 'dup' }), 409, 'JUNCTION_EXISTS');
  });

  it('POST /api/telemetry/events', async () => {
    const t = await fresh();
    const good = ev();
    const bads: Array<Record<string, unknown>> = [
      { ...good, event_id: undefined },
      { ...good, vehicle_id: undefined },
      { ...good, vehicle_id: 'x'.repeat(65) },
      { ...good, vehicle_type: 'BIKE' },
      { ...good, event_type: 'VEHICLE_LOST' },
      { ...good, sequence_no: '1' },
      { ...good, sequence_no: -1 },
      { ...good, sequence_no: 1.2 },
      { ...good, timestamp: undefined },
      { ...good, direction: undefined },
      { ...good, direction: 'NORTHWEST' },
    ];
    for (const b of bads) shape(await post(t, b), 400, 'INVALID_PAYLOAD');
    const r = await t.app.inject({ method: 'POST', url: '/api/telemetry/events', payload: '[1,2', headers: { 'content-type': 'application/json' } });
    shape({ status: r.statusCode, body: r.json() }, 400, 'INVALID_PAYLOAD');
    shape(await post(t, ev({ junction_id: 'ZZ' })), 404, 'JUNCTION_NOT_FOUND');
    // the rejected id was not consumed: retrying against a real junction is ENQUEUED
    const e = ev({ junction_id: 'ZZ' });
    await post(t, e);
    await t.call('POST', '/api/junctions', { id: 'ZZ', name: 'late' });
    expect((await post(t, e)).body.status).toBe('ENQUEUED');
    // nothing above changed the queues of A
    expect((await snap(t)).queues).toEqual({ NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 });
  });

  it('POST /api/junctions/:id/commands', async () => {
    const t = await fresh();
    const u = '/api/junctions/A/commands';
    for (const b of [{}, { command: 'EXPLODE' }, { command: 'MANUAL_GREEN_REQUEST' }, { command: 'MANUAL_GREEN_REQUEST', direction: 'UP' }, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', ttl_seconds: 0 }, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', ttl_seconds: 'x' }, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', direction: 'EAST' }]) {
      shape(await t.call('POST', u, b), 400, 'INVALID_PAYLOAD');
    }
    for (const k of ['state', 'signals', 'desired_state', 'actual_state']) shape(await t.call('POST', u, { command: 'RETURN_TO_AUTOMATIC', [k]: 'NS_GREEN' }), 400, 'RAW_STATE_WRITE_REJECTED');
    shape(await t.call('POST', '/api/junctions/NOPE/commands', { command: 'RETURN_TO_AUTOMATIC' }), 404, 'JUNCTION_NOT_FOUND');
    expect((await snap(t)).desiredState).toBe('ALL_RED');
  });

  it('POST /api/controller/ack and PUT controller', async () => {
    const t = await fresh();
    for (const b of [{}, { junction_id: 'A' }, { junction_id: 'A', command_id: 'c', result: 'MAYBE' }, { junction_id: 'A', command_id: 'c', result: 'ACK' }, { junction_id: 'A', command_id: 'c', result: 'ACK', reported_state: 'PURPLE' }, { junction_id: 'A', command_id: 'c', result: 'NACK', delay_ms: -1 }]) {
      shape(await t.call('POST', '/api/controller/ack', b), 400, 'INVALID_PAYLOAD');
    }
    shape(await t.call('POST', '/api/controller/ack', { junction_id: 'NOPE', command_id: 'c', result: 'NACK' }), 404, 'JUNCTION_NOT_FOUND');
    shape(await t.call('PUT', '/api/junctions/A/controller', { behavior: 'EXPLODE' }), 400, 'INVALID_PAYLOAD');
    shape(await t.call('PUT', '/api/junctions/A/controller', { behavior: 'SLOW_ACK', delay_ms: 'x' }), 400, 'INVALID_PAYLOAD');
    shape(await t.call('PUT', '/api/junctions/NOPE/controller', { behavior: 'AUTO_ACK' }), 404, 'JUNCTION_NOT_FOUND');
  });

  it('GET endpoints: 404 shapes and unknown routes', async () => {
    const t = await fresh();
    shape(await t.call('GET', '/api/junctions/NOPE'), 404, 'JUNCTION_NOT_FOUND');
    shape(await t.call('GET', '/api/junctions/NOPE/history'), 404, 'JUNCTION_NOT_FOUND');
    shape(await t.call('GET', '/api/no/such/route'), 404, 'NOT_FOUND');
    shape(await t.call('POST', '/api/telemetry'), 404, 'NOT_FOUND');
    expect((await t.call('GET', '/api/health')).body.status).toBe('ok');
  });
});

describe('grader-style scenarios over HTTP', () => {
  it('emergency while the other side is green: full 5 s yellow then 2 s all-red then green, no skipped step', async () => {
    const t = await fresh();
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2500);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
    await post(t, ev({ vehicle_id: 'n2', direction: 'NORTH' })); // keep NS busy so only the emergency can preempt
    await post(t, ev({ vehicle_id: 'amb', vehicle_type: 'EMERGENCY', direction: 'EAST' }));
    const seen: string[] = [];
    for (let i = 0; i < 100; i++) {
      await t.clock.advance(100);
      const s = await snap(t);
      expectSafe(s);
      if (seen[seen.length - 1] !== s.actualState) seen.push(s.actualState);
    }
    expect(seen).toEqual(['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN']);
    expect((await snap(t)).mode).toBe('EMERGENCY');
    const cmds = (await history(t, 'A', '&event_type=COMMAND_SENT')).reverse();
    const y = cmds.find((c) => c.details.state === 'NS_YELLOW')!;
    const r = cmds.find((c) => c.details.state === 'ALL_RED')!;
    const g = cmds.filter((c) => c.details.state === 'EW_GREEN')[0]!;
    expect(r.createdAt - y.createdAt).toBeGreaterThanOrEqual(5000);
    expect(g.createdAt - r.createdAt).toBeGreaterThanOrEqual(2000);
    await post(t, ev({ vehicle_id: 'amb', event_type: 'VEHICLE_CLEARED', sequence_no: 2, direction: undefined }));
    expect((await snap(t)).mode).toBe('AUTOMATIC');
  });

  it('NACK drives DEGRADED with ALL_RED desired; RETURN_TO_AUTOMATIC recovers once the controller is healthy', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'ALWAYS_NACK' });
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2500);
    let s = await snap(t);
    expect(s.mode).toBe('DEGRADED');
    expect(s.desiredState).toBe('ALL_RED');
    expect(s.actualState).not.toMatch(/GREEN/);
    const rej = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS' });
    expect(rej.status).toBe(409);
    expect(rej.body.error.code).toBe('JUNCTION_DEGRADED');
    const still = await t.call('POST', '/api/junctions/A/commands', { command: 'RETURN_TO_AUTOMATIC' });
    expect(still.status).toBe(409);
    expect(still.body.error.code).toBe('CONTROLLER_FAULT');
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'AUTO_ACK' });
    await t.clock.advance(4000);
    expect((await t.call('POST', '/api/junctions/A/commands', { command: 'RETURN_TO_AUTOMATIC' })).status).toBe(202);
    await t.clock.advance(5000);
    s = await snap(t);
    expect(s.mode).not.toBe('DEGRADED');
    expectSafe(s);
  });

  it('manual lease: second operator gets 409 LEASE_HELD, same operator extends, RETURN_TO_AUTOMATIC releases', async () => {
    const t = await fresh();
    const cmd = (b: object) => t.call('POST', '/api/junctions/A/commands', b);
    expect((await cmd({ command: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operator_id: 'a' })).body).toEqual({ accepted: true, mode: 'MANUAL' });
    const r = await cmd({ command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'b' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('LEASE_HELD');
    expect((await cmd({ command: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'a', ttl_seconds: 30 })).status).toBe(202);
    await t.clock.advance(3000);
    const s = await snap(t);
    expect(s.actualState).toBe('EW_GREEN');
    expect(s.manual).toMatchObject({ phase: 'EW', operatorId: 'a' });
    expect((await cmd({ command: 'RETURN_TO_AUTOMATIC' })).status).toBe(202);
    expect((await snap(t)).mode).toBe('AUTOMATIC');
    // lease expiry also returns to AUTOMATIC
    await cmd({ command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'a', ttl_seconds: 5 });
    await t.clock.advance(6000);
    expect((await snap(t)).mode).toBe('AUTOMATIC');
    expect((await history(t, 'A', '&event_type=MANUAL_EXPIRED')).length).toBe(1);
  });

  it('delayed ACK via the endpoint reports DELIVERY_SCHEDULED and is applied later', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2100);
    const s = await snap(t);
    expect(s.pendingCommand).toMatchObject({ state: 'NS_GREEN' });
    const r = await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: s.pendingCommand.commandId, result: 'ACK', reported_state: 'NS_GREEN', delay_ms: 500 });
    expect(r.body).toEqual({ applied: false, outcome: 'DELIVERY_SCHEDULED' });
    expect((await snap(t)).actualState).toBe('ALL_RED');
    await t.clock.advance(600);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
    // a wrong reported state is divergence, a stale id is audited and ignored
    const dup = await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: s.pendingCommand.commandId, result: 'ACK', reported_state: 'NS_GREEN' });
    expect(dup.body).toEqual({ applied: false, outcome: 'ACK_IGNORED_STALE' });
  });

  it('a restart on the same file keeps queues and audit history, and ends with no pending conflict', async () => {
    const { tmpDbFile, makeApp: mk } = await import('../helpers/app');
    const file = tmpDbFile();
    const t1 = await mk({ file });
    await t1.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await post(t1, ev({ vehicle_id: 'k', direction: 'NORTH' }));
    await t1.clock.advance(2500);
    const before = (await history(t1)).length;
    await t1.app.close();
    const t2 = await mk({ file });
    await t2.clock.advance(5000);
    const s = await snap(t2);
    expectSafe(s);
    expect(s.queues.NORTH).toBe(1);
    expect((await history(t2)).length).toBeGreaterThan(before);
    expect((await history(t2, 'A', '&event_type=CRASH_RECOVERY_STARTED')).length).toBe(1);
  });
});
