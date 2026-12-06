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
import { copyVehicles, newVehicleMap, type Mode } from '../domain/types';
import { isYellow } from '../domain/signals';
import type { Clock } from '../infrastructure/clock';
import type { SimulatedController } from '../infrastructure/controller';
import { StoreConflictError, hashPayload, type Store } from '../infrastructure/store';
import { KeyedMutex } from './keyedMutex';
import { toSnapshot } from './snapshot';
import { getStats, stats } from './stats';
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
 * audit_logs is NOT pruned: it is the immutable compliance record (see Store.exportAudit and docs/OPERATIONS.md).
 * Env: TOMBSTONE_RETENTION_MS, EVENT_TTL_MS, MAINTENANCE_EVERY.
 */
export interface MaintenanceConfig {
  tombstoneRetentionMs: number;
  eventRetentionMs: number;
  every: number;
}
const envNum = (name: string, dflt: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return n;
};
export const maintenanceFromEnv = (): MaintenanceConfig => ({
  tombstoneRetentionMs: envNum('TOMBSTONE_RETENTION_MS', 3_600_000),
  eventRetentionMs: envNum('EVENT_TTL_MS', 86_400_000),
  every: envNum('MAINTENANCE_EVERY', 200),
});
/** Kept for importers: the defaults when no env override is set. */
export const DEFAULT_MAINTENANCE: MaintenanceConfig = { tombstoneRetentionMs: 3_600_000, eventRetentionMs: 86_400_000, every: 200 };

/**
 * Concurrency limits. `maxQueuePerJunction`: requests that may be waiting for, holding, or awaiting the group commit of
 * one junction at once; the next is rejected with 503 JUNCTION_BUSY instead of growing an unbounded promise chain.
 * `controllerSendTimeoutMs`: a controller `send` that returns a promise and does not settle in time is abandoned
 * (COMMAND_SEND_FAILED audit row); it is never awaited under the lock. Env: MAX_QUEUE_PER_JUNCTION, CONTROLLER_SEND_TIMEOUT_MS.
 */
export interface Limits {
  maxQueuePerJunction: number;
  controllerSendTimeoutMs: number;
  /**
   * Traffic classes. Only ORDINARY telemetry is limited, and only up to this fraction of `maxQueuePerJunction`, so
   * control inputs keep headroom. Control inputs (timer fires, controller ACKs and delayed replies, operator commands
   * including RETURN_TO_AUTOMATIC, EMERGENCY telemetry, boot) are never rejected: dropping one would strand a junction
   * (a lost ACK_TIMEOUT means no failsafe). Env: TELEMETRY_QUEUE_FRACTION (0 to 1].
   */
  telemetryQueueFraction: number;
}
export const limitsFromEnv = (): Limits => {
  const telemetryQueueFraction = envNum('TELEMETRY_QUEUE_FRACTION', 0.8);
  if (telemetryQueueFraction > 1) throw new Error(`TELEMETRY_QUEUE_FRACTION must be in (0, 1], got "${process.env.TELEMETRY_QUEUE_FRACTION}"`);
  return {
    maxQueuePerJunction: envNum('MAX_QUEUE_PER_JUNCTION', 500),
    controllerSendTimeoutMs: envNum('CONTROLLER_SEND_TIMEOUT_MS', 2000),
    telemetryQueueFraction,
  };
};

/** Typed backpressure error: the transport's AppError handler already maps it to HTTP 503. */
export class QueueFullError extends AppError {
  constructor(readonly junctionId: string, readonly depth: number, readonly limit: number) {
    super(503, 'JUNCTION_BUSY', `Junction ${junctionId} has ${depth} requests queued (limit ${limit}); retry shortly`);
  }
}

