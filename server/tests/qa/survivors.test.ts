// Tests added by the QA stage to kill mutants that survived the hand mutation run.
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, apply, canIssueGreen, createJunctionState } from '../../src/domain';
import type { Effect } from '../../src/domain';
import { ev, makeApp } from '../helpers/app';

const sends = (fx: Effect[]) => fx.filter((e): e is Extract<Effect, { kind: 'SEND' }> => e.kind === 'SEND');

describe('canIssueGreen needs desired = ALL_RED as well as actual = ALL_RED', () => {
  it('rejects when the desired state is not ALL_RED even though the lamps show ALL_RED', () => {
    const base = createJunctionState('A', 'A', 0);
    expect(canIssueGreen({ ...base, desired: 'EW_GREEN' }, 'NS', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, desired: 'NS_GREEN' }, 'NS', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, desired: 'EW_YELLOW' }, 'EW', 9999, DEFAULT_CONFIG)).toBe(false);
  });
});

describe('recovery honours the 2 s all-red hold even if the timer fires early', () => {
  it('a spurious ALL_RED_DONE one second after the recovery ACK is a NOOP; the genuine one clears DEGRADED', () => {
    const boot = apply(createJunctionState('A', 'A', 0), { kind: 'BOOT' }, 10_000);
    const cmd = sends(boot.effects)[0]!;
    const ack = apply(boot.state, { kind: 'ACK', reply: { commandId: cmd.commandId, result: 'ACK', reportedState: 'ALL_RED' } }, 10_200);
    expect(ack.state.mode).toBe('DEGRADED');
    const epoch = ack.state.epoch;
    const early = apply(ack.state, { kind: 'TIMER', timer: 'ALL_RED_DONE', epoch }, 11_200);
    expect(early.outcome.code).toBe('NOOP');
    expect(early.state.mode).toBe('DEGRADED');
    const early2 = apply(ack.state, { kind: 'TIMER', timer: 'ALL_RED_DONE', epoch }, 12_199);
    expect(early2.state.mode).toBe('DEGRADED');
    const done = apply(ack.state, { kind: 'TIMER', timer: 'ALL_RED_DONE', epoch }, 12_200);
    expect(done.state.mode).toBe('AUTOMATIC');
    expect(done.effects.some((e) => e.kind === 'AUDIT' && e.eventType === 'CRASH_RECOVERY_COMPLETE')).toBe(true);
  });
});

describe('CANCEL_TIMERS is honoured by the coordinator', () => {
  it('a NACK bumps the epoch and the superseded ACK_TIMEOUT timer is cancelled, not left armed', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n', direction: 'NORTH' }));
    await t.clock.advance(2100); // GREEN command pending: one ACK_TIMEOUT armed
    const s = (await t.call('GET', '/api/junctions/A')).body;
    expect(t.clock.pendingTimers()).toBe(1);
    await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: s.pendingCommand.commandId, result: 'NACK' });
    expect((await t.call('GET', '/api/junctions/A')).body.mode).toBe('DEGRADED');
    // failsafe: its own ACK_TIMEOUT + FAILSAFE_RETRY only. The old epoch's ACK_TIMEOUT must be gone.
    expect(t.clock.pendingTimers()).toBe(2);
  });
});

describe('transaction boundary: a failed write must not consume the event id', () => {
  it('if saving the junction throws, the processed_events row and audit rows roll back, and a retry is ENQUEUED', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const before = (await t.call('GET', '/api/junctions/A/history?limit=500')).body.items.length;
    const original = t.store.saveJunction.bind(t.store);
    let armed = true;
    t.store.saveJunction = ((...a: Parameters<typeof original>) => {
      if (armed) throw new Error('disk full');
      return original(...a);
    }) as typeof t.store.saveJunction;
    const e = ev({ vehicle_id: 'x', direction: 'EAST' });
    const failed = await t.call('POST', '/api/telemetry/events', e);
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');
    armed = false;
    expect((await t.call('GET', '/api/junctions/A/history?limit=500')).body.items.length).toBe(before);
    expect((await t.call('GET', '/api/junctions/A')).body.queues.EAST).toBe(0);
    const retry = await t.call('POST', '/api/telemetry/events', e);
    expect(retry.body.status).toBe('ENQUEUED');
    expect((await t.call('GET', '/api/junctions/A')).body.queues.EAST).toBe(1);
  });
});
