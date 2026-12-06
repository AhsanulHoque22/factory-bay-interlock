import {
  DEFAULT_CONFIG,
  apply,
  createJunctionState,
  type Config,
  type ControllerReply,
  type Direction,
  type Effect,
  type EngineInput,
  type EngineResult,
  type JunctionState,
  type OperatorCommand,
  type Outcome,
  type TelemetryEvent,
} from '../domain';
import type { Clock } from '../infrastructure/clock';
import type { SimulatedController } from '../infrastructure/controller';
import { hashPayload, type Store } from '../infrastructure/store';
import { KeyedMutex } from './keyedMutex';
import { toSnapshot } from './snapshot';
import { TimerRegistry } from './timers';

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type TelemetryStatus =
  | 'ENQUEUED'
  | 'DEQUEUED'
  | 'DUPLICATE_IGNORED'
  | 'STALE_OUT_OF_ORDER_IGNORED'
  | 'CLEARED_BEFORE_ARRIVED_TOMBSTONED';

export interface TelemetryRequest {
  event: TelemetryEvent;
  /** The normalised snake_case payload, hashed for idempotency (timestamp is excluded by the store). */
  payload: Record<string, unknown>;
  junctionId?: string;
}

interface Step<T> {
  result?: EngineResult;
  audits?: Array<{ eventType: string; direction: Direction | null; details: Record<string, unknown> }>;
  value: T;
}

const SEND_REJECTIONS: Record<string, [number, string]> = {
  REJECTED_LEASE_HELD: [409, 'LEASE_HELD'],
  REJECTED_EMERGENCY_ACTIVE: [409, 'EMERGENCY_ACTIVE'],
  REJECTED_DEGRADED: [409, 'JUNCTION_DEGRADED'],
  REJECTED_CONTROLLER_FAULT: [409, 'CONTROLLER_FAULT'],
};

export interface CoordinatorDeps {
  store: Store;
  clock: Clock;
  controller: SimulatedController;
  config?: Config;
  onError?: (msg: string, err: unknown) => void;
}

/**
 * The application layer. Every state-changing input for junction J runs inside mutex(J):
 * load, apply, then ONE transaction (state + audit rows + processed_events). Only after the
 * commit are timers armed (still inside the lock, they are synchronous and cheap). SEND runs
 * after the lock is released (persist-then-send). Replies and timer fires re-enter via the mutex.
 */
export class Coordinator {
  private readonly mutex = new KeyedMutex();
  private readonly timers: TimerRegistry;
  private readonly cfg: Config;
  private readonly startedAt: number;
  private closed = false;

  constructor(private readonly deps: CoordinatorDeps) {
    this.timers = new TimerRegistry(deps.clock);
    this.cfg = deps.config ?? DEFAULT_CONFIG;
    this.startedAt = deps.clock.nowMs();
  }

  // ---- reads (synchronous, lock-free: better-sqlite3 is single-threaded) ----

  view(st: JunctionState) {
    return toSnapshot(st, this.deps.clock.nowMs(), this.deps.controller.getBehavior(st.id), this.cfg);
  }
  list() {
    return this.deps.store.listJunctions().map((s) => this.view(s));
  }
  get(id: string) {
    const st = this.deps.store.loadJunction(id);
    if (!st) throw notFound(id);
    return this.view(st);
  }
  health() {
    return {
      status: 'ok' as const,
      junctions: this.deps.store.listJunctions().length,
      uptimeSec: Math.max(0, Math.floor((this.deps.clock.nowMs() - this.startedAt) / 1000)),
    };
  }

  // ---- lifecycle ----

  /** BOOT every persisted junction exactly once. Timers are never restored. */
  async boot(): Promise<void> {
    for (const st of this.deps.store.listJunctions()) {
      await this.run(st.id, (s, now) => {
        const r = apply(s, { kind: 'BOOT' }, now, this.cfg);
        return { result: r, value: undefined };
      });
    }
  }

  shutdown(): void {
    this.closed = true;
    this.timers.cancelEverything();
  }

  /**
   * Creation: persist ALL_RED/AUTOMATIC/ONLINE plus a JUNCTION_CREATED audit row. The controller
   * adapter registers the junction at ALL_RED (its plant starts there), so controller and desired
   * state are aligned by construction. No command is needed, and issuing a command id outside the
   * engine's cmdSeq/epoch accounting would only create ACK_IGNORED noise. First real command is
   * the engine's own, once the 2 s all-red hold (counted from creation) has elapsed.
   */
  createJunction(id: string | undefined, name: string): Promise<ReturnType<Coordinator['view']>> {
    return this.mutex.runExclusive('__create__', () => {
      const { store, clock, controller } = this.deps;
      const taken = new Set(store.listJunctions().map((j) => j.id));
      if (id !== undefined && taken.has(id)) throw new AppError(409, 'JUNCTION_EXISTS', `Junction ${id} already exists`);
      const jid = id ?? nextFreeId(taken);
      const now = clock.nowMs();
      const st = createJunctionState(jid, name, now);
      store.transaction(() => {
        store.saveJunction(st);
        store.appendAudit({
          junctionId: jid, eventType: 'JUNCTION_CREATED', direction: null, mode: st.mode,
          desiredState: st.desired, actualState: st.actual, details: { name }, createdAt: now,
        });
      });
      controller.getBehavior(jid);
      return this.view(st);
    });
  }

  // ---- inputs ----

