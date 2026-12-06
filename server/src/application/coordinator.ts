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

const MAX_PENDING_REPLIES = 100;
export const MAX_JUNCTIONS = 50;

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

/**
 * Bounded growth. CLEARED vehicle records (tombstones) older than `tombstoneRetentionMs` are deleted and
 * processed_events older than `eventRetentionMs` are pruned, every `every` runs per coordinator and on boot.
 * Tradeoff: a sequence replay older than the window for a purged vehicle id would be accepted as new.
 */
export interface MaintenanceConfig {
  tombstoneRetentionMs: number;
  eventRetentionMs: number;
  every: number;
}
export const DEFAULT_MAINTENANCE: MaintenanceConfig = { tombstoneRetentionMs: 3_600_000, eventRetentionMs: 86_400_000, every: 200 };

export interface CoordinatorDeps {
  store: Store;
  clock: Clock;
  controller: SimulatedController;
  config?: Config;
  maintenance?: Partial<MaintenanceConfig>;
  /** Test seam: awaited inside the junction lock between load and commit, to prove the mutex serialises. */
  yieldInLock?: (junctionId: string) => Promise<void>;
  onError?: (msg: string, err: unknown) => void;
}

/**
 * The application layer. Every state-changing input for junction J runs inside mutex(J):
 * load, apply, then ONE transaction (state + audit rows + processed_events). Only after the
 * commit are timers armed and SEND issued, both still inside the lock so send order equals commit order
 * (persist-then-send; the controller reply is async). Replies and timer fires re-enter via the mutex.
 */
export class Coordinator {
  private readonly mutex = new KeyedMutex();
  private readonly timers: TimerRegistry;
  private readonly cfg: Config;
  private readonly startedAt: number;
  private closed = false;
  private readonly maint: MaintenanceConfig;
  private runs = 0;
  private readonly delayedReplies = new Map<string, number>();

  constructor(private readonly deps: CoordinatorDeps) {
    this.timers = new TimerRegistry(deps.clock);
    this.cfg = deps.config ?? DEFAULT_CONFIG;
    this.startedAt = deps.clock.nowMs();
    this.maint = { ...DEFAULT_MAINTENANCE, ...deps.maintenance };
  }

  // ---- reads (synchronous, lock-free: better-sqlite3 is single-threaded) ----

  view(st: JunctionState) {
    return toSnapshot(st, this.deps.clock.nowMs(), this.deps.controller.getBehavior(st.id), this.cfg);
  }
  list() {
    return this.deps.store.listJunctions({ activeOnly: true }).map((s) => this.view(s));
  }
  get(id: string) {
    const st = this.deps.store.loadJunction(id, { activeOnly: true });
    if (!st) throw notFound(id);
    return this.view(st);
  }
  health() {
    return {
      status: 'ok' as const,
      junctions: this.deps.store.junctionIds().length,
      uptimeSec: Math.max(0, Math.floor((this.deps.clock.nowMs() - this.startedAt) / 1000)),
    };
  }

  // ---- lifecycle ----

  /** BOOT every persisted junction exactly once. Timers are never restored. */
  async boot(): Promise<void> {
    this.maintain(this.deps.store.junctionIds());
    for (const id of this.deps.store.junctionIds()) {
      await this.run(id, (s, now) => {
        const r = apply(s, { kind: 'BOOT' }, now, this.cfg);
        return { result: r, value: undefined };
      });
    }
  }

  shutdown(): void {
    this.closed = true;
    this.timers.cancelEverything();
    this.deps.controller.dispose();
    this.delayedReplies.clear();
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
      const taken = new Set(store.junctionIds());
      if (id !== undefined && taken.has(id)) throw new AppError(409, 'JUNCTION_EXISTS', `Junction ${id} already exists`);
      if (taken.size >= MAX_JUNCTIONS) throw new AppError(409, 'JUNCTION_LIMIT', `At most ${MAX_JUNCTIONS} junctions are supported`);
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
    const id = req.junctionId ?? this.deps.store.junctionIds()[0];
    if (!id) throw new AppError(404, 'JUNCTION_NOT_FOUND', 'No junction exists');
    const status = await this.run<TelemetryStatus>(id, (st, now) => {
      const rec = this.deps.store.recordEvent(req.event.eventId, id, hashPayload({ ...req.payload, junction_id: id }), now);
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
    }, req.event.vehicleId);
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
    if (this.closed) return Promise.resolve({ code: 'NOOP', detail: 'shutting down' });
    return this.run(id, (st, now) => {
      const r = apply(st, { kind: 'ACK', reply }, now, this.cfg);
      return { result: r, value: r.outcome };
    });
  }

