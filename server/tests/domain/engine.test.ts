import { describe, it, expect } from 'vitest';
import { apply, canIssueGreen, createJunctionState, scoreBreakdown, DEFAULT_CONFIG } from '../../src/domain';
import type { Direction, JunctionState, VehicleRecord, VehicleType } from '../../src/domain/types';
import { Simulator, makeInvariantChecker, type ControllerBehavior } from '../helpers/simulator';

const mk = (behavior?: ControllerBehavior) => {
  const s = new Simulator(behavior ? { behavior } : {});
  s.onStep = makeInvariantChecker();
  return s;
};
/** Fresh junction, one NORTH vehicle, run until NS_GREEN is actual. */
function nsGreen(s: Simulator, type: VehicleType = 'TRUCK', id = 'n1') {
  s.arrive(id, 'NORTH', type);
  s.advance(2500);
  expect(s.state.actual).toBe('NS_GREEN');
}
const sentStates = (s: Simulator) => s.sent.map((c) => c.state);
const rec = (id: string, direction: Direction, vehicleType: VehicleType, arrivedAt: number): VehicleRecord => ({
  vehicleId: id, direction, vehicleType, status: 'ACTIVE', lastSeq: 1, arrivedAt,
});

describe('createJunctionState', () => {
  it('starts safe: ALL_RED, AUTOMATIC, ONLINE, desired = actual', () => {
    const s = createJunctionState('B', 'Junction B', 123);
    expect(s).toMatchObject({ id: 'B', name: 'Junction B', mode: 'AUTOMATIC', controllerStatus: 'ONLINE', desired: 'ALL_RED', actual: 'ALL_RED', pending: null, manual: null, epoch: 0 });
    expect(s.vehicles).toEqual({});
  });
});

describe('normal sequence', () => {
  it('first arrival waits out the all-red hold, then GREEN only after a validated ACK', () => {
    const s = mk();
    const t0 = s.now;
    s.arrive('n1', 'NORTH');
    expect(s.sent).toEqual([]); // hold from creation has not elapsed
    s.advance(1999);
    expect(s.sent).toEqual([]);
    s.advance(1);
    expect(s.sent.map((c) => [c.at - t0, c.state])).toEqual([[2000, 'NS_GREEN']]);
    expect(s.state.actual).toBe('ALL_RED'); // not green until the ACK
    s.advance(200);
    expect(s.state.actual).toBe('NS_GREEN');
  });

  it('GREEN -> YELLOW (5 s after the yellow ACK) -> ALL_RED (2 s) -> GREEN, with command ids epoch-stamped', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1'); // green side empties: switch immediately
    s.advance(20_000);
    expect(sentStates(s)).toEqual(['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN']);
    const [, y, r, g] = s.sent;
    expect(r!.at - y!.at - 200).toBeGreaterThanOrEqual(5000);
    expect(g!.at - r!.at - 200).toBeGreaterThanOrEqual(2000);
    expect(s.sent.map((c) => c.commandId)).toEqual(['A-1-1', 'A-2-2', 'A-3-3', 'A-4-4']);
    expect(s.state.actual).toBe('EW_GREEN');
  });

  it('never mutates the state it is given', () => {
    const deepFreeze = <T>(o: T): T => {
      if (o && typeof o === 'object' && !Object.isFrozen(o)) {
        Object.freeze(o);
        Object.values(o as object).forEach(deepFreeze);
      }
      return o;
    };
    const s = mk();
    const orig = s.send.bind(s);
    s.send = (i) => { deepFreeze(s.state); return orig(i); };
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.manual('NS', 'op');
    s.advance(30_000);
    expect(s.state.epoch).toBeGreaterThan(0);
  });
});

