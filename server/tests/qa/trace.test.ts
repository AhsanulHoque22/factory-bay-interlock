// Requirement-trace gap tests added by the QA stage (HTTP level where it makes sense).
import { describe, expect, it } from 'vitest';
import { apply, createJunctionState } from '../../src/domain';
import type { Effect } from '../../src/domain';
import { ev, history, makeApp, type TestApp } from '../helpers/app';

const post = (t: TestApp, e: Record<string, unknown>) => t.call('POST', '/api/telemetry/events', e);
const snap = async (t: TestApp) => (await t.call('GET', '/api/junctions/A')).body;
const fresh = async () => {
  const t = await makeApp();
  await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
  return t;
};

describe('spec 3A/3B: vehicle priority (TRUCK > FORKLIFT > EMPLOYEE_VEHICLE) decides whether green switches', () => {
  // NS holds green with one EMPLOYEE_VEHICLE (score 4 + 10 hysteresis = 14). One vehicle waits on EAST.
  // After min-green a TRUCK (14 + wait) takes over; a FORKLIFT (8 + wait) or EMPLOYEE_VEHICLE (4 + wait) has not yet.
  it.each([
    ['TRUCK', true],
    ['FORKLIFT', false],
    ['EMPLOYEE_VEHICLE', false],
  ] as const)('one waiting %s on the other side switches the green: %s', async (type, switches) => {
    const t = await fresh();
    await post(t, ev({ vehicle_id: 'n', vehicle_type: 'EMPLOYEE_VEHICLE', direction: 'NORTH' }));
    await t.clock.advance(2500);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
    await post(t, ev({ vehicle_id: 'e', vehicle_type: type, direction: 'EAST' }));
    await t.clock.advance(11_500);
    const s = await snap(t);
    if (switches) expect(s.actualState).not.toBe('NS_GREEN');
    else expect(s.actualState).toBe('NS_GREEN');
  });
});

describe('FINDING: the first arrival freezes the target during the idle all-red hold', () => {
  // Production behaviour (settleAllRed): `else if (st.targetPhase) want = st.targetPhase`. The first arrival on an idle
  // ALL_RED junction sets targetPhase, so a much heavier queue arriving within the 2 s hold is never re-scored.
  it.fails('three trucks on EAST arriving 1 ms after one employee vehicle on NORTH should win the first green', async () => {
    const t = await fresh();
    await post(t, ev({ vehicle_id: 'n', vehicle_type: 'EMPLOYEE_VEHICLE', direction: 'NORTH' }));
    for (let i = 0; i < 3; i++) await post(t, ev({ vehicle_id: `t${i}`, vehicle_type: 'TRUCK', direction: 'EAST' }));
    await t.clock.advance(2500);
    expect((await snap(t)).actualState).toBe('EW_GREEN');
  });
});

describe('spec 3C over HTTP: emergency versus manual', () => {
  it('an emergency during MANUAL revokes the lease, preempts, and the mode returns to AUTOMATIC when it clears', async () => {
    const t = await fresh();
    await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'op' });
    await t.clock.advance(2600);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
    await post(t, ev({ vehicle_id: 'amb', vehicle_type: 'EMERGENCY', direction: 'WEST' }));
    let s = await snap(t);
    expect(s.mode).toBe('EMERGENCY');
    expect(s.manual).toBeNull();
    await t.clock.advance(9000);
    s = await snap(t);
    expect(s.actualState).toBe('EW_GREEN');
    const types = (await history(t)).map((h) => h.eventType);
    expect(types).toContain('MANUAL_PREEMPTED_BY_EMERGENCY');
    expect(types).toContain('EMERGENCY_PREEMPTION');
    const rej = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', operator_id: 'op' });
    expect(rej.status).toBe(409);
    expect(rej.body.error.code).toBe('EMERGENCY_ACTIVE');
    await post(t, ev({ vehicle_id: 'amb', event_type: 'VEHICLE_CLEARED', sequence_no: 2, direction: undefined }));
    expect((await snap(t)).mode).toBe('AUTOMATIC');
  });

  it('an emergency on the side that is already green holds it: no yellow, no command', async () => {
    const t = await fresh();
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2600);
    const before = (await history(t, 'A', '&event_type=COMMAND_SENT')).length;
    await post(t, ev({ vehicle_id: 'amb', vehicle_type: 'EMERGENCY', direction: 'SOUTH' }));
    await t.clock.advance(20_000);
    const s = await snap(t);
    expect(s.actualState).toBe('NS_GREEN');
    expect(s.mode).toBe('EMERGENCY');
    expect((await history(t, 'A', '&event_type=COMMAND_SENT')).length).toBe(before);
  });
});

