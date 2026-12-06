import { describe, expect, it } from 'vitest';
import { ev, history, makeApp, tmpDbFile } from '../helpers/app';
import { FakeClock } from '../helpers/fakeClock';

const snap = async (t: Awaited<ReturnType<typeof makeApp>>, id = 'A') => (await t.call('GET', `/api/junctions/${id}`)).body;

describe('clearance sequence end to end', () => {
  it('NS green, then EW with exact 5 s yellow and 2 s all-red holds, commands in order', async () => {
    const t = await makeApp();
    expect((await t.call('POST', '/api/junctions', { id: 'A', name: 'Junction A' })).status).toBe(201);
    const n1 = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1' }));
    expect(n1.body).toEqual({ status: 'ENQUEUED', junction_id: 'A' });
    await t.clock.advance(2000);
    await t.clock.advance(200);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
    // the green side empties and East arrives: switch early
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'e1', direction: 'EAST' }));
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
    await t.clock.advance(20_000);
    const s = await snap(t);
    expect(s.actualState).toBe('EW_GREEN');
    const cmds = (await history(t, 'A', '&event_type=COMMAND_SENT')).reverse();
    expect(cmds.map((c) => c.details.state)).toEqual(['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN']);
    const [, y, r, g] = cmds;
    expect(r!.createdAt - y!.createdAt).toBe(200 + 5000);
    expect(g!.createdAt - r!.createdAt).toBe(200 + 2000);
  });
});

describe('telemetry dedupe', () => {
  it('same id twice, different payload, timestamp-only change', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const e = ev({ event_id: 'dup1', direction: 'EAST' });
    expect((await t.call('POST', '/api/telemetry/events', e)).body.status).toBe('ENQUEUED');
    expect((await t.call('POST', '/api/telemetry/events', e)).body.status).toBe('DUPLICATE_IGNORED');
    expect((await t.call('POST', '/api/telemetry/events', { ...e, timestamp: '2030-01-01T00:00:00Z' })).body.status).toBe('DUPLICATE_IGNORED');
    const diff = await t.call('POST', '/api/telemetry/events', { ...e, direction: 'WEST' });
    expect(diff.status).toBe(200);
    expect(diff.body.status).toBe('DUPLICATE_IGNORED');
    const types = (await history(t)).map((h) => h.eventType);
    expect(types.filter((x) => x === 'DUPLICATE_IGNORED')).toHaveLength(2);
    expect(types.filter((x) => x === 'IDEMPOTENCY_MISMATCH')).toHaveLength(1);
    expect((await snap(t)).queues).toEqual({ NORTH: 0, SOUTH: 0, EAST: 1, WEST: 0 });
  });

  it('unknown junction is 404 and the event id is not recorded', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const e = ev({ event_id: 'late1', junction_id: 'ZZ' });
    const r = await t.call('POST', '/api/telemetry/events', e);
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('JUNCTION_NOT_FOUND');
    expect((await t.call('POST', '/api/telemetry/events', { ...e, junction_id: 'A' })).body.status).toBe('ENQUEUED');
  });

  it('missing junction_id defaults to the first junction; 404 when none exists', async () => {
    const t = await makeApp();
    const { junction_id: _j, ...noJ } = ev({ event_id: 'd1' });
    expect((await t.call('POST', '/api/telemetry/events', noJ)).status).toBe(404);
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/junctions', { id: 'B', name: 'B' });
    const r = await t.call('POST', '/api/telemetry/events', noJ);
    expect(r.body).toEqual({ status: 'ENQUEUED', junction_id: 'A' });
  });

  it('50 concurrent identical event ids produce exactly one ENQUEUED', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const e = ev({ event_id: 'same', direction: 'SOUTH' });
    const rs = await Promise.all(Array.from({ length: 50 }, () => t.call('POST', '/api/telemetry/events', e)));
    expect(rs.filter((r) => r.body.status === 'ENQUEUED')).toHaveLength(1);
    expect(rs.filter((r) => r.body.status === 'DUPLICATE_IGNORED')).toHaveLength(49);
    expect((await snap(t)).queues.SOUTH).toBe(1);
  });

  it('CLEARED racing ARRIVED with swapped sequence numbers ends consistent', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const [c, a] = await Promise.all([
      t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'X', event_type: 'VEHICLE_CLEARED', sequence_no: 2 })),
      t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'X', sequence_no: 1, direction: 'EAST' })),
    ]);
    expect(c.body.status).toBe('CLEARED_BEFORE_ARRIVED_TOMBSTONED');
    expect(a.body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    const s = await snap(t);
    expect(s.queues).toEqual({ NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 });
    expect(s.activeVehicles).toEqual([]);
  });
});