describe('scheduler', () => {
  it('re-evaluates at MIN_GREEN_EXPIRED: East arrives during North min-green and is still served', () => {
    const s = mk();
    nsGreen(s, 'EMPLOYEE_VEHICLE');
    s.arrive('e1', 'EAST', 'TRUCK');
    s.arrive('e2', 'EAST', 'TRUCK');
    s.advance(9000); // t0+11.5s, still inside min-green (ends t0+12.2s)
    expect(sentStates(s)).toEqual(['NS_GREEN']);
    s.advance(1000);
    expect(sentStates(s)).toContain('NS_YELLOW');
    s.advance(15_000);
    expect(s.state.actual).toBe('EW_GREEN');
  });

  it('does not flip while hysteresis protects the current green', () => {
    const s = mk();
    nsGreen(s, 'TRUCK');
    s.arrive('e1', 'EAST', 'TRUCK'); // 14 + waiting vs 14 + 10 hysteresis
    s.advance(20_000);
    expect(sentStates(s)).toEqual(['NS_GREEN']);
  });

  it('starvation cap: a side waiting more than 60 s wins the next switch even against a heavier queue', () => {
    const s = mk();
    nsGreen(s, 'TRUCK');
    s.arrive('n2', 'NORTH', 'TRUCK');
    s.arrive('n3', 'NORTH', 'TRUCK');
    const t = s.now;
    s.arrive('e1', 'EAST', 'EMPLOYEE_VEHICLE');
    s.runUntil(t + 60_000);
    expect(sentStates(s)).toEqual(['NS_GREEN']);
    s.runUntil(t + 60_100);
    expect(sentStates(s)).toEqual(['NS_GREEN', 'NS_YELLOW']);
    s.advance(10_000);
    expect(s.state.actual).toBe('EW_GREEN');
  });

  it('both sides over the cap: longest wait wins, then higher score, then NS', () => {
    const base = createJunctionState('A', 'A', 0);
    const decide = (vehicles: VehicleRecord[]) => {
      const st: JunctionState = { ...base, vehicles: Object.fromEntries(vehicles.map((v) => [v.vehicleId, v])) };
      const r = apply(st, { kind: 'TIMER', timer: 'ALL_RED_DONE', epoch: 0 }, 100_000);
      const send = r.effects.find((e) => e.kind === 'SEND');
      return send && send.kind === 'SEND' ? send.state : null;
    };
    expect(decide([rec('n', 'NORTH', 'TRUCK', 30_000), rec('e', 'EAST', 'EMPLOYEE_VEHICLE', 10_000)])).toBe('EW_GREEN');
    expect(decide([rec('n', 'NORTH', 'TRUCK', 10_000), rec('e', 'EAST', 'EMPLOYEE_VEHICLE', 30_000)])).toBe('NS_GREEN');
    expect(decide([rec('n', 'NORTH', 'EMPLOYEE_VEHICLE', 20_000), rec('e', 'EAST', 'TRUCK', 20_000)])).toBe('EW_GREEN');
    expect(decide([rec('n', 'NORTH', 'TRUCK', 20_000), rec('e', 'EAST', 'TRUCK', 20_000)])).toBe('NS_GREEN');
  });

  it('a vehicle that arrived on green does not look aged when its light turns red', () => {
    const base = createJunctionState('A', 'A', 0);
    const st: JunctionState = {
      ...base,
      actual: 'NS_GREEN',
      desired: 'NS_GREEN',
      redSince: { NS: 0, EW: 50_000 },
      vehicles: { e: rec('e', 'EAST', 'TRUCK', 0) },
    };
    const b = scoreBreakdown(st, 60_000, DEFAULT_CONFIG);
    expect(b.EW.maxWaitSec).toBe(10);
    expect(b.EW.score).toBeCloseTo(2 + 12 + 0.25 * 10, 5);
  });

  it('scores per Build_Decisions section 3: the wait term is 0.25 x the LONGEST wait, not summed per vehicle', () => {
    const base = createJunctionState('A', 'A', 0);
    const vs = Array.from({ length: 10 }, (_, i) => rec(`t${i}`, 'EAST', 'TRUCK', 0));
    const st: JunctionState = { ...base, vehicles: Object.fromEntries(vs.map((v) => [v.vehicleId, v])) };
    const b = scoreBreakdown(st, 60_000, DEFAULT_CONFIG);
    expect(b.EW.maxWaitSec).toBe(60);
    expect(b.EW.score).toBe(10 * (2 + 12) + 0.25 * 60); // 155
    // mixed waits: only the longest counts
    const mixed: JunctionState = { ...base, vehicles: { a: rec('a', 'EAST', 'FORKLIFT', 0), b: rec('b', 'EAST', 'FORKLIFT', 40_000) } };
    expect(scoreBreakdown(mixed, 60_000, DEFAULT_CONFIG).EW.score).toBe(2 * (2 + 6) + 0.25 * 60);
  });

  it('the starvation recheck fires when the longer wait lifts the other side past the green, at the single-wait rate', () => {
    const s = mk();
    nsGreen(s, 'TRUCK'); // NS score 14 + 10 hysteresis = 24
    for (let i = 0; i < 3; i++) s.arrive(`e${i}`, 'EAST', 'EMPLOYEE_VEHICLE'); // 3 x 4 = 12, wait term 0.25/s
    const t = s.now;
    s.runUntil(t + 47_000); // 12 + 0.25 * 47 = 23.75 < 24
    expect(sentStates(s)).toEqual(['NS_GREEN']);
    s.runUntil(t + 49_000); // 12 + 0.25 * 49 = 24.25 > 24
    expect(sentStates(s)).toEqual(['NS_GREEN', 'NS_YELLOW']);
  });

  it('adds hysteresis to the current green and clamps backward clock jumps to zero wait', () => {
    const base = createJunctionState('A', 'A', 0);
    const st: JunctionState = {
      ...base, actual: 'NS_GREEN', desired: 'NS_GREEN',
      vehicles: { n: rec('n', 'NORTH', 'FORKLIFT', 9_000), e: rec('e', 'EAST', 'FORKLIFT', 9_000) },
    };
    const b = scoreBreakdown(st, 5_000, DEFAULT_CONFIG); // clock went backwards
    expect(b.NS.score).toBe(2 + 6 + 10);
    expect(b.EW.score).toBe(2 + 6);
    expect(b.EW.maxWaitSec).toBe(0);
  });
});

