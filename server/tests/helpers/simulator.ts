/**
 * Deterministic discrete-event simulator over the pure domain engine.
 * Virtual clock, no real timers, no I/O. Executes SEND effects through a
 * configurable fake controller, fires SCHEDULE timers in time order and
 * ignores timers cancelled by CANCEL_TIMERS.
 */
import { apply, createJunctionState, queuesOf } from '../../src/domain';
import { assertSafe, isAllowedTransition, lampsOf } from '../../src/domain/signals';
import {
  DEFAULT_CONFIG,
  type Config,
  type ControllerReply,
  type Direction,
  type Effect,
  type EngineInput,
  type EngineResult,
  type JunctionState,
  type OperatorCommand,
  type Phase,
  type SignalState,
  type TelemetryEvent,
  type TimerKind,
  type VehicleType,
} from '../../src/domain/types';

export type ControllerBehavior =
  | { kind: 'AUTO_ACK'; delayMs: number }
  | { kind: 'NACK'; delayMs: number }
  | { kind: 'OFFLINE'; delayMs: number }
  | { kind: 'NEVER' }
  /** ACK that reports a different state than commanded. */
  | { kind: 'DIVERGE'; delayMs: number; reported: SignalState };

export interface AuditRow {
  at: number;
  eventType: string;
  direction: Direction | null;
  details: Record<string, unknown>;
}
export interface SentCommand {
  at: number;
  commandId: string;
  state: SignalState;
  purpose: string;
}

interface Scheduled {
  at: number;
  seq: number;
  gen: number;
  item: { kind: 'TIMER'; timer: TimerKind; epoch: number } | { kind: 'REPLY'; reply: ControllerReply };
}

export class Simulator {
  state: JunctionState;
  now: number;
  readonly cfg: Config;
  behavior: ControllerBehavior;
  readonly audit: AuditRow[] = [];
  readonly sent: SentCommand[] = [];
  readonly outcomes: EngineResult['outcome'][] = [];
  /** Called after every apply with (before, after, now, result). Throw to fail. */
  onStep: ((before: JunctionState, after: JunctionState, now: number, r: EngineResult) => void) | null = null;
  private queue: Scheduled[] = [];
  private seq = 0;
  private gen = 0;
  private seqNo: Record<string, number> = {};

  /** Timers fire this many ms before they are due (real setTimeout can fire early). */
  private readonly earlyMs: number;

  constructor(opts: { state?: JunctionState; startMs?: number; behavior?: ControllerBehavior; config?: Config; earlyMs?: number } = {}) {
    this.earlyMs = opts.earlyMs ?? 0;
    this.now = opts.startMs ?? 1_000_000;
    this.cfg = opts.config ?? DEFAULT_CONFIG;
    this.state = opts.state ?? createJunctionState('A', 'Junction A', this.now);
    this.behavior = opts.behavior ?? { kind: 'AUTO_ACK', delayMs: 200 };
  }

  /** Apply an input at the current virtual time and execute its effects. */
  send(input: EngineInput): EngineResult {
    const before = this.state;
    const r = apply(before, input, this.now, this.cfg);
    this.state = r.state;
    this.outcomes.push(r.outcome);
    this.exec(r.effects);
    this.onStep?.(before, r.state, this.now, r);
    return r;
  }

  private exec(effects: Effect[]) {
    for (const e of effects) {
      if (e.kind === 'AUDIT') {
        this.audit.push({ at: this.now, eventType: e.eventType, direction: e.direction, details: e.details });
      } else if (e.kind === 'CANCEL_TIMERS') {
        this.gen += 1;
      } else if (e.kind === 'SCHEDULE') {
        this.push(this.now + (e.afterMs > 0 ? Math.max(1, e.afterMs - this.earlyMs) : 0), { kind: 'TIMER', timer: e.timer, epoch: e.epoch });
      } else if (e.kind === 'SEND') {
        this.sent.push({ at: this.now, commandId: e.commandId, state: e.state, purpose: e.purpose });
        const b = this.behavior;
        if (b.kind === 'NEVER') continue;
        if (b.kind === 'AUTO_ACK') {
          this.push(this.now + b.delayMs, { kind: 'REPLY', reply: { commandId: e.commandId, result: 'ACK', reportedState: e.state } }, true);
        } else if (b.kind === 'DIVERGE') {
          this.push(this.now + b.delayMs, { kind: 'REPLY', reply: { commandId: e.commandId, result: 'ACK', reportedState: b.reported } }, true);
        } else {
          this.push(this.now + b.delayMs, { kind: 'REPLY', reply: { commandId: e.commandId, result: b.kind } }, true);
        }
      }
    }
  }

  private push(at: number, item: Scheduled['item'], isReply = false) {
    // Controller replies are not cancelled by CANCEL_TIMERS: gen -1 marks "never cancelled".
    this.queue.push({ at, seq: this.seq++, gen: isReply ? -1 : this.gen, item });
  }

  /** Advance virtual time by ms, firing everything due in order. */
  advance(ms: number) {
    this.runUntil(this.now + ms);
  }