describe('controller faults', () => {
  it.each([
    ['ALWAYS_NACK', 'NACK', 300],
    ['OFFLINE', 'ACK_TIMEOUT', 3100],
    ['SLOW_ACK', 'ACK_TIMEOUT', 3100],
  ])('%s degrades the junction with ALL_RED desired and an audit trail', async (behavior, reason, wait) => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    expect((await t.call('PUT', '/api/junctions/A/controller', { behavior })).status).toBe(200);
    await t.call('POST', '/api/telemetry/events', ev());
    await t.clock.advance(2000);
    await t.clock.advance(wait);
    const s = await snap(t);
    expect(s.mode).toBe('DEGRADED');
    expect(s.modeReason).toBe(reason);
    expect(s.desiredState).toBe('ALL_RED');
    const types = (await history(t)).map((h) => h.eventType);
    expect(types).toContain('DEGRADED_ENTERED');
    expect(types).toContain(reason === 'NACK' ? 'NACK' : 'ACK_TIMEOUT');
  });

  it('RETURN_TO_AUTOMATIC clears a latched DEGRADED only once the controller is healthy', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'ALWAYS_NACK' });
    await t.call('POST', '/api/telemetry/events', ev());
    await t.clock.advance(2500);
    expect((await snap(t)).mode).toBe('DEGRADED');
    const bad = await t.call('POST', '/api/junctions/A/commands', { command: 'RETURN_TO_AUTOMATIC' });
    expect(bad.status).toBe(409);
    expect(bad.body.error.code).toBe('CONTROLLER_FAULT');
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'AUTO_ACK' });
    await t.clock.advance(3500); // failsafe retry is ACKed
    const ok = await t.call('POST', '/api/junctions/A/commands', { command: 'RETURN_TO_AUTOMATIC' });
    expect(ok.status).toBe(202);
    await t.clock.advance(2300);
    expect((await snap(t)).mode).not.toBe('DEGRADED');
    const types = (await history(t)).map((h) => h.eventType);
    expect(types).toContain('DEGRADED_CLEARED');
    expect(types).not.toContain('CRASH_RECOVERY_COMPLETE');
    const cleared = (await history(t)).find((h) => h.eventType === 'DEGRADED_CLEARED')!;
    expect(cleared.details.cause).toBe('OPERATOR');
  });
});

describe('operator policy', () => {
  it('lease conflict 409, same operator extends, emergency blocks manual', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const g = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operator_id: 'op1', ttl_seconds: 60 });
    expect(g.status).toBe(202);
    expect(g.body).toEqual({ accepted: true, mode: 'MANUAL' });
    const c = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'op2' });
    expect(c.status).toBe(409);
    expect(c.body.error.code).toBe('LEASE_HELD');
    expect((await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'op1' })).status).toBe(202);
    const s = await snap(t);
    expect(s.manual).toMatchObject({ phase: 'NS', operatorId: 'op1' });
    // emergency revokes the lease and takes the junction
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_type: 'EMERGENCY', direction: 'EAST' }));
    expect((await snap(t)).mode).toBe('EMERGENCY');
    const e = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'op3' });
    expect(e.status).toBe(409);
    expect(e.body.error.code).toBe('EMERGENCY_ACTIVE');
    await t.clock.advance(20_000);
    expect((await snap(t)).actualState).toBe('EW_GREEN');
    expect((await history(t)).map((h) => h.eventType)).toEqual(expect.arrayContaining(['EMERGENCY_PREEMPTION', 'MANUAL_PREEMPTED_BY_EMERGENCY']));
  });

  it('JUNCTION_DEGRADED for manual requests while degraded', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'ALWAYS_NACK' });
    await t.call('POST', '/api/telemetry/events', ev());
    await t.clock.advance(2500);
    const r = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('JUNCTION_DEGRADED');
  });
});