describe('emergency tier', () => {
  it('preempts min-green and a heavier waiting queue, runs the full clearance, then returns to AUTOMATIC', () => {
    const s = mk();
    nsGreen(s, 'TRUCK');
    const r = s.arrive('amb', 'EAST', 'EMERGENCY');
    expect(r.effects.some((e) => e.kind === 'SEND' && e.state === 'NS_YELLOW')).toBe(true);
    expect(s.state.mode).toBe('EMERGENCY');
    expect(s.auditTypes()).toContain('EMERGENCY_PREEMPTION');
    s.advance(9000);
    expect(s.state.actual).toBe('EW_GREEN');
    expect(sentStates(s)).toEqual(['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN']);
    s.clear('amb', 'EMERGENCY');
    expect(s.state.mode).toBe('AUTOMATIC');
  });

  it('emergencies are served oldest first across sides: a stream on the green side cannot starve an older emergency on the other side', () => {
    const s = mk();
    s.arrive('a1', 'EAST', 'EMERGENCY');
    s.advance(3000);
    expect(s.state.actual).toBe('EW_GREEN');
    s.arrive('n1', 'NORTH', 'EMERGENCY'); // older than everything that arrives on EW from now on
    s.advance(1000);
    s.arrive('a2', 'WEST', 'EMERGENCY'); // newer than n1
    s.clear('a1', 'EMERGENCY'); // the oldest EW emergency leaves; a2 (newer than n1) is still waiting on the green side
    s.advance(10_000);
    expect(s.state.desired === 'NS_GREEN' || s.state.actual === 'NS_GREEN', `state ${s.state.desired}/${s.state.actual}`).toBe(true);
    expect(s.state.mode).toBe('EMERGENCY');
  });

  it('emergency on a side that is already green is a no-op (hold)', () => {
    const s = mk();
    nsGreen(s);
    const before = s.sent.length;
    const r = s.arrive('amb', 'NORTH', 'EMERGENCY');
    expect(r.effects.filter((e) => e.kind === 'SEND')).toEqual([]);
    expect(s.sent.length).toBe(before);
    expect(s.state.mode).toBe('EMERGENCY');
    s.advance(30_000);
    expect(s.state.actual).toBe('NS_GREEN');
    expect(sentStates(s)).toEqual(['NS_GREEN']);
  });

  it('emergency mid-yellow completes the clearance and retargeting does not bump the epoch or hang', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1'); // clearance NS -> EW starts
    s.advance(1000);
    expect(s.state.actual).toBe('NS_YELLOW');
    const epoch = s.state.epoch;
    const sends = s.sent.length;
    s.arrive('amb', 'NORTH', 'EMERGENCY'); // wants NS back
    expect(s.state.epoch).toBe(epoch);
    expect(s.sent.length).toBe(sends);
    expect(s.state.targetPhase).toBe('NS');
    s.advance(12_000);
    expect(sentStates(s)).toEqual(['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'NS_GREEN']);
    expect(s.state.actual).toBe('NS_GREEN'); // the yellow was never truncated, nothing hung
  });

  it('a lost CLEARED cannot hold a side forever: after MAX_EMERGENCY_MS the emergency expires and the vehicle counts as a normal one', () => {
    const s = mk();
    nsGreen(s, 'TRUCK');
    s.arrive('n2', 'NORTH', 'TRUCK');
    s.arrive('amb', 'EAST', 'EMERGENCY');
    s.advance(10_000);
    expect(s.state.mode).toBe('EMERGENCY');
    expect(s.state.actual).toBe('EW_GREEN');
    s.advance(DEFAULT_CONFIG.MAX_EMERGENCY_MS + 1000);
    expect(s.auditTypes()).toContain('EMERGENCY_EXPIRED');
    expect(s.state.mode).toBe('AUTOMATIC');
    expect(s.state.vehicles.amb).toMatchObject({ status: 'ACTIVE', vehicleType: 'TRUCK' });
    expect(s.queues.EAST).toBe(1);
    s.advance(120_000); // the waiting NS trucks now win the normal scoring
    expect(s.state.actual).toBe('NS_GREEN');
  });

  it('an emergency within the window is not expired', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('amb', 'EAST', 'EMERGENCY');
    s.advance(DEFAULT_CONFIG.MAX_EMERGENCY_MS - 5000);
    expect(s.state.mode).toBe('EMERGENCY');
    expect(s.auditTypes()).not.toContain('EMERGENCY_EXPIRED');
  });

  it('a frozen ALL_RED target switches to a NEW emergency on the other side before GREEN is issued', () => {
    const s = mk();
    nsGreen(s, 'TRUCK');
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.advance(5500);
    expect(s.state.actual).toBe('ALL_RED');
    expect(s.state.targetPhase).toBe('EW');
    expect(s.state.pending).toBeNull();
    s.arrive('amb', 'NORTH', 'EMERGENCY'); // other side, inside the 2 s hold
    expect(s.state.targetPhase).toBe('NS');
    s.advance(3000);
    expect(sentStates(s)).toEqual(['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'NS_GREEN']);
    expect(s.state.actual).toBe('NS_GREEN');
  });

  it('among emergencies prefers the current green, else earliest arrival', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('a1', 'EAST', 'EMERGENCY');
    s.advance(10_000);
    expect(s.state.actual).toBe('EW_GREEN');
    s.arrive('a2', 'NORTH', 'EMERGENCY'); // a1 arrived earlier and is on the current green
    expect(sentStates(s).at(-1)).toBe('EW_GREEN'); // no new clearance
    // fresh junction: both emergency sides while ALL_RED, earliest arrival wins
    const t = mk();
    t.arrive('w', 'WEST', 'EMERGENCY');
    t.advance(1);
    t.arrive('n', 'NORTH', 'EMERGENCY');
    t.advance(3000);
    expect(sentStates(t)[0]).toBe('EW_GREEN');
  });

  it('revokes a manual lease and returns to AUTOMATIC when the last emergency clears', () => {
    const s = mk();
    s.manual('NS', 'op1');
    s.advance(3000);
    s.arrive('amb', 'EAST', 'EMERGENCY');
    expect(s.state.manual).toBeNull();
    expect(s.state.mode).toBe('EMERGENCY');
    expect(s.auditTypes()).toContain('MANUAL_PREEMPTED_BY_EMERGENCY');
    s.advance(10_000);
    expect(s.state.actual).toBe('EW_GREEN');
    s.clear('amb', 'EMERGENCY');
    expect(s.state.mode).toBe('AUTOMATIC');
  });
});

describe('timers and epochs', () => {
  it('drops a timer stamped with an old epoch and changes nothing', () => {
    const s = mk();
    nsGreen(s);
    const state = s.state;
    const r = apply(state, { kind: 'TIMER', timer: 'YELLOW_DONE', epoch: state.epoch - 1 }, s.now);
    expect(r.outcome.code).toBe('TIMER_IGNORED_STALE_EPOCH');
    expect(r.state).toEqual(state);
    expect(r.effects.filter((e) => e.kind === 'SEND')).toEqual([]);
  });

  it('a spurious YELLOW_DONE with the right epoch never truncates a running yellow', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.advance(1000);
    expect(s.state.actual).toBe('NS_YELLOW');
    const sends = s.sent.length;
    const r = s.send({ kind: 'TIMER', timer: 'YELLOW_DONE', epoch: s.state.epoch });
    expect(r.outcome.code).toBe('NOOP');
    expect(s.sent.length).toBe(sends);
    s.advance(10_000);
    expect(s.state.actual).toBe('EW_GREEN');
  });

  it('an early YELLOW_DONE is a NOOP that re-arms for the remaining time', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.advance(1000);
    expect(s.state.actual).toBe('NS_YELLOW');
    const since = s.state.actualSince!;
    const r = apply(s.state, { kind: 'TIMER', timer: 'YELLOW_DONE', epoch: s.state.epoch }, since + 4999);
    expect(r.outcome.code).toBe('NOOP');
    expect(r.effects.filter((e) => e.kind === 'SCHEDULE')).toEqual([{ kind: 'SCHEDULE', timer: 'YELLOW_DONE', afterMs: 1, epoch: s.state.epoch }]);
    expect(r.effects.filter((e) => e.kind === 'SEND')).toEqual([]);
  });

  it('an early ACK_TIMEOUT is a NOOP that re-arms for the remaining time', () => {
    const s = mk({ kind: 'NEVER' });
    s.arrive('n1', 'NORTH');
    s.advance(2000);
    const p = s.state.pending!;
    const r = apply(s.state, { kind: 'TIMER', timer: 'ACK_TIMEOUT', epoch: s.state.epoch }, p.sentAt + 2990);
    expect(r.outcome.code).toBe('NOOP');
    expect(r.effects.filter((e) => e.kind === 'SCHEDULE')).toEqual([{ kind: 'SCHEDULE', timer: 'ACK_TIMEOUT', afterMs: 10, epoch: s.state.epoch }]);
  });

  it('a timer whose action is no longer applicable is a NOOP', () => {
    const s = mk();
    nsGreen(s);
    const r = apply(s.state, { kind: 'TIMER', timer: 'YELLOW_DONE', epoch: s.state.epoch }, s.now);
    expect(r.outcome.code).toBe('NOOP');
    expect(r.state).toEqual(s.state);
  });
});