  runUntil(t: number) {
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.queue[0];
      if (!next || next.at > t) break;
      this.queue.shift();
      if (next.gen !== -1 && next.gen !== this.gen) continue; // cancelled
      this.now = Math.max(this.now, next.at);
      if (next.item.kind === 'TIMER') {
        this.send({ kind: 'TIMER', timer: next.item.timer, epoch: next.item.epoch });
      } else {
        this.send({ kind: 'ACK', reply: next.item.reply });
      }
    }
    this.now = Math.max(this.now, t);
  }

  /** Run until no timer or reply is pending (bounded). */
  settle(maxMs = 600_000) {
    const limit = this.now + maxMs;
    for (;;) {
      const live = this.queue.filter((q) => q.gen === -1 || q.gen === this.gen);
      if (live.length === 0) return;
      const t = Math.min(...live.map((q) => q.at));
      if (t > limit) return;
      this.runUntil(t);
    }
  }

  // Convenience inputs.
  telemetry(e: TelemetryEvent) {
    return this.send({ kind: 'TELEMETRY', event: e });
  }
  arrive(vehicleId: string, direction: Direction, vehicleType: VehicleType = 'TRUCK', seq?: number) {
    const n = seq ?? (this.seqNo[vehicleId] = (this.seqNo[vehicleId] ?? 0) + 1);
    return this.telemetry({
      eventId: `${vehicleId}-A-${n}-${this.seq++}`,
      type: 'VEHICLE_ARRIVED',
      vehicleId,
      vehicleType,
      sequenceNo: n,
      timestamp: this.now,
      direction,
    });
  }
  clear(vehicleId: string, vehicleType: VehicleType = 'TRUCK', seq?: number) {
    const n = seq ?? (this.seqNo[vehicleId] = (this.seqNo[vehicleId] ?? 0) + 1);
    return this.telemetry({
      eventId: `${vehicleId}-C-${n}-${this.seq++}`,
      type: 'VEHICLE_CLEARED',
      vehicleId,
      vehicleType,
      sequenceNo: n,
      timestamp: this.now,
    });
  }
  operator(command: OperatorCommand) {
    return this.send({ kind: 'OPERATOR', command });
  }
  manual(phase: Phase, operatorId?: string, ttlMs?: number) {
    return this.operator({ command: 'MANUAL_GREEN_REQUEST', phase, ...(operatorId ? { operatorId } : {}), ...(ttlMs ? { ttlMs } : {}) });
  }
  ack(reply: ControllerReply) {
    return this.send({ kind: 'ACK', reply });
  }
  boot() {
    return this.send({ kind: 'BOOT' });
  }

  get queues() {
    return queuesOf(this.state.vehicles);
  }
  auditTypes() {
    return this.audit.map((a) => a.eventType);
  }
}

// Invariant checker, usable as Simulator.onStep.

/** Tracks when `actual` last changed, to prove the yellow and all-red dwell times. */
export function makeInvariantChecker(cfg: Config = DEFAULT_CONFIG) {
  let actualSince = new Map<string, number>();
  return (before: JunctionState, after: JunctionState, now: number, r: EngineResult) => {
    // 1. never two greens, desired or actual (assertSafe checks both)
    assertSafe(after);
    for (const s of [after.desired, after.actual]) {
      const l = lampsOf(s);
      if ((l.NORTH === 'GREEN' || l.SOUTH === 'GREEN') && (l.EAST === 'GREEN' || l.WEST === 'GREEN')) {
        throw new Error(`conflicting greens in ${s}`);
      }
    }
    // 2. epoch never decreases, queues never negative, ACTIVE records have a direction
    if (after.epoch < before.epoch) throw new Error('epoch decreased');
    for (const n of Object.values(queuesOf(after.vehicles))) if (n < 0) throw new Error('negative queue');
    for (const v of Object.values(after.vehicles)) {
      if (v.status === 'ACTIVE' && !v.direction) throw new Error('ACTIVE vehicle without direction');
    }
    if (after.pending && after.pending.state !== after.desired) throw new Error('pending.state differs from desired');
    // 3. desired transitions follow the table; fail-safe may jump to ALL_RED only while DEGRADED
    if (after.desired !== before.desired) {
      const failsafeJump = after.desired === 'ALL_RED' && after.mode === 'DEGRADED';
      if (!isAllowedTransition(before.desired, after.desired) && !failsafeJump) {
        throw new Error(`illegal desired transition ${before.desired} -> ${after.desired} (${after.mode})`);
      }
      // A command is issued from a confirmed state: the previous command must be confirmed
      // (actual equals the previous desired) by the end of this very step.
      if (after.actual !== before.desired && !failsafeJump) {
        throw new Error(`${after.desired} issued while ${before.desired} unconfirmed (actual ${after.actual})`);
      }
      if (after.desired === 'NS_GREEN' || after.desired === 'EW_GREEN') {
        // 4. GREEN only after a validated ALL_RED actual that has held for ALL_RED_MS
        if (after.actual !== 'ALL_RED' || before.desired !== 'ALL_RED') throw new Error('GREEN issued without confirmed ALL_RED');
        if (after.allRedSince === null || now - after.allRedSince < cfg.ALL_RED_MS) throw new Error('GREEN issued before the ALL_RED hold elapsed');
        if (after.mode === 'DEGRADED') throw new Error('GREEN issued while DEGRADED');
      }
      if (after.desired === 'ALL_RED' && !failsafeJump) {
        const since = actualSince.get(after.actual) ?? Number.NEGATIVE_INFINITY;
        if (now - since < cfg.YELLOW_MS) throw new Error(`ALL_RED issued ${now - since}ms after yellow, less than ${cfg.YELLOW_MS}`);
      }
    }
    // 5. every SCHEDULE effect is stamped with the epoch the result ends on
    for (const e of r.effects) {
      if (e.kind === 'SCHEDULE' && e.epoch !== after.epoch) throw new Error(`SCHEDULE ${e.timer} stamped ${e.epoch}, state epoch ${after.epoch}`);
    }
    if (after.actual !== before.actual) actualSince = new Map([[after.actual, now]]);
  };
}

// Tiny seeded PRNG (mulberry32). No dependency.
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T,
  };
}