describe('controller ack endpoint', () => {
  it('unknown and stale command ids are audited, never a 500; delay_ms delivers later', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const r = await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: 'nope', result: 'ACK', reported_state: 'ALL_RED' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ applied: false, outcome: 'ACK_IGNORED_UNKNOWN_COMMAND' });
    expect((await history(t)).map((h) => h.eventType)).toContain('ACK_IGNORED');
    expect((await t.call('POST', '/api/controller/ack', { junction_id: 'ZZ', command_id: 'x', result: 'NACK' })).status).toBe(404);
    // MANUAL_ACK: drive by hand, with a delayed reply
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await t.call('POST', '/api/telemetry/events', ev());
    await t.clock.advance(2000);
    const pending = (await snap(t)).pendingCommand;
    expect(pending.state).toBe('NS_GREEN');
    const d = await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: pending.commandId, result: 'ACK', reported_state: 'NS_GREEN', delay_ms: 500 });
    expect(d.status).toBe(200);
    expect((await snap(t)).actualState).toBe('ALL_RED');
    await t.clock.advance(500);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
    const dup = await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: pending.commandId, result: 'ACK', reported_state: 'NS_GREEN' });
    expect(dup.body).toEqual({ applied: false, outcome: 'ACK_IGNORED_STALE' });
  });
});

describe('crash recovery', () => {
  it('after a hard drop mid-YELLOW, boot forces ALL_RED, recovers and audits', async () => {
    const file = tmpDbFile();
    const c1 = new FakeClock();
    const a = await makeApp({ file, clock: c1 });
    await a.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await a.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1' }));
    await c1.advance(2200);
    await a.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'e1', direction: 'EAST' }));
    await a.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
    await c1.advance(1200);
    expect((await snap(a)).actualState).toBe('NS_YELLOW');
    // no graceful shutdown: just open the same file again
    const c2 = new FakeClock(c1.now + 500);
    const b = await makeApp({ file, clock: c2 });
    const s = await snap(b);
    expect(s.desiredState).toBe('ALL_RED');
    expect(s.mode).toBe('DEGRADED');
    expect(s.modeReason).toBe('RECOVERY');
    expect(s.pendingCommand).toMatchObject({ state: 'ALL_RED', purpose: 'RECOVERY' });
    await c2.advance(200);
    await c2.advance(2000);
    expect((await snap(b)).mode).toBe('AUTOMATIC');
    const types = (await history(b)).map((h) => h.eventType);
    expect(types).toEqual(expect.arrayContaining(['CRASH_RECOVERY_STARTED', 'CRASH_RECOVERY_COMPLETE', 'DEGRADED_CLEARED']));
  });
});

describe('graceful close', () => {
  it('cancels every timer and closes the database', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/telemetry/events', ev());
    expect(t.clock.pendingTimers()).toBeGreaterThan(0);
    await t.app.close();
    expect(t.clock.pendingTimers()).toBe(0);
    expect(() => t.store.listJunctions()).toThrow();
  });
});

describe('yellow is never truncated through the persisted path', () => {
  class EarlyClock extends FakeClock {
    override setTimeout(fn: () => void, ms: number): unknown {
      // Never 0 for a positive delay: a same-instant re-arm would spin the virtual clock forever.
      return super.setTimeout(fn, ms > 0 ? Math.max(1, ms - 1) : 0);
    }
  }
  it('timers firing 1 ms early still give a full 5 s yellow and reach EW_GREEN', async () => {
    const t = await makeApp({ clock: new EarlyClock() });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1' }));
    await t.clock.advance(2500);
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'e1', direction: 'EAST' }));
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
    await t.clock.advance(30_000);
    expect((await snap(t)).actualState).toBe('EW_GREEN');
    const acks = (await history(t, 'A', '&event_type=STATE_CHANGED')).reverse();
    const yellow = acks.find((a) => a.details.to === 'NS_YELLOW')!;
    const red = acks.find((a) => a.details.to === 'ALL_RED')!;
    expect(red.createdAt - yellow.createdAt).toBeGreaterThanOrEqual(5000);
  });
});

describe('slow controller failsafe', () => {
  it('SLOW_ACK: the failsafe ACK lands despite retries, so RETURN_TO_AUTOMATIC is accepted', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'SLOW_ACK' });
    await t.call('POST', '/api/telemetry/events', ev());
    await t.clock.advance(2000 + 3100);
    expect((await snap(t)).mode).toBe('DEGRADED');
    await t.clock.advance(15_000);
    expect((await snap(t)).controllerStatus).toBe('ONLINE');
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'AUTO_ACK' });
    expect((await t.call('POST', '/api/junctions/A/commands', { command: 'RETURN_TO_AUTOMATIC' })).status).toBe(202);
  });
});

