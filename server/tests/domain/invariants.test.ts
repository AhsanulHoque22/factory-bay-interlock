import { describe, it, expect } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/domain';
import type { Direction, VehicleType } from '../../src/domain/types';
import { Simulator, makeInvariantChecker, prng, type ControllerBehavior } from '../helpers/simulator';

const DIRS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const TYPES: VehicleType[] = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE', 'TRUCK', 'FORKLIFT', 'EMERGENCY'];
const BEHAVIORS: ControllerBehavior[] = [
  { kind: 'AUTO_ACK', delayMs: 0 },
  { kind: 'AUTO_ACK', delayMs: 200 },
  { kind: 'AUTO_ACK', delayMs: 200 },
  { kind: 'AUTO_ACK', delayMs: 2900 },
  { kind: 'AUTO_ACK', delayMs: 3500 }, // slower than the watchdog
  { kind: 'NACK', delayMs: 100 },
  { kind: 'OFFLINE', delayMs: 100 },
  { kind: 'NEVER' },
  { kind: 'DIVERGE', delayMs: 100, reported: 'ALL_RED' },
  { kind: 'DIVERGE', delayMs: 100, reported: 'NS_GREEN' },
];

type Chk = ReturnType<typeof makeInvariantChecker>;
export function fuzz(seed: number, steps: number, wrap?: (c: Chk) => Chk, earlyMs = 0) {
  const r = prng(seed);
  const s = new Simulator({ startMs: 1_700_000_000_000 + r.int(1000), earlyMs });
  s.onStep = wrap ? wrap(makeInvariantChecker()) : makeInvariantChecker();
  const ids = Array.from({ length: 8 }, (_, i) => `v${i}`);
  const seqs: Record<string, number> = {};
  for (let i = 0; i < steps; i++) {
    const roll = r.next();
    if (roll < 0.34) {
      const id = r.pick(ids);
      // mostly increasing seq, sometimes duplicate or old
      const base = seqs[id] ?? 0;
      const seq = r.next() < 0.75 ? base + 1 + r.int(2) : Math.max(0, base - r.int(3));
      seqs[id] = Math.max(base, seq);
      const type = r.pick(TYPES);
      if (r.next() < 0.55) s.arrive(id, r.pick(DIRS), type, seq);
      else s.clear(id, type, seq);
    } else if (roll < 0.48) {
      if (r.next() < 0.75) s.manual(r.pick(['NS', 'EW'] as const), r.pick(['op1', 'op2', undefined]), r.pick([undefined, 5000, 400_000]));
      else s.operator({ command: 'RETURN_TO_AUTOMATIC' });
    } else if (roll < 0.58) {
      s.behavior = r.pick(BEHAVIORS);
    } else if (roll < 0.62) {
      s.ack({ commandId: r.pick(['A-1-1', `A-${r.int(9)}-${r.int(30)}`, s.state.pending?.commandId ?? 'x']), result: r.pick(['ACK', 'NACK', 'OFFLINE'] as const), reportedState: r.pick(['ALL_RED', 'NS_GREEN', 'EW_GREEN', 'NS_YELLOW', undefined] as const) });
    } else if (roll < 0.63) {
      s.boot();
    } else if (roll < 0.66) {
      s.send({ kind: 'TIMER', timer: r.pick(['MIN_GREEN_EXPIRED', 'YELLOW_DONE', 'ALL_RED_DONE', 'ACK_TIMEOUT', 'STARVATION_CHECK', 'LEASE_EXPIRED', 'FAILSAFE_RETRY'] as const), epoch: Math.max(0, s.state.epoch - r.int(2)) });
    }
    s.advance(r.pick([0, 1, 50, 300, 1500, 5000, 9000, 31_000]));
  }
  return s;
}

describe('safety invariants under random operation', () => {
  it('holds across thousands of seeded random sequences (telemetry, operator, ACK faults, timers, boots)', () => {
    let steps = 0;
    for (let seed = 1; seed <= 400; seed++) {
      try {
        const s = fuzz(seed, 120);
        steps += s.outcomes.length;
      } catch (e) {
        throw new Error(`seed ${seed}: ${(e as Error).message}`);
      }
    }
    expect(steps).toBeGreaterThan(40_000);
  });

  it('holds when every timer fires 1 ms early (yellow is never truncated, nothing stalls)', () => {
    for (let seed = 1; seed <= 150; seed++) {
      try {
        fuzz(seed, 120, undefined, 1);
      } catch (e) {
        throw new Error(`seed ${seed}: ${(e as Error).message}`);
      }
    }
  });

  it('early timers do not stall the clearance sequence', () => {
    const s = new Simulator({ earlyMs: 1 });
    s.onStep = makeInvariantChecker();
    s.arrive('n1', 'NORTH');
    s.advance(2500);
    s.arrive('e1', 'EAST');
    s.clear('n1');
    s.advance(30_000);
    expect(s.state.actual).toBe('EW_GREEN');
  });

  it('is deterministic: the same seed gives an identical final state and command log', () => {
    const a = fuzz(77, 150);
    const b = fuzz(77, 150);
    expect(a.state).toEqual(b.state);
    expect(a.sent).toEqual(b.sent);
    expect(a.audit).toEqual(b.audit);
  });

  it('liveness: with a healthy controller every waiting vehicle gets a green within a bounded time', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = prng(seed);
      const s = new Simulator();
      s.onStep = makeInvariantChecker();
      const greens: Array<{ at: number; phase: 'NS' | 'EW' }> = [];
      let last = s.state.actual;
      const track = s.onStep;
      s.onStep = (b, a, n, res) => {
        track!(b, a, n, res);
        if (a.actual !== last) {
          last = a.actual;
          if (a.actual === 'NS_GREEN') greens.push({ at: n, phase: 'NS' });
          if (a.actual === 'EW_GREEN') greens.push({ at: n, phase: 'EW' });
        }
      };
      const arrivals: Array<{ at: number; phase: 'NS' | 'EW' }> = [];
      for (let i = 0; i < 25; i++) {
        const d = r.pick(DIRS);
        const type = r.pick(['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const);
        s.arrive(`v${i}`, d, type);
        arrivals.push({ at: s.now, phase: d === 'NORTH' || d === 'SOUTH' ? 'NS' : 'EW' });
        s.advance(r.int(20_000));
      }
      s.advance(300_000);
      const bound = DEFAULT_CONFIG.MAX_RED_WAIT_MS + DEFAULT_CONFIG.MIN_GREEN_MS + 20_000;
      for (const a of arrivals) {
        const served = greens.some((g) => g.phase === a.phase && g.at >= a.at - 1 && g.at - a.at <= bound);
        // A vehicle that arrives while its phase is already green is served immediately.
        const greenAtArrival = greens.filter((g) => g.at <= a.at).at(-1);
        const wasGreen = greenAtArrival?.phase === a.phase && !greens.some((g) => g.at > greenAtArrival.at && g.at <= a.at);
        expect(served || wasGreen, `seed ${seed}: arrival at ${a.at} (${a.phase}) never served`).toBe(true);
      }
    }
  });
});
