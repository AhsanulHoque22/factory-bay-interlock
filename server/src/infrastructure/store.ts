import { createHash } from 'node:crypto';
import { closeSync, openSync, statSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { newVehicleMap } from '../domain/types';
import type {
  Direction,
  JunctionState,
  Mode,
  SignalState,
  VehicleRecord,
} from '../domain/types';

export type RecordEventResult = 'NEW' | 'DUPLICATE_SAME' | 'DUPLICATE_DIFFERENT';

export interface AuditInput {
  junctionId: string;
  eventType: string;
  direction: Direction | null;
  mode: Mode;
  desiredState: SignalState;
  actualState: SignalState;
  details: Record<string, unknown>;
  createdAt: number;
}
export interface AuditRow extends AuditInput {
  id: number;
}
export interface AuditQuery {
  eventType?: string;
  direction?: Direction;
  mode?: Mode;
  limit?: number;
  beforeId?: number;
}

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) o[k] = stable((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

/** sha256 of a key-sorted JSON of the payload, excluding the top-level `timestamp` key. */
export function hashPayload(obj: Record<string, unknown>): string {
  const { timestamp: _t, ...rest } = obj;
  return createHash('sha256').update(JSON.stringify(stable(rest))).digest('hex');
}

type Row = Record<string, any>;

/** A second process wrote the same database (the junction row's version moved under us). Fatal for this writer. */
export class StoreConflictError extends Error {
  readonly code = 'WRITE_CONFLICT';
}

export interface StoreOptions {
  /** Staged writes per COMMIT before an immediate flush. */
  maxBatch?: number;
  /** wal_checkpoint(TRUNCATE) once the -wal file exceeds this many bytes (checked every `checkpointEveryCommits`). */
  walLimitBytes?: number;
  checkpointEveryCommits?: number;
  /** auditStats().alarm turns true past this many audit rows. Audit rows are immutable: the remedy is export and rotate, never delete. */
  auditAlarmRows?: number;
}
const envInt = (name: string, dflt: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
};
/** Env: MAX_BATCH, WAL_LIMIT_BYTES, CHECKPOINT_EVERY_COMMITS, AUDIT_ALARM_ROWS. */
export const storeOptionsFromEnv = (): Required<StoreOptions> => ({
  maxBatch: envInt('MAX_BATCH', 256),
  walLimitBytes: envInt('WAL_LIMIT_BYTES', 64 * 1024 * 1024),
  checkpointEveryCommits: envInt('CHECKPOINT_EVERY_COMMITS', 200),
  auditAlarmRows: envInt('AUDIT_ALARM_ROWS', 5_000_000),
});

export interface CommitInfo {
  runs: number;
  ms: number;
  ok: boolean;
}
interface Batch {
  runs: number;
  afters: Array<() => void>;
  fails: Array<(e: unknown) => void>;
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: unknown) => void;
}

export class Store {
  private readonly opt: Required<StoreOptions>;
  private readonly stmts = new Map<string, Database.Statement>();
  /** Last known row version per junction (optimistic concurrency, see saveJunction). */
  private readonly versions = new Map<string, number>();
  private batch: Batch | null = null;
  /** While a stage runs: (junction, previous version) for every version bump, so a rolled-back savepoint can undo them. */
  private versionLog: Array<[string, number | undefined]> | null = null;
  /** Set by the first version conflict: this process must not write again. */
  private fenced: StoreConflictError | null = null;
  private readDb: Database.Database | null = null;
  private commits = 0;
  private failedCommits = 0;
  private maxBatchSeen = 0;
  private batchedRuns = 0;
  private commitNs = 0n;
  private lastCommitMs = 0;
  private checkpoints = 0;
  private commitsSinceCheck = 0;
  get isFenced(): boolean {
    return this.fenced !== null;
  }
  /** Observer for the application layer's stats (set by the Coordinator). */
  onCommit: ((c: CommitInfo) => void) | null = null;

  constructor(private readonly db: Database.Database, opts: StoreOptions = {}) {
    this.opt = { ...storeOptionsFromEnv(), ...opts };
  }

  private prep(sql: string): Database.Statement {
    let st = this.stmts.get(sql);
    if (!st) this.stmts.set(sql, (st = this.db.prepare(sql)));
    return st;
  }

  // ---- group commit -------------------------------------------------------------------------------------------
  //
  // Every write of the application layer is STAGED into one open BEGIN IMMEDIATE transaction and the COMMIT
  // (the fsync under synchronous=FULL) happens once per event-loop turn, or when `maxBatch` writes have piled up.
  // A caller's `durable` promise settles only after that COMMIT, and its `after` callback (timers, controller SEND)
  // runs only after it too, in staging order: persist-then-send holds, and no request is acknowledged before it is on disk.
  // Each stage runs in a SAVEPOINT, so a throwing step undoes only itself.

  stage<T>(fn: () => T, after?: () => void, onFail?: (e: unknown) => void): { value: T; durable: Promise<void> } {
    if (!this.batch) {
      this.db.exec('BEGIN IMMEDIATE');
      let resolve!: () => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
      promise.catch(() => undefined); // a batch nobody awaits must not become an unhandled rejection
      this.batch = { runs: 0, afters: [], fails: [], promise, resolve, reject };
      setImmediate(() => this.flush());
    }
    const b = this.batch;
    this.db.exec('SAVEPOINT stage');
    let value: T;
    const log: Array<[string, number | undefined]> = [];
    this.versionLog = log;
    try {
      value = fn();
    } catch (e) {
      this.db.exec('ROLLBACK TO stage; RELEASE stage');
      // The savepoint undid the rows; undo the in-memory row versions too, or the next save reports a false writer conflict.
      for (let i = log.length - 1; i >= 0; i--) {
        const [id, prev] = log[i]!;
        if (prev === undefined) this.versions.delete(id);
        else this.versions.set(id, prev);
      }
      if (b.runs === 0 && b.afters.length === 0) this.abortEmptyBatch();
      throw e;
    } finally {
      this.versionLog = null;
    }
    this.db.exec('RELEASE stage');
    b.runs++;
    if (after) b.afters.push(after);
    if (onFail) b.fails.push(onFail);
    const durable = b.promise;
    if (b.runs >= this.opt.maxBatch) this.flush();
    return { value, durable };
  }

  /** An all-failed batch holds nothing; close it so the transaction does not idle open. */
  private abortEmptyBatch(): void {
    const b = this.batch;
    this.batch = null;
    this.db.exec('ROLLBACK');
    b?.resolve();
  }

  /** COMMIT everything staged. Idempotent; synchronous (shutdown uses it). */
  flush(): void {
    const b = this.batch;
    if (!b) return;
    this.batch = null;
    const t = process.hrtime.bigint();
    try {
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        if (this.db.inTransaction) this.db.exec('ROLLBACK');
      } catch { /* the connection is already unusable */ }
      this.failedCommits++;
      this.versions.clear();
      this.onCommit?.({ runs: b.runs, ms: 0, ok: false });
      for (const f of b.fails) {
        try { f(e); } catch { /* keep failing the rest */ }
      }
      b.reject(e);
      return;
    }
    const dt = process.hrtime.bigint() - t;
    this.commits++;
    this.batchedRuns += b.runs;
    this.maxBatchSeen = Math.max(this.maxBatchSeen, b.runs);
    this.commitNs += dt;
    this.lastCommitMs = Number(dt) / 1e6;
    this.onCommit?.({ runs: b.runs, ms: this.lastCommitMs, ok: true });
    for (const a of b.afters) {
      try { a(); } catch (err) { queueMicrotask(() => { throw err; }); }
    }
    b.resolve();
    this.maybeCheckpoint();
  }

  commitStats() {
    return {
      commits: this.commits,
      failedCommits: this.failedCommits,
      maxBatch: this.maxBatchSeen,
      batchedRuns: this.batchedRuns,
      commitMsTotal: Number(this.commitNs) / 1e6,
      lastCommitMs: this.lastCommitMs,
      checkpoints: this.checkpoints,
      pending: this.batch?.runs ?? 0,
    };
  }

  /** Keeps the -wal file bounded even with a long-lived reader: TRUNCATE resets it to zero bytes. */
  private maybeCheckpoint(): void {
    if (this.db.memory || ++this.commitsSinceCheck < this.opt.checkpointEveryCommits) return;
    this.commitsSinceCheck = 0;
    try {
      if (statSync(`${this.db.name}-wal`).size < this.opt.walLimitBytes) return;
      this.db.pragma('wal_checkpoint(TRUNCATE)');
      this.checkpoints++;
    } catch { /* no wal yet, or a reader holds it: try again next interval */ }
  }

  /** BEGIN IMMEDIATE; nested calls (and calls inside an open batch) become savepoints. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /** Reads of committed data only: a separate read-only connection (WAL snapshot isolation) for file databases. */
  private reader(): Database.Database {
    if (this.db.memory) return this.db;
    if (!this.db.open) throw new TypeError('The database connection is not open');
    if (!this.readDb) {
      this.readDb = new Database(this.db.name, { readonly: true, fileMustExist: true });
      this.readDb.pragma('busy_timeout = 5000');
    }
    return this.readDb;
  }

  /** Release the read connection (the Coordinator calls this at shutdown, before the main connection closes). */
  closeReaders(): void {
    this.readDb?.close();
    this.readDb = null;
  }

  /**
   * Online backup (better-sqlite3 db.backup, which copies in page chunks between event-loop turns, so writers keep
   * running). Staged writes are flushed first, then the copy is verified with quick_check.
   * Restore: stop the server, copy the backup over DB_PATH, delete DB_PATH-wal / -shm / .lock leftovers, start.
   */
  async backup(dest: string): Promise<{ path: string; bytes: number; integrity: string }> {
    this.flush();
    await this.db.backup(dest);
    const copy = new Database(dest, { readonly: true });
    try {
      const res = copy.pragma('quick_check', { simple: true }) as string;
      return { path: dest, bytes: statSync(dest).size, integrity: res };
    } finally {
      copy.close();
    }
  }

  /** Audit growth figures for the size alarm. Rows are immutable and never deleted, so MAX(id) is the row count. */
  auditStats(): { rows: number; dbBytes: number; alarm: boolean; alarmRows: number } {
    const rows = ((this.reader().prepare('SELECT MAX(id) AS m FROM audit_logs').get() as Row).m as number | null) ?? 0;
    const pc = this.reader().pragma('page_count', { simple: true }) as number;
    const ps = this.reader().pragma('page_size', { simple: true }) as number;
    return { rows, dbBytes: pc * ps, alarm: rows > this.opt.auditAlarmRows, alarmRows: this.opt.auditAlarmRows };
  }

  /**
   * Archive path for the immutable audit log: stream rows (optionally up to an id) to an NDJSON file, read-only.
   * Nothing is deleted. To reclaim space, stop the server, keep the export and the DB file together as the record,
   * and start a fresh file (docs/OPERATIONS.md, "Audit growth and archive").
   */
  exportAudit(path: string, opts: { upToId?: number } = {}): { rows: number; lastId: number } {
    const fd = openSync(path, 'w');
    let rows = 0;
    let lastId = 0;
    try {
      const it = this.reader().prepare('SELECT * FROM audit_logs WHERE id <= ? ORDER BY id').iterate(opts.upToId ?? Number.MAX_SAFE_INTEGER);
      for (const r of it as Iterable<Row>) {
        writeSync(fd, JSON.stringify({ id: r.id, junctionId: r.junction_id, eventType: r.event_type, direction: r.direction, mode: r.mode, desiredState: r.desired_state, actualState: r.actual_state, details: JSON.parse(r.details_json), createdAt: r.created_at }) + '\n');
        rows++;
        lastId = r.id;
      }
    } finally {
      closeSync(fd);
    }
    return { rows, lastId };
  }

  /**
   * `activeOnly` hydrates ACTIVE vehicles only. Nothing but the per-vehicle sequence tracker reads CLEARED
   * records, and it needs just the event's own vehicle (see loadJunction), so hot paths never pay for tombstones.
   */
  listJunctions(opts: { activeOnly?: boolean } = {}): JunctionState[] {
    const rows = this.db.prepare('SELECT * FROM junctions ORDER BY rowid').all() as Row[];
    if (rows.length === 0) return [];
    // One query for every vehicle (no N+1), grouped by junction.
    const by = new Map<string, Row[]>();
    const sql = `SELECT * FROM junction_vehicles ${opts.activeOnly ? "WHERE status = 'ACTIVE' " : ''}ORDER BY rowid`;
    for (const v of this.db.prepare(sql).all() as Row[]) {
      const l = by.get(v.junction_id);
      if (l) l.push(v);
      else by.set(v.junction_id, [v]);
    }
    return rows.map((r) => this.hydrate(r, by.get(r.id) ?? []));
  }

  /** With `activeOnly`, loads ACTIVE vehicles plus `vehicleId`'s own record (whatever its status). */
  loadJunction(id: string, opts: { activeOnly?: boolean; vehicleId?: string } = {}): JunctionState | null {
    const r = this.prep('SELECT * FROM junctions WHERE id = ?').get(id) as Row | undefined;
    if (!r) return null;
    let vrows: Row[];
    if (opts.activeOnly) {
      vrows = this.prep("SELECT * FROM junction_vehicles WHERE junction_id = ? AND status = 'ACTIVE' ORDER BY rowid").all(id) as Row[];
      if (opts.vehicleId !== undefined) {
        const own = this.prep("SELECT * FROM junction_vehicles WHERE junction_id = ? AND vehicle_id = ? AND status != 'ACTIVE'").get(id, opts.vehicleId) as Row | undefined;
        if (own) vrows.push(own);
      }
    } else {
      vrows = this.prep('SELECT * FROM junction_vehicles WHERE junction_id = ? ORDER BY rowid').all(id) as Row[];
    }
    return this.hydrate(r, vrows);
  }

  /** Cheap existence and listing helpers that never hydrate vehicles. */
  hasJunction(id: string): boolean {
    return this.prep('SELECT 1 FROM junctions WHERE id = ?').get(id) !== undefined;
  }
  /** One vehicle record (any status), or null. The Coordinator uses it for the sequence tracker's tombstone lookup. */
  loadVehicle(junctionId: string, vehicleId: string): VehicleRecord | null {
    const v = this.prep('SELECT * FROM junction_vehicles WHERE junction_id = ? AND vehicle_id = ?').get(junctionId, vehicleId) as Row | undefined;
    if (!v) return null;
    return { vehicleId: v.vehicle_id, direction: v.direction, vehicleType: v.vehicle_type, status: v.status, lastSeq: v.last_seq, arrivedAt: v.arrived_at };
  }
  /** Remove a junction and everything stored for it (vehicles and dedupe memory). The audit log is append-only by design and is kept. Must run inside stage(). */
  deleteJunction(id: string): void {
    for (const t of ['junction_vehicles', 'processed_events']) this.prep(`DELETE FROM ${t} WHERE junction_id = ?`).run(id);
    this.prep('DELETE FROM junctions WHERE id = ?').run(id);
    this.versions.delete(id);
  }
  junctionIds(): string[] {
    return (this.prep('SELECT id FROM junctions ORDER BY rowid').all() as Row[]).map((r) => r.id);
  }

  /** Delete CLEARED vehicle rows last written before `cutoffMs`. Returns the number removed. */
  purgeCleared(junctionId: string, cutoffMs: number): number {
    return this.prep("DELETE FROM junction_vehicles WHERE junction_id = ? AND status = 'CLEARED' AND updated_at < ?").run(junctionId, cutoffMs).changes;
  }

  /** Delete dedupe rows processed before `cutoffMs`. Returns the number removed. */
  pruneEvents(cutoffMs: number): number {
    return this.prep('DELETE FROM processed_events WHERE processed_at < ?').run(cutoffMs).changes;
  }

  /**
   * With `prev` (the state this one was derived from), only vehicle rows whose record object
   * changed are written, so a save costs O(changed) writes. Without it, rows are synced exactly.
   */
  saveJunction(s: JunctionState, prev?: JunctionState): void {
    if (this.fenced) throw this.fenced;
    this.transaction(() => {
      const params = {
        id: s.id,
        name: s.name,
        mode: s.mode,
        degraded_reason: s.degradedReason,
        controller_status: s.controllerStatus,
        desired_state: s.desired,
        actual_state: s.actual,
        target_phase: s.targetPhase,
        epoch: s.epoch,
        cmd_seq: s.cmdSeq,
        pending_json: s.pending ? JSON.stringify(s.pending) : null,
        state_since: s.stateSince,
        green_started_at: s.greenStartedAt,
        red_since_ns: s.redSince.NS,
        red_since_ew: s.redSince.EW,
        all_red_since: s.allRedSince,
        manual_json: s.manual ? JSON.stringify(s.manual) : null,
        updated_at: s.updatedAt,
        recovery_cause: s.recoveryCause ?? null,
        actual_since: s.actualSince ?? null,
      };
      // Optimistic concurrency: the row version we last saw must still be the stored one. A mismatch means another
      // process wrote this database (the single-writer guard failed or was disabled). Fatal: our memory is stale.
      let known = this.versions.get(s.id);
      if (known === undefined) {
        const row = this.prep('SELECT version FROM junctions WHERE id = ?').get(s.id) as Row | undefined;
        if (row) known = row.version as number;
      }
      if (known === undefined) {
        this.prep(
          `INSERT INTO junctions (id, name, mode, degraded_reason, controller_status, desired_state, actual_state,
             target_phase, epoch, cmd_seq, pending_json, state_since, green_started_at, red_since_ns, red_since_ew,
             all_red_since, manual_json, updated_at, recovery_cause, actual_since, version)
           VALUES (@id, @name, @mode, @degraded_reason, @controller_status, @desired_state, @actual_state,
             @target_phase, @epoch, @cmd_seq, @pending_json, @state_since, @green_started_at, @red_since_ns,
             @red_since_ew, @all_red_since, @manual_json, @updated_at, @recovery_cause, @actual_since, 1)`,
        ).run(params);
        this.versionLog?.push([s.id, undefined]);
        this.versions.set(s.id, 1);
      } else {
        const r = this.prep(
          `UPDATE junctions SET name=@name, mode=@mode, degraded_reason=@degraded_reason, controller_status=@controller_status,
             desired_state=@desired_state, actual_state=@actual_state, target_phase=@target_phase, epoch=@epoch, cmd_seq=@cmd_seq,
             pending_json=@pending_json, state_since=@state_since, green_started_at=@green_started_at, red_since_ns=@red_since_ns,
             red_since_ew=@red_since_ew, all_red_since=@all_red_since, manual_json=@manual_json, updated_at=@updated_at,
             recovery_cause=@recovery_cause, actual_since=@actual_since, version=version + 1
           WHERE id=@id AND version=@known`,
        ).run({ ...params, known });
        if (r.changes !== 1) {
          this.versions.delete(s.id);
          this.fenced = new StoreConflictError(`Junction ${s.id} was changed by another writer (expected row version ${known}). Another server process is writing this database; this process must stop (the single-writer guard was bypassed).`);
          throw this.fenced;
        }
        this.versionLog?.push([s.id, known]);
        this.versions.set(s.id, known + 1);
      }

      const del = this.prep('DELETE FROM junction_vehicles WHERE junction_id = ? AND vehicle_id = ?');
      let upserts: string[];
      if (prev) {
        for (const id of Object.keys(prev.vehicles)) if (!Object.hasOwn(s.vehicles, id)) del.run(s.id, id);
        upserts = Object.keys(s.vehicles).filter((id) => !Object.hasOwn(prev.vehicles, id) || prev.vehicles[id] !== s.vehicles[id]);
      } else {
        const existing = this.prep('SELECT vehicle_id FROM junction_vehicles WHERE junction_id = ?').all(s.id) as Row[];
        for (const e of existing) if (!Object.hasOwn(s.vehicles, e.vehicle_id)) del.run(s.id, e.vehicle_id);
        upserts = Object.keys(s.vehicles);
      }
      const up = this.prep(
        `INSERT INTO junction_vehicles (junction_id, vehicle_id, direction, vehicle_type, status, last_seq, arrived_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(junction_id, vehicle_id) DO UPDATE SET direction=excluded.direction,
           vehicle_type=excluded.vehicle_type, status=excluded.status, last_seq=excluded.last_seq,
           arrived_at=excluded.arrived_at, updated_at=excluded.updated_at`,
      );
      for (const id of upserts) {
        const v = s.vehicles[id]!;
        up.run(s.id, v.vehicleId, v.direction, v.vehicleType, v.status, v.lastSeq, v.arrivedAt, s.updatedAt);
      }
    });
  }

  recordEvent(eventId: string, junctionId: string, payloadHash: string, nowMs: number): RecordEventResult {
    const r = this.prep('INSERT OR IGNORE INTO processed_events (event_id, junction_id, payload_hash, processed_at) VALUES (?, ?, ?, ?)').run(eventId, junctionId, payloadHash, nowMs);
    if (r.changes === 1) return 'NEW';
    const prev = this.prep('SELECT payload_hash FROM processed_events WHERE event_id = ?').get(eventId) as Row;
    return prev.payload_hash === payloadHash ? 'DUPLICATE_SAME' : 'DUPLICATE_DIFFERENT';
  }

  appendAudit(a: AuditInput): number {
    const r = this.prep(
      `INSERT INTO audit_logs (junction_id, event_type, direction, mode, desired_state, actual_state, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(a.junctionId, a.eventType, a.direction, a.mode, a.desiredState, a.actualState, JSON.stringify(a.details), a.createdAt);
    return Number(r.lastInsertRowid);
  }

  queryAudit(junctionId: string, q: AuditQuery): { items: AuditRow[]; nextBeforeId: number | null } {
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 100) || 100, 1), 500);
    const where = ['junction_id = ?'];
    const args: unknown[] = [junctionId];
    if (q.eventType !== undefined) (where.push('event_type = ?'), args.push(q.eventType));
    if (q.direction !== undefined) (where.push('direction = ?'), args.push(q.direction));
    if (q.mode !== undefined) (where.push('mode = ?'), args.push(q.mode));
    if (q.beforeId !== undefined) (where.push('id < ?'), args.push(q.beforeId));
    const rows = this.reader()
      .prepare(`SELECT * FROM audit_logs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit + 1) as Row[];
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(
      (r): AuditRow => ({
        id: r.id,
        junctionId: r.junction_id,
        eventType: r.event_type,
        direction: r.direction,
        mode: r.mode,
        desiredState: r.desired_state,
        actualState: r.actual_state,
        details: JSON.parse(r.details_json),
        createdAt: r.created_at,
      }),
    );
    return { items, nextBeforeId: more ? items[items.length - 1]!.id : null };
  }

  private hydrate(r: Row, vrows: Row[]): JunctionState {
    if (r.version !== undefined) this.versions.set(r.id, r.version);
    const vehicles = newVehicleMap();
    for (const v of vrows) {
      vehicles[v.vehicle_id] = {
        vehicleId: v.vehicle_id,
        direction: v.direction,
        vehicleType: v.vehicle_type,
        status: v.status,
        lastSeq: v.last_seq,
        arrivedAt: v.arrived_at,
      };
    }
    return {
      id: r.id,
      name: r.name,
      mode: r.mode,
      degradedReason: r.degraded_reason,
      controllerStatus: r.controller_status,
      desired: r.desired_state,
      actual: r.actual_state,
      targetPhase: r.target_phase,
      epoch: r.epoch,
      cmdSeq: r.cmd_seq,
      pending: r.pending_json ? JSON.parse(r.pending_json) : null,
      stateSince: r.state_since,
      greenStartedAt: r.green_started_at,
      redSince: { NS: r.red_since_ns, EW: r.red_since_ew },
      allRedSince: r.all_red_since,
      manual: r.manual_json ? JSON.parse(r.manual_json) : null,
      recoveryCause: r.recovery_cause ?? null,
      ...(r.actual_since !== null && r.actual_since !== undefined ? { actualSince: r.actual_since } : {}),
      vehicles,
      updatedAt: r.updated_at,
    };
  }
}