describe('controller and coordinator hygiene', () => {
  it('a throwing controller.send never turns a committed change into a 500; it is audited and the watchdog degrades', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    t.controller.send = () => {
      throw new Error('plc unreachable');
    };
    const r = await t.call('POST', '/api/telemetry/events', ev());
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ENQUEUED');
    await t.clock.advance(2000);
    expect((await history(t)).map((h) => h.eventType)).toContain('COMMAND_SEND_FAILED');
    await t.clock.advance(3100);
    expect((await snap(t)).mode).toBe('DEGRADED');
    expect((await snap(t)).modeReason).toBe('ACK_TIMEOUT');
  });

  it('commands are handed to the controller only after the group COMMIT, and in commit order', async () => {
    const t = await makeApp({ file: tmpDbFile() });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const log: string[] = [];
    const realSend = t.controller.send.bind(t.controller);
    t.controller.send = (id, cmd, state) => {
      // no open batch at send time: the COMMIT that made this command durable has already happened
      log.push(`send ${state} pending=${t.store.commitStats().pending}`);
      realSend(id, cmd, state);
    };
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1' }));
    log.length = 0;
    // the 2 s timer issues NS_GREEN; a telemetry request queued behind it is staged after it and sent after it
    const advance = t.clock.advance(2000);
    const queued = t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n2' }));
    await Promise.all([advance, queued]);
    expect(log).toContain('send NS_GREEN pending=0');
    expect(log.every((l) => l.endsWith('pending=0'))).toBe(true);
    const rows = t.store.queryAudit('A', { eventType: 'COMMAND_SENT', limit: 500 }).items.reverse();
    expect(rows.map((r) => r.details.state)).toEqual(log.map((l) => l.split(' ')[1]));
  });

  it('shutdown disposes the controller and later delayed replies are no-ops', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: 'x', result: 'ACK', reported_state: 'ALL_RED', delay_ms: 5000 });
    expect(t.clock.pendingTimers()).toBeGreaterThan(0);
    t.coordinator.shutdown();
    expect(t.clock.pendingTimers()).toBe(0);
    t.coordinator.deliverReplyLater('A', { commandId: 'x', result: 'NACK' }, 100);
    expect(t.clock.pendingTimers()).toBe(0);
    expect((await t.coordinator.handleReply('A', { commandId: 'x', result: 'NACK' })).code).toBe('NOOP');
    await expect(t.coordinator.operate('A', { command: 'RETURN_TO_AUTOMATIC' })).rejects.toMatchObject({ code: 'SHUTTING_DOWN' });
  });

  it('caps pending delayed ACKs per junction at 100 with 429 TOO_MANY_PENDING', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const body = { junction_id: 'A', command_id: 'x', result: 'NACK', delay_ms: 30_000 };
    for (let i = 0; i < 100; i++) expect((await t.call('POST', '/api/controller/ack', body)).status).toBe(200);
    const over = await t.call('POST', '/api/controller/ack', body);
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('TOO_MANY_PENDING');
    await t.clock.advance(31_000); // delivered: the slot frees up
    expect((await t.call('POST', '/api/controller/ack', body)).status).toBe(200);
  });
});

describe('limits and idempotency hygiene', () => {
  it('caps junctions at 50 with 409 JUNCTION_LIMIT', async () => {
    const t = await makeApp();
    for (let i = 0; i < 50; i++) expect((await t.call('POST', '/api/junctions', { name: `J${i}` })).status).toBe(201);
    const over = await t.call('POST', '/api/junctions', { name: 'one too many' });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('JUNCTION_LIMIT');
  });

  it('hashes the RESOLVED junction id: the same event with and without junction_id is a plain duplicate', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const { junction_id: _j, ...implicit } = ev({ event_id: 'same-event', direction: 'EAST' });
    expect((await t.call('POST', '/api/telemetry/events', implicit)).body.status).toBe('ENQUEUED');
    expect((await t.call('POST', '/api/telemetry/events', { ...implicit, junction_id: 'A' })).body.status).toBe('DUPLICATE_IGNORED');
    const types = (await history(t)).map((h) => h.eventType);
    expect(types).toContain('DUPLICATE_IGNORED');
    expect(types).not.toContain('IDEMPOTENCY_MISMATCH');
  });

  it('history limit above 500 is clamped to 500, not rejected', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (let i = 0; i < 520; i++) await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `v${i}`, direction: 'EAST', event_id: `lim${i}` }));
    const r = await t.call('GET', '/api/junctions/A/history?limit=100000');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(500);
    expect(r.body.nextBeforeId).not.toBeNull();
  });
});