describe('ACK validation and canIssueGreen', () => {
  const settled = () => {
    const s = mk();
    nsGreen(s);
    return s;
  };

  it('duplicate ACK of an applied command is audited and ignored', () => {
    const s = settled();
    const before = s.state;
    const r = s.ack({ commandId: s.sent[0]!.commandId, result: 'ACK', reportedState: 'NS_GREEN' });
    expect(r.outcome.code).toBe('ACK_IGNORED_STALE');
    expect(s.state).toEqual(before);
    expect(r.effects.some((e) => e.kind === 'AUDIT' && e.eventType === 'ACK_IGNORED')).toBe(true);
  });

  it('unknown command id is audited and ignored', () => {
    const s = settled();
    const before = s.state;
    const r = s.ack({ commandId: 'A-77-99', result: 'ACK', reportedState: 'ALL_RED' });
    expect(r.outcome.code).toBe('ACK_IGNORED_UNKNOWN_COMMAND');
    expect(s.state).toEqual(before);
    const g = s.ack({ commandId: 'whatever', result: 'NACK' });
    expect(g.outcome.code).toBe('ACK_IGNORED_UNKNOWN_COMMAND');
    expect(s.state).toEqual(before);
  });

  it('a wrong command id while a command is pending does not unlock anything', () => {
    const s = mk({ kind: 'NEVER' });
    s.arrive('n1', 'NORTH');
    s.advance(2100);
    expect(s.state.pending?.state).toBe('NS_GREEN');
    const r = s.ack({ commandId: 'A-9-9', result: 'ACK', reportedState: 'NS_GREEN' });
    expect(r.outcome.code).toBe('ACK_IGNORED_UNKNOWN_COMMAND');
    expect(s.state.actual).toBe('ALL_RED');
    expect(s.state.pending).not.toBeNull();
  });

  it('a late ACK for a command that was already replaced is stale', () => {
    const s = mk({ kind: 'NEVER' });
    s.arrive('n1', 'NORTH');
    s.advance(2100);
    const oldId = s.state.pending!.commandId;
    s.advance(3500); // ack timeout -> DEGRADED, failsafe sent
    expect(s.state.mode).toBe('DEGRADED');
    const r = s.ack({ commandId: oldId, result: 'ACK', reportedState: 'NS_GREEN' });
    expect(r.outcome.code).toBe('ACK_IGNORED_STALE');
    expect(s.state.actual).toBe('ALL_RED');
  });

  it('an ACK that reports a different state than commanded is divergence: DEGRADED, desired ALL_RED, no GREEN afterwards', () => {
    const s = mk({ kind: 'DIVERGE', delayMs: 100, reported: 'ALL_RED' });
    s.arrive('n1', 'NORTH');
    s.advance(2300);
    expect(s.state.mode).toBe('DEGRADED');
    expect(s.state.degradedReason).toBe('DIVERGENCE');
    expect(s.state.desired).toBe('ALL_RED');
    expect(s.state.actual).toBe('ALL_RED'); // reported state was not accepted as a green
    s.advance(20_000);
    expect(sentStates(s).filter((x) => x.endsWith('GREEN'))).toEqual(['NS_GREEN']); // only the original attempt
  });

  it('an ACK without reportedState is invalid and changes nothing', () => {
    const s = mk({ kind: 'NEVER' });
    s.arrive('n1', 'NORTH');
    s.advance(2100);
    const before = s.state;
    const r = s.ack({ commandId: before.pending!.commandId, result: 'ACK' });
    expect(r.outcome.code).toBe('INVALID');
    expect(s.state).toEqual(before);
  });

  it('canIssueGreen needs confirmed ALL_RED, the elapsed hold, no pending command and a mode that allows it', () => {
    const base = createJunctionState('A', 'A', 0);
    expect(canIssueGreen(base, 'NS', 1999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen(base, 'NS', 2000, DEFAULT_CONFIG)).toBe(true);
    expect(canIssueGreen({ ...base, actual: 'NS_YELLOW' }, 'EW', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, desired: 'NS_YELLOW', actual: 'NS_YELLOW' }, 'EW', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, allRedSince: null }, 'NS', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, pending: { commandId: 'x', state: 'ALL_RED', sentAt: 0, purpose: 'RECOVERY' } }, 'NS', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, mode: 'DEGRADED', degradedReason: 'NACK' }, 'NS', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, mode: 'MANUAL', manual: { phase: 'EW', operatorId: null, expiresAt: 99999 } }, 'NS', 9999, DEFAULT_CONFIG)).toBe(false);
    expect(canIssueGreen({ ...base, mode: 'MANUAL', manual: { phase: 'EW', operatorId: null, expiresAt: 99999 } }, 'EW', 9999, DEFAULT_CONFIG)).toBe(true);
  });
});