  async ingestTelemetry(req: TelemetryRequest): Promise<{ status: TelemetryStatus; junction_id: string }> {
    const id = req.junctionId ?? this.deps.store.listJunctions()[0]?.id;
    if (!id) throw new AppError(404, 'JUNCTION_NOT_FOUND', 'No junction exists');
    const status = await this.run<TelemetryStatus>(id, (st, now) => {
      const rec = this.deps.store.recordEvent(req.event.eventId, id, hashPayload(req.payload), now);
      if (rec !== 'NEW') {
        const eventType = rec === 'DUPLICATE_SAME' ? 'DUPLICATE_IGNORED' : 'IDEMPOTENCY_MISMATCH';
        return {
          audits: [{ eventType, direction: null, details: { eventId: req.event.eventId, vehicleId: req.event.vehicleId, sequenceNo: req.event.sequenceNo } }],
          value: 'DUPLICATE_IGNORED',
        };
      }
      const r = apply(st, { kind: 'TELEMETRY', event: req.event }, now, this.cfg);
      // Throwing inside the transaction rolls back the processed_events row too.
      if (r.outcome.code === 'INVALID') throw new AppError(400, 'INVALID_PAYLOAD', r.outcome.detail ?? 'Invalid telemetry event');
      return { result: r, value: r.outcome.code as TelemetryStatus };
    });
    return { status, junction_id: id };
  }

  async operate(id: string, command: OperatorCommand): Promise<{ accepted: true; mode: JunctionState['mode'] }> {
    type Res = { accepted: true; mode: JunctionState['mode'] } | { error: AppError };
    const v = await this.run<Res>(id, (st, now) => {
      const r = apply(st, { kind: 'OPERATOR', command }, now, this.cfg);
      const rej = SEND_REJECTIONS[r.outcome.code];
      if (rej) return { result: r, value: { error: new AppError(rej[0], rej[1], r.outcome.detail ?? r.outcome.code) } };
      if (r.outcome.code === 'INVALID') return { result: r, value: { error: new AppError(400, 'INVALID_PAYLOAD', r.outcome.detail ?? 'Invalid command') } };
      return { result: r, value: { accepted: true as const, mode: r.state.mode } };
    });
    // Rejections still persist their audit rows; the error is raised after the commit.
    if ('error' in v) throw v.error;
    return v;
  }

  /** Controller reply (from the adapter or POST /api/controller/ack). */
  handleReply(id: string, reply: ControllerReply): Promise<Outcome> {
    return this.run(id, (st, now) => {
      const r = apply(st, { kind: 'ACK', reply }, now, this.cfg);
      return { result: r, value: r.outcome };
    });
  }

  /** Simulated delayed reply. Delivery goes through the same exclusive path. */
  deliverReplyLater(id: string, reply: ControllerReply, delayMs: number): void {
    this.timers.arm(`${id}#replies`, delayMs, () => void this.handleReply(id, reply).catch((e) => this.fail('delayed reply failed', e)));
  }

  private onTimer(id: string, input: Extract<EngineInput, { kind: 'TIMER' }>): void {
    if (this.closed) return;
    this.run(id, (st, now) => {
      const r = apply(st, input, now, this.cfg);
      return { result: r, value: undefined };
    }).catch((e) => this.fail(`timer ${input.timer} failed`, e));
  }

  // ---- machinery ----

  private async run<T>(id: string, fn: (st: JunctionState, now: number) => Step<T>): Promise<T> {
    const { value, sends } = await this.mutex.runExclusive(id, () => {
      const { store, clock } = this.deps;
      const st = store.loadJunction(id);
      if (!st) throw notFound(id);
      const now = clock.nowMs();
      const step = store.transaction(() => {
        const s = fn(st, now);
        const post = s.result?.state ?? st;
        if (s.result && s.result.state !== st) store.saveJunction(s.result.state);
        const rows = [
          ...(s.result?.effects.filter((e): e is Extract<Effect, { kind: 'AUDIT' }> => e.kind === 'AUDIT') ?? []),
          ...(s.audits ?? []),
        ];
        for (const a of rows) {
          store.appendAudit({
            junctionId: id, eventType: a.eventType, direction: a.direction, mode: post.mode,
            desiredState: post.desired, actualState: post.actual, details: 'details' in a ? a.details : {}, createdAt: now,
          });
        }
        return s;
      });
      return { value: step.value, sends: step.result ? this.arm(id, step.result.effects) : [] };
    });
    // Outside the lock and the transaction: persist-then-send.
    if (!this.closed) for (const s of sends) this.deps.controller.send(id, s.commandId, s.state);
    return value;
  }

  /** Post-commit effects in list order. Returns the SENDs for the caller to perform outside the lock. */
  private arm(id: string, effects: Effect[]): Array<Extract<Effect, { kind: 'SEND' }>> {
    const sends: Array<Extract<Effect, { kind: 'SEND' }>> = [];
    for (const e of effects) {
      if (e.kind === 'CANCEL_TIMERS') this.timers.cancelAll(id);
      else if (e.kind === 'SCHEDULE') {
        this.timers.arm(id, e.afterMs, () => this.onTimer(id, { kind: 'TIMER', timer: e.timer, epoch: e.epoch }));
      } else if (e.kind === 'SEND') sends.push(e);
    }
    return sends;
  }

  private fail(msg: string, err: unknown): void {
    (this.deps.onError ?? ((m, e) => console.error(m, e)))(msg, err);
  }
}

const notFound = (id: string) => new AppError(404, 'JUNCTION_NOT_FOUND', `Junction ${id} not found`);

function nextFreeId(taken: Set<string>): string {
  for (let i = 0; i < 26; i++) {
    const c = String.fromCharCode(65 + i);
    if (!taken.has(c)) return c;
  }
  for (let n = taken.size + 1; ; n++) if (!taken.has(`J${n}`)) return `J${n}`;
}