export interface CoordinatorDeps {
  store: Store;
  clock: Clock;
  controller: SimulatedController;
  config?: Config;
  maintenance?: Partial<MaintenanceConfig>;
  limits?: Partial<Limits>;
  /** Test seam: awaited inside the junction lock between reading the state and staging the write, to prove the mutex serialises. */
  yieldInLock?: (junctionId: string) => Promise<void>;
  onError?: (msg: string, err: unknown) => void;
  /** Domain events worth an operator's attention (signal and mode changes), emitted only AFTER the commit that made them true. */
  onEvent?: (level: 'info' | 'warn', msg: string, data: Record<string, unknown>) => void;
  /** Called once if a second writer is detected (optimistic version conflict). The process should exit; writes are already refused. */
  onFatal?: (err: Error) => void;
}

interface Staged<T> {
  value: T;
  durable: Promise<void>;
}

/**
 * The application layer: an actor per junction. The authoritative state of each junction is an in-memory aggregate
 * (`states`), loaded from SQLite once at boot (or on creation) and never reloaded except to recover from a failed commit.
 * SQLite is the write-through log: every input runs in mutex(J) as read-memory, apply, then STAGE the writes
 * (state + audit rows + processed_events) into the store's open group-commit transaction and update memory.
 * The lock is released at that point. The request is answered, and timers are armed and SEND is issued, only after the
 * shared COMMIT (fsync) succeeded, in staging order: persist-then-send, and send order equals commit order.
 * A COMMIT failure rolls the whole batch back, rejects its requests, runs none of their effects, and reloads the
 * affected junctions from disk.
 *
 * The critical section contains no external I/O and, in production, no await at all (the `yieldInLock` seam is test only).
 * The mutex therefore guarantees per-junction ordering and is where queue depth and wait time are measured; the unit
 * tests prove it holds when an await is injected.
 */
export class Coordinator {
  private readonly mutex = new KeyedMutex();
  private readonly timers: TimerRegistry;
  private readonly cfg: Config;
  private readonly startedAt: number;
  private closed = false;
  private fenced: Error | null = null;
  private readonly maint: MaintenanceConfig;
  private readonly lim: Limits;
  private runs = 0;
  private readonly delayedReplies = new Map<string, number>();
  /** The in-memory aggregates. ACTIVE vehicles only; tombstones live in SQLite and are fetched by id when an event needs one. */
  private readonly states = new Map<string, JunctionState>();
  private readonly depth = new Map<string, number>();
  /** Bumped when a junction's memory is reloaded behind the lock's back (failed COMMIT). */
  private readonly gen = new Map<string, number>();
  /** Staged-but-not-yet-committed runs per junction (drives the snapshot's `committed` marker). */
  private readonly uncommitted = new Map<string, number>();
  /** The last state known to be on disk, kept in case a reload after a failed COMMIT also fails. */
  private readonly lastCommitted = new Map<string, JunctionState>();

  constructor(private readonly deps: CoordinatorDeps) {
    this.timers = new TimerRegistry(deps.clock);
    this.cfg = deps.config ?? DEFAULT_CONFIG;
    this.startedAt = deps.clock.nowMs();
    this.maint = { ...maintenanceFromEnv(), ...deps.maintenance };
    this.lim = { ...limitsFromEnv(), ...deps.limits };
    deps.store.onCommit = (c) => stats.commit(c);
  }

  // ---- reads: served from memory, never touch the write path, never take the mutex ----
  // The state objects are immutable and replaced atomically, so a read sees a whole state. It may be at most one
  // group-commit window (a few ms) ahead of the disk; an ACKNOWLEDGED write is always already durable.

  view(st: JunctionState) {
    // `committed: false` means this snapshot reflects a write still inside its group-commit window (a few ms).
    return { ...toSnapshot(st, this.deps.clock.nowMs(), this.deps.controller.getBehavior(st.id), this.cfg), committed: !this.uncommitted.has(st.id) };
  }
  list() {
    return [...this.states.values()].map((s) => this.view(s));
  }
  get(id: string) {
    const st = this.states.get(id);
    if (!st) throw notFound(id);
    return this.view(st);
  }
  private modeCounts(): Record<Mode, number> {
    const c: Record<Mode, number> = { AUTOMATIC: 0, MANUAL: 0, EMERGENCY: 0, DEGRADED: 0 };
    for (const st of this.states.values()) c[st.mode]++;
    return c;
  }
  health() {
    return {
      status: 'ok' as const,
      junctions: this.states.size,
      uptimeSec: Math.max(0, Math.floor((this.deps.clock.nowMs() - this.startedAt) / 1000)),
    };
  }