describe('controller faults', () => {
  const faultCases: Array<[string, ControllerBehavior, string, string]> = [
    ['NACK', { kind: 'NACK', delayMs: 100 }, 'NACK', 'NACK'],
    ['OFFLINE', { kind: 'OFFLINE', delayMs: 100 }, 'OFFLINE', 'CONTROLLER_OFFLINE'],
    ['ACK timeout', { kind: 'NEVER' }, 'ACK_TIMEOUT', 'ACK_TIMEOUT'],
  ];
  for (const [name, behavior, reason, auditType] of faultCases) {
    it(`${name} -> DEGRADED(${reason}), desired ALL_RED, one failsafe send, no re-trip loop`, () => {
      const s = mk(behavior);
      s.arrive('n1', 'NORTH');
      s.advance(5200);
      expect(s.state.mode).toBe('DEGRADED');
      expect(s.state.degradedReason).toBe(reason);
      expect(s.state.desired).toBe('ALL_RED');
      expect(s.auditTypes()).toContain(auditType);
      expect(s.auditTypes()).toContain('DEGRADED_ENTERED');
      const epoch = s.state.epoch;
      const failsafes = s.sent.filter((c) => c.purpose === 'FAILSAFE');
      expect(failsafes.length).toBeGreaterThanOrEqual(1);
      expect(failsafes[0]!.state).toBe('ALL_RED');
      s.advance(60_000);
      expect(s.state.mode).toBe('DEGRADED');
      expect(s.state.epoch).toBe(epoch); // failing failsafe never re-trips the watchdog
      expect(s.audit.filter((a) => a.eventType === 'DEGRADED_ENTERED')).toHaveLength(1);
      expect(sentStates(s).filter((x) => x.endsWith('GREEN'))).toEqual(['NS_GREEN']);
      const times = s.sent.filter((c) => c.purpose === 'FAILSAFE').map((c) => c.at);
      expect(times.length).toBeGreaterThan(5);
      for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBe(DEFAULT_CONFIG.FAILSAFE_RETRY_MS);
    });
  }

  it('a controller slower than the retry interval still clears the failsafe: retries re-send the SAME command id', () => {
    const s = mk({ kind: 'AUTO_ACK', delayMs: 4000 }); // slower than the 3 s watchdog and the 3 s retry
    s.arrive('n1', 'NORTH');
    s.advance(25_000);
    expect(s.state.mode).toBe('DEGRADED');
    expect(s.state.pending).toBeNull();
    expect(s.state.controllerStatus).toBe('ONLINE');
    const ids = s.sent.filter((c) => c.purpose === 'FAILSAFE').map((c) => c.commandId);
    expect(new Set(ids).size).toBe(1);
    expect(ids.length).toBeGreaterThanOrEqual(2); // it did retry
  });

  it('the NACK apply itself emits exactly one failsafe SEND', () => {
    const s = mk({ kind: 'NEVER' });
    s.arrive('n1', 'NORTH');
    s.advance(2100);
    const r = s.ack({ commandId: s.state.pending!.commandId, result: 'NACK' });
    expect(r.effects.filter((e) => e.kind === 'SEND')).toHaveLength(1);
    expect(r.state.pending?.purpose).toBe('FAILSAFE');
    expect(r.state.desired).toBe('ALL_RED');
  });

  it('DEGRADED freezes the scheduler: arrivals and emergencies are recorded but nothing moves', () => {
    const s = mk({ kind: 'NACK', delayMs: 100 });
    s.arrive('n1', 'NORTH');
    s.advance(3000);
    const sends = s.sent.filter((c) => c.purpose !== 'FAILSAFE').length;
    s.arrive('amb', 'EAST', 'EMERGENCY');
    s.advance(1000);
    expect(s.queues.EAST).toBe(1);
    expect(s.state.mode).toBe('DEGRADED');
    expect(s.sent.filter((c) => c.purpose !== 'FAILSAFE').length).toBe(sends);
  });

  it('RETURN_TO_AUTOMATIC while the controller is still faulty is rejected with the reason', () => {
    const s = mk({ kind: 'NACK', delayMs: 100 });
    s.arrive('n1', 'NORTH');
    s.advance(5000);
    const r = s.operator({ command: 'RETURN_TO_AUTOMATIC' });
    expect(r.outcome.code).toBe('REJECTED_CONTROLLER_FAULT');
    expect(s.state.mode).toBe('DEGRADED');
  });

  it('RETURN_TO_AUTOMATIC clears a latched DEGRADED: ALL_RED, fresh ACK, 2 s hold, then AUTOMATIC', () => {
    const s = mk({ kind: 'NACK', delayMs: 100 });
    s.arrive('n1', 'NORTH');
    s.advance(5000);
    s.behavior = { kind: 'AUTO_ACK', delayMs: 200 };
    s.advance(3500); // a failsafe retry is ACKed: controller ONLINE, mode still latched
    expect(s.state.controllerStatus).toBe('ONLINE');
    expect(s.state.mode).toBe('DEGRADED');
    const r = s.operator({ command: 'RETURN_TO_AUTOMATIC' });
    expect(r.outcome.code).toBe('ACCEPTED');
    const t = s.now;
    const rec = s.sent.at(-1)!;
    expect(rec).toMatchObject({ state: 'ALL_RED', purpose: 'RECOVERY', at: t });
    s.advance(2100);
    expect(s.state.mode).toBe('DEGRADED'); // hold (2 s after the ACK) not yet elapsed
    s.advance(200);
    expect(s.state.mode).toBe('AUTOMATIC');
    expect(s.auditTypes()).toContain('DEGRADED_CLEARED');
    s.advance(5000);
    expect(s.state.actual).toBe('NS_GREEN'); // the waiting vehicle is served again
  });
});

