// An in-memory stand-in for the SQLite Store, with the same methods the Coordinator calls.
// Data lives only in this browser tab (reload resets it). The domain engine and Coordinator are the real server code.
import { copyVehicles, newVehicleMap, type JunctionState } from '../../../server/src/domain/types';
import type { AuditInput, AuditQuery, AuditRow, RecordEventResult } from '../../../server/src/infrastructure/store';

const cloneState = (s: JunctionState): JunctionState => ({
  ...s, vehicles: copyVehicles(s.vehicles), redSince: { ...s.redSince }, pending: s.pending ? { ...s.pending } : null, manual: s.manual ? { ...s.manual } : null,
});

export class MemoryStore {
  isFenced = false;
  private junctions = new Map<string, JunctionState>();
  private events = new Map<string, { junctionId: string; hash: string; at: number }>();
  private audit: AuditRow[] = [];
  private nextAudit = 1;
  private batch: { afters: Array<() => void>; resolve: () => void; promise: Promise<void> } | null = null;

  stage<T>(fn: () => T, after?: () => void, _onFail?: (e: unknown) => void): { value: T; durable: Promise<void> } {
    if (!this.batch) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      this.batch = { afters: [], resolve, promise };
      setTimeout(() => this.flush(), 0);
    }
    const b = this.batch;
    // A throwing write must leave nothing behind (the engine relies on this for rejected telemetry).
    const snap = { j: new Map([...this.junctions].map(([k, v]) => [k, cloneState(v)])), e: new Map(this.events), a: this.audit.length, n: this.nextAudit };
    let value: T;
    try { value = fn(); } catch (e) { this.junctions = snap.j; this.events = snap.e; this.audit.length = snap.a; this.nextAudit = snap.n; throw e; }
    if (after) b.afters.push(after);
    return { value, durable: b.promise };
  }
  flush(): void {
    const b = this.batch;
    if (!b) return;
    this.batch = null;
    for (const a of b.afters) { try { a(); } catch (e) { queueMicrotask(() => { throw e; }); } }
    b.resolve();
  }
  commitStats() { return { commits: 0, batchedRuns: 0, maxBatch: 0, avgBatch: 0, lastCommitMs: 0, avgCommitMs: 0, failedCommits: 0 }; }
  closeReaders(): void {}
  auditStats() { return { rows: this.audit.length, dbBytes: 0, alarm: false, alarmRows: 0 }; }
  listJunctions(): JunctionState[] { return [...this.junctions.values()].map(cloneState); }
  loadJunction(id: string, opts: { activeOnly?: boolean; vehicleId?: string } = {}): JunctionState | null {
    const s = this.junctions.get(id);
    if (!s) return null;
    const c = cloneState(s);
    if (opts.activeOnly) {
      const keep = newVehicleMap();
      for (const [k, v] of Object.entries(c.vehicles)) if (v.status === 'ACTIVE' || k === opts.vehicleId) keep[k] = v;
      c.vehicles = keep;
    } else if (opts.vehicleId) {
      // full load requested for one id: nothing to filter
    }
    return c;
  }
  hasJunction(id: string): boolean { return this.junctions.has(id); }
  loadVehicle(junctionId: string, vehicleId: string) { const v = this.junctions.get(junctionId)?.vehicles[vehicleId]; return v ? { ...v } : null; }
  deleteJunction(id: string): void {
    this.junctions.delete(id);
    for (const [k, v] of this.events) if (v.junctionId === id) this.events.delete(k);
  }
  junctionIds(): string[] { return [...this.junctions.keys()]; }
  purgeCleared(junctionId: string, cutoffMs: number): number {
    const s = this.junctions.get(junctionId); if (!s) return 0;
    let n = 0; for (const [k, v] of Object.entries(s.vehicles)) if (v.status === 'CLEARED' && s.updatedAt < cutoffMs) { delete s.vehicles[k]; n++; }
    return n;
  }
  pruneEvents(cutoffMs: number): number { let n = 0; for (const [k, v] of this.events) if (v.at < cutoffMs) { this.events.delete(k); n++; } return n; }
  saveJunction(s: JunctionState, _prev?: JunctionState): void { this.junctions.set(s.id, cloneState(s)); }
  recordEvent(eventId: string, junctionId: string, hash: string, nowMs: number): RecordEventResult {
    const was = this.events.get(eventId);
    if (!was) { this.events.set(eventId, { junctionId, hash, at: nowMs }); return 'NEW'; }
    return was.hash === hash ? 'DUPLICATE_SAME' : 'DUPLICATE_DIFFERENT';
  }
  appendAudit(a: AuditInput): number {
    const id = this.nextAudit++;
    this.audit.push({ ...a, id, details: { ...a.details } });
    return id;
  }
  queryAudit(junctionId: string, q: AuditQuery): { items: AuditRow[]; nextBeforeId: number | null } {
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 100) || 100, 1), 500);
    const rows = this.audit.filter((r) => r.junctionId === junctionId && (q.eventType === undefined || r.eventType === q.eventType)
      && (q.direction === undefined || r.direction === q.direction) && (q.mode === undefined || r.mode === q.mode)
      && (q.beforeId === undefined || r.id < q.beforeId)).reverse();
    const items = rows.slice(0, limit);
    return { items, nextBeforeId: rows.length > limit ? items[items.length - 1]!.id : null };
  }
}
