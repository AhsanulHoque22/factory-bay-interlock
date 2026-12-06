import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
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

export class Store {
  constructor(private readonly db: Database.Database) {}

  /** BEGIN IMMEDIATE; nested calls become savepoints. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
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
    const r = this.db.prepare('SELECT * FROM junctions WHERE id = ?').get(id) as Row | undefined;
    if (!r) return null;
    let vrows: Row[];
    if (opts.activeOnly) {
      vrows = this.db.prepare("SELECT * FROM junction_vehicles WHERE junction_id = ? AND status = 'ACTIVE' ORDER BY rowid").all(id) as Row[];
      if (opts.vehicleId !== undefined) {
        const own = this.db.prepare("SELECT * FROM junction_vehicles WHERE junction_id = ? AND vehicle_id = ? AND status != 'ACTIVE'").get(id, opts.vehicleId) as Row | undefined;
        if (own) vrows.push(own);
      }
    } else {
      vrows = this.db.prepare('SELECT * FROM junction_vehicles WHERE junction_id = ? ORDER BY rowid').all(id) as Row[];
    }
    return this.hydrate(r, vrows);
  }

  /** Cheap existence and listing helpers that never hydrate vehicles. */
  hasJunction(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM junctions WHERE id = ?').get(id) !== undefined;
  }
  junctionIds(): string[] {
    return (this.db.prepare('SELECT id FROM junctions ORDER BY rowid').all() as Row[]).map((r) => r.id);
  }

  /** Delete CLEARED vehicle rows last written before `cutoffMs`. Returns the number removed. */
  purgeCleared(junctionId: string, cutoffMs: number): number {
    return this.db.prepare("DELETE FROM junction_vehicles WHERE junction_id = ? AND status = 'CLEARED' AND updated_at < ?").run(junctionId, cutoffMs).changes;
  }

  /** Delete dedupe rows processed before `cutoffMs`. Returns the number removed. */
  pruneEvents(cutoffMs: number): number {
    return this.db.prepare('DELETE FROM processed_events WHERE processed_at < ?').run(cutoffMs).changes;
  }

  /**
   * With `prev` (the state this one was derived from), only vehicle rows whose record object
   * changed are written, so a save costs O(changed) writes. Without it, rows are synced exactly.
   */
  saveJunction(s: JunctionState, prev?: JunctionState): void {
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO junctions (id, name, mode, degraded_reason, controller_status, desired_state, actual_state,
             target_phase, epoch, cmd_seq, pending_json, state_since, green_started_at, red_since_ns, red_since_ew,
             all_red_since, manual_json, updated_at, recovery_cause, actual_since)
           VALUES (@id, @name, @mode, @degraded_reason, @controller_status, @desired_state, @actual_state,
             @target_phase, @epoch, @cmd_seq, @pending_json, @state_since, @green_started_at, @red_since_ns,
             @red_since_ew, @all_red_since, @manual_json, @updated_at, @recovery_cause, @actual_since)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, mode=excluded.mode,
             degraded_reason=excluded.degraded_reason, controller_status=excluded.controller_status,
             desired_state=excluded.desired_state, actual_state=excluded.actual_state,
             target_phase=excluded.target_phase, epoch=excluded.epoch, cmd_seq=excluded.cmd_seq,
             pending_json=excluded.pending_json, state_since=excluded.state_since,
             green_started_at=excluded.green_started_at, red_since_ns=excluded.red_since_ns,
             red_since_ew=excluded.red_since_ew, all_red_since=excluded.all_red_since,
             manual_json=excluded.manual_json, updated_at=excluded.updated_at,
             recovery_cause=excluded.recovery_cause, actual_since=excluded.actual_since`,
        )
        .run({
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
        });

      const del = this.db.prepare('DELETE FROM junction_vehicles WHERE junction_id = ? AND vehicle_id = ?');
      let upserts: string[];
      if (prev) {
        for (const id of Object.keys(prev.vehicles)) if (!Object.hasOwn(s.vehicles, id)) del.run(s.id, id);
        upserts = Object.keys(s.vehicles).filter((id) => !Object.hasOwn(prev.vehicles, id) || prev.vehicles[id] !== s.vehicles[id]);
      } else {
        const existing = this.db.prepare('SELECT vehicle_id FROM junction_vehicles WHERE junction_id = ?').all(s.id) as Row[];
        for (const e of existing) if (!Object.hasOwn(s.vehicles, e.vehicle_id)) del.run(s.id, e.vehicle_id);
        upserts = Object.keys(s.vehicles);
      }
      const up = this.db.prepare(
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
    const r = this.db
      .prepare('INSERT OR IGNORE INTO processed_events (event_id, junction_id, payload_hash, processed_at) VALUES (?, ?, ?, ?)')
      .run(eventId, junctionId, payloadHash, nowMs);
    if (r.changes === 1) return 'NEW';
    const prev = this.db.prepare('SELECT payload_hash FROM processed_events WHERE event_id = ?').get(eventId) as Row;
    return prev.payload_hash === payloadHash ? 'DUPLICATE_SAME' : 'DUPLICATE_DIFFERENT';
  }

  appendAudit(a: AuditInput): number {
    const r = this.db
      .prepare(
        `INSERT INTO audit_logs (junction_id, event_type, direction, mode, desired_state, actual_state, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.junctionId, a.eventType, a.direction, a.mode, a.desiredState, a.actualState, JSON.stringify(a.details), a.createdAt);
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
    const rows = this.db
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