describe('manual lease', () => {
  it('grants a lease, holds the operator phase (clearing first if needed) and defaults the TTL to 120 s', () => {
    const s = mk();
    const t = s.now;
    const r = s.manual('NS', 'op1');
    expect(r.outcome.code).toBe('ACCEPTED');
    expect(s.state.mode).toBe('MANUAL');
    expect(s.state.manual).toEqual({ phase: 'NS', operatorId: 'op1', expiresAt: t + 120_000 });
    s.advance(3000);
    expect(s.state.actual).toBe('NS_GREEN');
    s.arrive('e1', 'EAST');
    s.clear('e1');
    s.arrive('e2', 'EAST');
    s.advance(30_000);
    expect(s.state.actual).toBe('NS_GREEN'); // lease holds against waiting traffic
    const r2 = s.manual('EW', 'op1'); // same operator, other phase: clearance starts at once
    expect(r2.effects.some((e) => e.kind === 'SEND' && e.state === 'NS_YELLOW')).toBe(true);
    s.advance(10_000);
    expect(s.state.actual).toBe('EW_GREEN');
  });

  it('the same operator extends the lease; another operator is rejected and audited', () => {
    const s = mk();
    s.manual('NS', 'op1');
    s.advance(60_000);
    const ext = s.manual('NS', 'op1');
    expect(ext.outcome.code).toBe('ACCEPTED');
    expect(s.state.manual?.expiresAt).toBe(s.now + 120_000);
    const rej = s.manual('EW', 'op2');
    expect(rej.outcome.code).toBe('REJECTED_LEASE_HELD');
    expect(s.state.manual?.operatorId).toBe('op1');
    expect(s.auditTypes()).toContain('MANUAL_REJECTED');
  });

  it('caps the TTL at 300 s', () => {
    const s = mk();
    s.manual('NS', 'op1', 10_000_000);
    expect(s.state.manual?.expiresAt).toBe(s.now + 300_000);
  });

  it('is rejected during EMERGENCY and during DEGRADED', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('amb', 'NORTH', 'EMERGENCY');
    expect(s.manual('NS').outcome.code).toBe('REJECTED_EMERGENCY_ACTIVE');
    const d = mk({ kind: 'NACK', delayMs: 100 });
    d.arrive('n1', 'NORTH');
    d.advance(3000);
    expect(d.manual('NS').outcome.code).toBe('REJECTED_DEGRADED');
  });

  it('expiry returns to AUTOMATIC and runs the scheduler', () => {
    const s = mk();
    const t = s.now;
    s.manual('NS', 'op1', 10_000);
    s.advance(3000);
    s.arrive('e1', 'EAST');
    s.advance(6000);
    expect(sentStates(s)).toEqual(['NS_GREEN']);
    s.advance(1000); // t+10 s
    expect(s.state.mode).toBe('AUTOMATIC');
    expect(s.state.manual).toBeNull();
    expect(s.auditTypes()).toContain('MANUAL_EXPIRED');
    expect(s.sent.at(-1)).toMatchObject({ state: 'NS_YELLOW', at: t + 10_000 });
  });

  it('RETURN_TO_AUTOMATIC ends the lease', () => {
    const s = mk();
    s.manual('NS', 'op1');
    const r = s.operator({ command: 'RETURN_TO_AUTOMATIC', operatorId: 'op1' });
    expect(r.outcome.code).toBe('ACCEPTED');
    expect(s.state.mode).toBe('AUTOMATIC');
    expect(s.state.manual).toBeNull();
    expect(s.auditTypes()).toContain('RETURN_TO_AUTOMATIC');
  });

  it('a manual request mid-yellow retargets without bumping the epoch', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.advance(1000);
    const epoch = s.state.epoch;
    const r = s.manual('NS', 'op1');
    expect(r.outcome.code).toBe('ACCEPTED');
    expect(s.state.epoch).toBe(epoch);
    s.advance(12_000);
    expect(s.state.actual).toBe('NS_GREEN');
  });
});