describe('spec 3D over HTTP: controller replies', () => {
  it('OFFLINE posted to /api/controller/ack degrades the junction with ALL_RED desired', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2100);
    const s = await snap(t);
    const r = await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: s.pendingCommand.commandId, result: 'OFFLINE' });
    expect(r.body.applied).toBe(true);
    const d = await snap(t);
    expect(d).toMatchObject({ mode: 'DEGRADED', modeReason: 'OFFLINE', desiredState: 'ALL_RED' });
    expect(d.actualSignals).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
  });

  it('ACK with a divergent reported_state posted over HTTP is DIVERGENCE and never leads to a green', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2100);
    const s = await snap(t);
    await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: s.pendingCommand.commandId, result: 'ACK', reported_state: 'EW_GREEN' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'AUTO_ACK' });
    await t.clock.advance(20_000);
    const d = await snap(t);
    expect(d.mode).toBe('DEGRADED');
    expect(d.modeReason).toBe('DIVERGENCE');
    expect(d.desiredState).toBe('ALL_RED');
  });

  it('the failsafe never re-trips under a permanently NACKing controller: one DEGRADED_ENTERED, still DEGRADED', async () => {
    const t = await fresh();
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'ALWAYS_NACK' });
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(60_000);
    const d = await snap(t);
    expect(d.mode).toBe('DEGRADED');
    expect(d.desiredState).toBe('ALL_RED');
    expect((await history(t, 'A', '&event_type=DEGRADED_ENTERED')).length).toBe(1);
    expect(d.queues.NORTH).toBe(1); // telemetry is still recorded
    const sent = (await history(t, 'A', '&event_type=COMMAND_SENT')).filter((c) => c.details.purpose === 'FAILSAFE');
    expect(new Set(sent.map((c) => c.details.commandId)).size).toBe(1); // retries re-send the same id
    expect(sent.length).toBeGreaterThan(3);
  });

  it('the audit log has no mutating HTTP surface: PUT, DELETE and POST on history are 404', async () => {
    const t = await fresh();
    for (const m of ['PUT', 'DELETE', 'POST', 'PATCH'] as const) {
      const r = await t.app.inject({ method: m, url: '/api/junctions/A/history', payload: {} });
      expect(r.statusCode, m).toBeGreaterThanOrEqual(400);
      expect(r.statusCode, m).toBeLessThan(500);
    }
    expect((await history(t)).length).toBeGreaterThan(0);
  });
});

describe('F3: the command is committed before it is handed to the controller', () => {
  it('when controller.send runs, the pending command and its COMMAND_SENT audit row are already in the database', async () => {
    const t = await fresh();
    const seen: Array<{ cmd: string; persisted: string | undefined; audited: boolean }> = [];
    const real = t.controller.send.bind(t.controller);
    t.controller.send = (id, cmd, state) => {
      const st = t.store.loadJunction(id, { activeOnly: true });
      const rows = t.store.queryAudit(id, { eventType: 'COMMAND_SENT', limit: 500 }).items;
      seen.push({ cmd, persisted: st?.pending?.commandId, audited: rows.some((r: any) => r.details.commandId === cmd) });
      real(id, cmd, state);
    };
    await post(t, ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2600);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s, s.cmd).toMatchObject({ persisted: s.cmd, audited: true });
  });
});

describe('crash drill: the controller shows a different state after the restart', () => {
  it('after BOOT, an ACK reporting a live green is DIVERGENCE: DEGRADED, desired ALL_RED, and no green is ever issued', () => {
    const boot = apply(createJunctionState('A', 'A', 0), { kind: 'BOOT' }, 1000);
    const cmd = boot.effects.find((e): e is Extract<Effect, { kind: 'SEND' }> => e.kind === 'SEND')!;
    const r = apply(boot.state, { kind: 'ACK', reply: { commandId: cmd.commandId, result: 'ACK', reportedState: 'NS_GREEN' } }, 1200);
    expect(r.state).toMatchObject({ mode: 'DEGRADED', degradedReason: 'DIVERGENCE', desired: 'ALL_RED', actual: 'NS_GREEN' });
    const sent = r.effects.filter((e): e is Extract<Effect, { kind: 'SEND' }> => e.kind === 'SEND');
    expect(sent.map((s) => s.state)).toEqual(['ALL_RED']);
  });
});