  /** Application counters plus the store's commit and audit figures (a plain object the transport can serialise). */
  stats() {
    return {
      ...getStats(),
      store: this.deps.store.commitStats(),
      audit: this.deps.store.auditStats(),
      queues: Object.fromEntries(this.depth),
      junctions: this.states.size,
      // Current mode per junction (all four keys always present) so "stuck in DEGRADED right now" is alertable.
      junctionsByMode: this.modeCounts(),
      fenced: this.fenced !== null,
    };
  }

  // ---- lifecycle ----

  /** BOOT every persisted junction exactly once. Timers are never restored. */
  async boot(): Promise<void> {
    const ids = this.deps.store.junctionIds();
    for (const id of ids) {
      const st = this.deps.store.loadJunction(id, { activeOnly: true })!;
      this.states.set(id, st);
      this.lastCommitted.set(id, st);
    }
    await this.deps.store.stage(() => this.maintain(ids)).durable;
    await Promise.all(
      ids.map((id) =>
        this.run(id, (s, now) => {
          const r = apply(s, { kind: 'BOOT' }, now, this.cfg);
          return { result: r, value: undefined };
        }, undefined, true),
      ),
    );
  }

  shutdown(): void {
    this.closed = true;
    this.timers.cancelEverything();
    this.deps.controller.dispose();
    this.delayedReplies.clear();
    try {
      this.deps.store.flush(); // answer and persist whatever is already staged
    } catch (e) {
      this.fail('final flush failed', e);
    }
    this.deps.store.closeReaders();
  }

  /**
   * Creation: persist ALL_RED/AUTOMATIC/ONLINE plus a JUNCTION_CREATED audit row. The controller
   * adapter registers the junction at ALL_RED (its plant starts there), so controller and desired
   * state are aligned by construction. No command is needed, and issuing a command id outside the
   * engine's cmdSeq/epoch accounting would only create ACK_IGNORED noise. First real command is
   * the engine's own, once the 2 s all-red hold (counted from creation) has elapsed.
   */
  createJunction(id: string | undefined, name: string): Promise<ReturnType<Coordinator['view']>> {
    return this.mutex.runExclusive('__create__', async () => {
      this.assertWritable();
      const { store, clock, controller } = this.deps;
      const taken = new Set(this.states.keys());
      if (id !== undefined && taken.has(id)) throw new AppError(409, 'JUNCTION_EXISTS', `Junction ${id} already exists`);
      if (taken.size >= MAX_JUNCTIONS) throw new AppError(409, 'JUNCTION_LIMIT', `At most ${MAX_JUNCTIONS} junctions are supported`);
      const jid = id ?? nextFreeId(taken);
      const now = clock.nowMs();
      const st = createJunctionState(jid, name, now);
      const staged = this.stageWrite(() => {
        store.saveJunction(st);
        store.appendAudit({
          junctionId: jid, eventType: 'JUNCTION_CREATED', direction: null, mode: st.mode,
          desiredState: st.desired, actualState: st.actual, details: { name }, createdAt: now,
        });
      }, () => {
        controller.getBehavior(jid);
        this.states.set(jid, st);
        this.lastCommitted.set(jid, st);
      });
      await staged.durable;
      return this.view(st);
    });
  }

  /** Close a junction: remove it and its data. Runs under the junction lock so no input is half-applied. */
  closeJunction(id: string): Promise<{ closed: true; id: string }> {
    return this.mutex.runExclusive(id, async () => {
      this.assertWritable();
      if (!this.states.has(id)) throw notFound(id);
      const st = this.states.get(id)!;
      const staged = this.stageWrite(() => {
        this.deps.store.appendAudit({
          junctionId: id, eventType: 'JUNCTION_CLOSED', direction: null, mode: st.mode,
          desiredState: st.desired, actualState: st.actual, details: { name: st.name }, createdAt: this.deps.clock.nowMs(),
        });
        this.deps.store.deleteJunction(id);
      }, () => {
        this.timers.cancelAll(id);
        this.timers.cancelAll(`${id}#replies`);
        this.states.delete(id);
        this.lastCommitted.delete(id);
        this.delayedReplies.delete(id);
        this.deps.controller.remove(id);
      });
      await staged.durable;
      this.deps.onEvent?.('info', 'junction closed', { junction: id });
      return { closed: true as const, id };
    });
  }