describe('BOOT recovery', () => {
  it('mid-yellow boot: DEGRADED(RECOVERY), ALL_RED, then auto-clears to AUTOMATIC with audit rows', () => {
    const s = mk();
    nsGreen(s);
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.advance(1000);
    expect(s.state.actual).toBe('NS_YELLOW');
    const epoch = s.state.epoch;
    const r = s.boot();
    expect(r.state).toMatchObject({ mode: 'DEGRADED', degradedReason: 'RECOVERY', desired: 'ALL_RED', manual: null });
    expect(r.state.epoch).toBeGreaterThan(epoch);
    expect(s.sent.at(-1)).toMatchObject({ state: 'ALL_RED', purpose: 'RECOVERY' });
    expect(s.auditTypes()).toContain('CRASH_RECOVERY_STARTED');
    s.advance(250);
    expect(s.state.actual).toBe('ALL_RED');
    expect(s.state.mode).toBe('DEGRADED'); // hold still running
    s.advance(2000);
    expect(s.state.mode).toBe('AUTOMATIC');
    expect(s.auditTypes()).toContain('CRASH_RECOVERY_COMPLETE');
    s.advance(5000);
    expect(s.state.actual).toBe('EW_GREEN'); // scheduler resumed and serves the waiting vehicle
  });

  it('boot clears a manual lease and replaces a pending command', () => {
    const s = mk({ kind: 'NEVER' });
    s.manual('NS', 'op1');
    s.advance(2100);
    expect(s.state.pending).not.toBeNull();
    const oldId = s.state.pending!.commandId;
    const r = s.boot();
    expect(r.state.manual).toBeNull();
    expect(r.state.pending?.purpose).toBe('RECOVERY');
    expect(r.state.pending?.commandId).not.toBe(oldId);
  });

  it('the first arrival after boot still waits out the remaining all-red hold', () => {
    const s = mk();
    nsGreen(s);
    s.clear('n1');
    s.boot();
    s.advance(200);
    const ackedAt = s.now;
    expect(s.state.allRedSince).toBe(ackedAt);
    s.arrive('e1', 'EAST');
    s.advance(1900);
    expect(sentStates(s)).toEqual(['NS_GREEN', 'ALL_RED']);
    s.advance(500);
    const green = s.sent.at(-1)!;
    expect(green.state).toBe('EW_GREEN');
    expect(green.at - ackedAt).toBeGreaterThanOrEqual(2000);
  });

  it('a controller that never ACKs the recovery stays DEGRADED and keeps retrying', () => {
    const s = mk({ kind: 'NEVER' });
    s.boot();
    s.advance(120_000);
    expect(s.state.mode).toBe('DEGRADED');
    expect(s.state.degradedReason).toBe('ACK_TIMEOUT');
    expect(s.state.desired).toBe('ALL_RED');
    expect(s.sent.filter((c) => c.purpose === 'FAILSAFE').length).toBeGreaterThan(10);
    expect(s.auditTypes()).not.toContain('CRASH_RECOVERY_COMPLETE');
  });
});