  /** Simulated delayed reply. Delivery goes through the same exclusive path. */
  deliverReplyLater(id: string, reply: ControllerReply, delayMs: number): void {
    if (this.closed) return;
    const n = this.delayedReplies.get(id) ?? 0;
    if (n >= MAX_PENDING_REPLIES) throw new AppError(429, 'TOO_MANY_PENDING', `More than ${MAX_PENDING_REPLIES} delayed replies are pending for junction ${id}`);
    this.delayedReplies.set(id, n + 1);
    this.timers.arm(`${id}#replies`, delayMs, () => {
      const left = (this.delayedReplies.get(id) ?? 1) - 1;
      if (left <= 0) this.delayedReplies.delete(id);
      else this.delayedReplies.set(id, left);
      void this.handleReply(id, reply).catch((e) => this.fail('delayed reply failed', e));
    });
  }

  private onTimer(id: string, input: Extract<EngineInput, { kind: 'TIMER' }>): void {
    if (this.closed) return;
    this.run(id, (st, now) => {
      const r = apply(st, input, now, this.cfg);
      return { result: r, value: undefined };
    }).catch((e) => this.fail(`timer ${input.timer} failed`, e));
  }

  // ---- machinery ----

  /** `vehicleId`: the one vehicle whose record (even CLEARED) the step reads. All other tombstones stay in the database. */
  private async run<T>(id: string, fn: (st: JunctionState, now: number) => Step<T>, vehicleId?: string): Promise<T> {
    if (this.closed) throw new AppError(503, 'SHUTTING_DOWN', 'Server is shutting down');
    return this.mutex.runExclusive(id, async () => {
      const { store, clock } = this.deps;
      if (++this.runs % this.maint.every === 0) this.maintain([id]);
      const st = store.loadJunction(id, { activeOnly: true, ...(vehicleId !== undefined ? { vehicleId } : {}) });
      if (!st) throw notFound(id);
      if (this.deps.yieldInLock) await this.deps.yieldInLock(id);
      const now = clock.nowMs();
      const step = store.transaction(() => {
        const s = fn(st, now);
        const post = s.result?.state ?? st;
        if (s.result && s.result.state !== st) store.saveJunction(s.result.state, st);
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
      // Persist-then-send, still inside the lock so send order equals commit order. The controller's
      // reply is asynchronous, so the lock is never held across the controller's latency.
      const sends = step.result ? this.arm(id, step.result.effects) : [];
      if (!this.closed) {
        for (const e of sends) {
          try {
            this.deps.controller.send(id, e.commandId, e.state);
          } catch (err) {
            this.fail('controller send failed', err);
            const post = step.result!.state;
            store.transaction(() =>
              store.appendAudit({
                junctionId: id, eventType: 'COMMAND_SEND_FAILED', direction: null, mode: post.mode, desiredState: post.desired,
                actualState: post.actual, details: { commandId: e.commandId, state: e.state, error: String((err as Error)?.message ?? err) }, createdAt: clock.nowMs(),
              }),
            );
          }
        }
      }
      return step.value;
    });
  }

  /** Post-commit effects in list order. Returns the SENDs, which the caller issues inside the lock after the commit. */
  private arm(id: string, effects: Effect[]): Array<Extract<Effect, { kind: 'SEND' }>> {
    const sends: Array<Extract<Effect, { kind: 'SEND' }>> = [];
    for (const e of effects) {
      if (e.kind === 'CANCEL_TIMERS') this.timers.cancelAll(id);
      else if (e.kind === 'SCHEDULE') {
        const dedupe = e.timer === 'MIN_GREEN_EXPIRED' || e.timer === 'STARVATION_CHECK' ? `${e.timer}:${e.epoch}` : undefined;
        this.timers.arm(id, e.afterMs, () => this.onTimer(id, { kind: 'TIMER', timer: e.timer, epoch: e.epoch }), dedupe);
      } else if (e.kind === 'SEND') sends.push(e);
    }
    return sends;
  }

  /** Opportunistic cleanup, see MaintenanceConfig. Cheap: two indexed DELETEs. */
  private maintain(ids: string[]): void {
    const now = this.deps.clock.nowMs();
    this.deps.store.transaction(() => {
      for (const id of ids) this.deps.store.purgeCleared(id, now - this.maint.tombstoneRetentionMs);
      this.deps.store.pruneEvents(now - this.maint.eventRetentionMs);
    });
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