  // ---- inputs ----

  async ingestTelemetry(req: TelemetryRequest): Promise<{ status: TelemetryStatus; junction_id: string }> {
    const id = req.junctionId ?? this.states.keys().next().value;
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
      // Throwing inside the staged write rolls back the processed_events row too.
      if (r.outcome.code === 'INVALID') throw new AppError(400, 'INVALID_PAYLOAD', r.outcome.detail ?? 'Invalid telemetry event');
      return { result: r, value: r.outcome.code as TelemetryStatus };
    }, req.event.vehicleId, req.event.vehicleType === 'EMERGENCY');
    stats.event(status === 'DUPLICATE_IGNORED');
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
    }, undefined, true);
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
    }, undefined, true);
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

  /**
   * A timer fire is a control input: it bypasses the queue limit, and if its run fails for any reason (a failed COMMIT, a
   * storage error) it is retried with backoff instead of being forgotten, because the registry entry is already gone.
   */
  private onTimer(id: string, input: Extract<EngineInput, { kind: 'TIMER' }>, attempt = 0): void {
    if (this.closed) return;
    this.run(id, (st, now) => {
      const r = apply(st, input, now, this.cfg);
      return { result: r, value: undefined };
    }, undefined, true).catch((e) => {
      this.fail(`timer ${input.timer} failed`, e);
      if (this.closed || this.fenced || this.deps.store.isFenced || !this.states.has(id)) return;
      this.timers.arm(id, Math.min(100 * 2 ** attempt, 5000), () => this.onTimer(id, input, attempt + 1));
    });
  }

  /**
   * Re-derive the timers a junction needs from its persisted state alone (the BOOT idea without BOOT's ALL_RED reset):
   * pending command -> ACK_TIMEOUT (+ FAILSAFE_RETRY), yellow -> YELLOW_DONE, degraded recovery -> ALL_RED_DONE, lease ->
   * LEASE_EXPIRED, and one immediate settle recheck that re-arms min-green, starvation and all-red waits. Early fires are
   * safe: the engine re-arms for what is left.
   */
  private rederiveTimers(id: string): void {
    const st = this.states.get(id);
    if (!st || this.closed) return;
    const c = this.cfg;
    const now = this.deps.clock.nowMs();
    this.timers.cancelAll(id);
    const arm = (timer: Extract<EngineInput, { kind: 'TIMER' }>['timer'], ms: number) =>
      this.timers.arm(id, Math.max(1, Math.ceil(ms)), () => this.onTimer(id, { kind: 'TIMER', timer, epoch: st.epoch }));
    if (st.pending) {
      arm('ACK_TIMEOUT', c.ACK_TIMEOUT_MS - (now - st.pending.sentAt));
      if (st.mode === 'DEGRADED' && st.pending.purpose === 'FAILSAFE') arm('FAILSAFE_RETRY', c.FAILSAFE_RETRY_MS);
    }
    if (st.manual) arm('LEASE_EXPIRED', st.manual.expiresAt - now);
    if (!st.pending && st.mode !== 'DEGRADED' && isYellow(st.actual) && st.desired === st.actual) arm('YELLOW_DONE', c.YELLOW_MS - (now - (st.actualSince ?? now)));
    if (!st.pending && st.mode === 'DEGRADED' && st.actual === 'ALL_RED') arm('ALL_RED_DONE', c.ALL_RED_MS - (now - (st.allRedSince ?? now)));
    arm('STARVATION_CHECK', 1);
  }

  // ---- machinery ----

  private assertWritable(): void {
    if (this.closed) throw new AppError(503, 'SHUTTING_DOWN', 'Server is shutting down');
    if (this.fenced || this.deps.store.isFenced) throw new AppError(503, 'WRITER_CONFLICT', 'Another process has written this database; this server refuses to write and must be restarted');
  }

  /** Store.stage with writer-conflict handling: a version conflict fences this process for good. */
  private stageWrite<T>(fn: () => T, after?: () => void, onFail?: (e: unknown) => void): Staged<T> {
    try {
      return this.deps.store.stage(fn, after, onFail);
    } catch (e) {
      if (e instanceof StoreConflictError) {
        this.fenced = e;
        stats.conflict();
        this.fail('writer conflict: another process wrote this database', e);
        this.deps.onFatal?.(e);
        throw new AppError(503, 'WRITER_CONFLICT', e.message);
      }
      throw e;
    }
  }

  /** `vehicleId`: the one vehicle whose record (even CLEARED) the step reads. All other tombstones stay in the database. */
  private async run<T>(id: string, fn: (st: JunctionState, now: number) => Step<T>, vehicleId?: string, control = false): Promise<T> {
    this.assertWritable();
    const queued = this.depth.get(id) ?? 0;
    const limit = Math.max(1, Math.floor(this.lim.maxQueuePerJunction * this.lim.telemetryQueueFraction));
    if (!control && queued >= limit) {
      stats.busy();
      throw new QueueFullError(id, queued, limit);
    }
    this.depth.set(id, queued + 1);
    stats.depth(queued + 1);
    const enqueuedAt = process.hrtime.bigint();
    try {
      const staged = await this.mutex.runExclusive(id, () => this.critical(id, fn, vehicleId, enqueuedAt));
      await staged.durable; // resolves after COMMIT and after this request's timers/SEND ran
      return staged.value;
    } finally {
      const left = (this.depth.get(id) ?? 1) - 1;
      if (left <= 0) this.depth.delete(id);
      else this.depth.set(id, left);
    }
  }

  /** Inside mutex(id). Reads memory, applies, stages the write-through, swaps the in-memory state. */
  private async critical<T>(id: string, fn: (st: JunctionState, now: number) => Step<T>, vehicleId: string | undefined, enqueuedAt: bigint): Promise<Staged<T>> {
    stats.wait(Number(process.hrtime.bigint() - enqueuedAt) / 1e6);
    this.assertWritable();
    let st = this.states.get(id);
    if (!st) throw notFound(id);
    const gen = this.gen.get(id) ?? 0;
    if (this.deps.yieldInLock) await this.deps.yieldInLock(id); // test seam: models an await between read and write
    this.assertWritable();
    const { store, clock } = this.deps;
    // `st` was read BEFORE the yield on purpose: if the mutex were removed, a concurrent step would be lost and the
    // serializability tests would fail. The only legitimate change under the lock is recover() after a failed COMMIT.
    if ((this.gen.get(id) ?? 0) !== gen) {
      st = this.states.get(id);
      if (!st) throw notFound(id);
    }
    const now = clock.nowMs();
    let base = st;
    if (vehicleId !== undefined && !(vehicleId in st.vehicles)) {
      const rec = store.loadVehicle(id, vehicleId); // a tombstone (CLEARED) the sequence tracker must see
      if (rec) {
        const vs = copyVehicles(st.vehicles);
        vs[vehicleId] = rec;
        base = { ...st, vehicles: vs };
      }
    }
    let step!: Step<T>;
    let post = base;
    let next = st;
    const staged = this.stageWrite(
      () => {
        if (++this.runs % this.maint.every === 0) this.maintain([...this.states.keys()]);
        step = fn(base, now);
        post = step.result?.state ?? base;
        if (step.result && step.result.state !== base) store.saveJunction(step.result.state, base);
        const rows = [
          ...(step.result?.effects.filter((e): e is Extract<Effect, { kind: 'AUDIT' }> => e.kind === 'AUDIT') ?? []),
          ...(step.audits ?? []),
        ];
        for (const a of rows) {
          store.appendAudit({
            junctionId: id, eventType: a.eventType, direction: a.direction, mode: post.mode,
            desiredState: post.desired, actualState: post.actual, details: 'details' in a ? a.details : {}, createdAt: now,
          });
        }
        // Swap memory as the LAST step of the staged unit, so nothing after it can throw and leave memory ahead of the
        // savepoint. A synchronous flush inside stage() (MAX_BATCH) that fails then runs recover() AFTER this swap, so the
        // reloaded disk state wins. `next` and the uncommitted marker must exist before any after-callback can run.
        next = post === base ? st : post.vehicles === st.vehicles ? post : activeOnly(post);
        this.states.set(id, next);
        this.uncommitted.set(id, (this.uncommitted.get(id) ?? 0) + 1);
        return step.value;
      },
      () => this.afterCommit(id, base, post, step, next),
      () => this.recover(id),
    );
    return { value: staged.value, durable: staged.durable };
  }

  /** Post-commit, in staging order: transition counters, timers, then SEND. Runs inside Store.flush, outside any lock. */
  private afterCommit(id: string, before: JunctionState, post: JunctionState, step: Step<unknown>, next: JunctionState): void {
    const n = (this.uncommitted.get(id) ?? 1) - 1;
    if (n <= 0) this.uncommitted.delete(id);
    else this.uncommitted.set(id, n);
    this.lastCommitted.set(id, next);
    if (post.desired !== before.desired) stats.transition();
    if (post.mode === 'DEGRADED' && before.mode !== 'DEGRADED') stats.degraded();
    this.announce(id, before, post);
    if (this.closed || !step.result) return;
    const sends = this.arm(id, step.result.effects, post.mode !== 'DEGRADED');
    for (const e of sends) this.sendOne(id, e, post);
  }

  /** One log line per signal or mode change. Telemetry is deliberately not logged (volume); the audit table has everything. */
  private announce(id: string, before: JunctionState, post: JunctionState): void {
    const emit = this.deps.onEvent;
    if (!emit) return;
    if (post.mode !== before.mode) {
      if (post.mode === 'DEGRADED') emit('warn', `junction ${id} entered DEGRADED`, { junctionId: id, from: before.mode, to: post.mode, reason: post.degradedReason, desired: post.desired, actual: post.actual });
      else emit('info', `junction ${id} mode ${before.mode} to ${post.mode}`, { junctionId: id, from: before.mode, to: post.mode });
    }
    if (post.desired !== before.desired) emit('info', `junction ${id} signal ${before.desired} to ${post.desired}`, { junctionId: id, from: before.desired, to: post.desired, mode: post.mode });
  }

  /** The batch holding this junction's staged write failed to COMMIT: memory is ahead of disk, so reload the committed state. */
  private recover(id: string): void {
    this.gen.set(id, (this.gen.get(id) ?? 0) + 1);
    this.uncommitted.delete(id);
    try {
      const fresh = this.deps.store.loadJunction(id, { activeOnly: true });
      if (fresh) {
        this.states.set(id, fresh);
        this.lastCommitted.set(id, fresh);
      } else {
        this.states.delete(id);
        this.lastCommitted.delete(id);
      }
    } catch (e) {
      // Keep serving (and operating on) the last state known to be on disk rather than letting the junction vanish.
      const last = this.lastCommitted.get(id);
      if (last) this.states.set(id, last);
      else this.states.delete(id);
      this.fail('could not reload a junction after a failed commit', e);
    }
    this.rederiveTimers(id); // the failed batch ran none of its effects: rebuild the timers from the state on disk
  }

  /**
   * The controller call, outside every lock. A sync throw, a rejected promise, or a promise that does not settle within
   * `controllerSendTimeoutMs` each become one COMMAND_SEND_FAILED audit row; the lock is never involved.
   */
  private sendOne(id: string, e: Extract<Effect, { kind: 'SEND' }>, post: JunctionState): void {
    let done = false;
    const failed = (err: unknown, timeout: boolean) => {
      if (done) return;
      done = true;
      stats.sendFailure(timeout);
      this.fail(timeout ? 'controller send timed out' : 'controller send failed', err);
      if (this.closed) return;
      try {
        this.stageWrite(() =>
          this.deps.store.appendAudit({
            junctionId: id, eventType: 'COMMAND_SEND_FAILED', direction: null, mode: post.mode, desiredState: post.desired,
            actualState: post.actual, details: { commandId: e.commandId, state: e.state, error: String((err as Error)?.message ?? err) }, createdAt: this.deps.clock.nowMs(),
          }),
        );
      } catch (auditErr) {
        this.fail('could not record COMMAND_SEND_FAILED', auditErr);
      }
    };
    try {
      const r: unknown = this.deps.controller.send(id, e.commandId, e.state);
      if (r && typeof (r as PromiseLike<unknown>).then === 'function') {
        const h = this.deps.clock.setTimeout(() => failed(new Error(`controller send timed out after ${this.lim.controllerSendTimeoutMs} ms`), true), this.lim.controllerSendTimeoutMs);
        (r as PromiseLike<unknown>).then(
          () => { done = true; this.deps.clock.clearTimeout(h); },
          (err) => { this.deps.clock.clearTimeout(h); failed(err, false); },
        );
      }
    } catch (err) {
      failed(err, false);
    }
  }

  /** Post-commit effects in list order. Returns the SENDs, which the caller issues right after. */
  private arm(id: string, effects: Effect[], dedupeAllRed: boolean): Array<Extract<Effect, { kind: 'SEND' }>> {
    const sends: Array<Extract<Effect, { kind: 'SEND' }>> = [];
    for (const e of effects) {
      if (e.kind === 'CANCEL_TIMERS') this.timers.cancelAll(id);
      else if (e.kind === 'SCHEDULE') {
        // Recheck timers fire into settle(), which re-evaluates and re-arms what is still needed, so one per (kind, epoch) is
        // enough: without this, N arrivals during the all-red hold armed N ALL_RED_DONE timers that all fired at its end
        // (a burst of N lock round trips). ALL_RED_DONE is not a pure recheck while DEGRADED (recovery waits on it), so it is
        // deduped only in AUTOMATIC/MANUAL/EMERGENCY.
        const recheck = e.timer === 'MIN_GREEN_EXPIRED' || e.timer === 'STARVATION_CHECK' || (e.timer === 'ALL_RED_DONE' && dedupeAllRed);
        const dedupe = recheck ? `${e.timer}:${e.epoch}` : undefined;
        this.timers.arm(id, e.afterMs, () => this.onTimer(id, { kind: 'TIMER', timer: e.timer, epoch: e.epoch }), dedupe);
      } else if (e.kind === 'SEND') sends.push(e);
    }
    return sends;
  }

  /** Opportunistic cleanup, see MaintenanceConfig. Cheap: indexed DELETEs, inside the caller's staged write (no extra commit). */
  private maintain(ids: string[]): void {
    const now = this.deps.clock.nowMs();
    for (const id of ids) this.deps.store.purgeCleared(id, now - this.maint.tombstoneRetentionMs);
    this.deps.store.pruneEvents(now - this.maint.eventRetentionMs);
  }

  private fail(msg: string, err: unknown): void {
    (this.deps.onError ?? ((m, e) => console.error(m, e)))(msg, err);
  }
}

/** Drop non-ACTIVE vehicle records (tombstones stay in SQLite) so memory holds exactly what a hot-path load used to. */
function activeOnly(s: JunctionState): JunctionState {
  let clean = true;
  for (const v of Object.values(s.vehicles)) {
    if (v.status !== 'ACTIVE') {
      clean = false;
      break;
    }
  }
  if (clean) return s;
  const vs = newVehicleMap();
  for (const v of Object.values(s.vehicles)) if (v.status === 'ACTIVE') vs[v.vehicleId] = v;
  return { ...s, vehicles: vs };
}

const notFound = (id: string) => new AppError(404, 'JUNCTION_NOT_FOUND', `Junction ${id} not found`);

function nextFreeId(taken: Set<string>): string {
  for (let i = 0; i < 26; i++) {
    const c = String.fromCharCode(65 + i);
    if (!taken.has(c)) return c;
  }
  for (let n = taken.size + 1; ; n++) if (!taken.has(`J${n}`)) return `J${n}`;
}
