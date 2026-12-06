import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../../src/infrastructure/db';
import { Store, hashPayload } from '../../src/infrastructure/store';
import { makeJunction } from '../helpers/junction';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const mem = () => new Store(openDb(':memory:'));
const audit = (junctionId: string, over: Record<string, unknown> = {}) => ({
  junctionId,
  eventType: 'X',
  direction: null,
  mode: 'AUTOMATIC' as const,
  desiredState: 'ALL_RED' as const,
  actualState: 'ALL_RED' as const,
  details: { a: 1 },
  createdAt: 1,
  ...over,
});

describe('Store persistence', () => {
  it('round-trips a full JunctionState across close and reopen of a file db', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bay-'));
    dirs.push(dir);
    const path = join(dir, 'x.db');
    const full = makeJunction('A', {
      mode: 'MANUAL',
      degradedReason: 'NACK',
      controllerStatus: 'DEGRADED',
      desired: 'NS_YELLOW',
      actual: 'NS_GREEN',
      targetPhase: 'EW',
      epoch: 7,
      cmdSeq: 9,
      pending: { commandId: 'A-9-1', state: 'NS_YELLOW', sentAt: 1234, purpose: 'TRANSITION' },
      stateSince: 2000,
      greenStartedAt: 1500,
      redSince: { NS: 1111, EW: 2222 },
      allRedSince: null,
      manual: { phase: 'NS', operatorId: 'op1', expiresAt: 99999 },
      recoveryCause: 'OPERATOR',
      actualSince: 1650,
      updatedAt: 3000,
      vehicles: {
        v1: { vehicleId: 'v1', direction: 'EAST', vehicleType: 'TRUCK', status: 'ACTIVE', lastSeq: 3, arrivedAt: 1700 },
        v2: { vehicleId: 'v2', direction: null, vehicleType: 'FORKLIFT', status: 'CLEARED', lastSeq: 1, arrivedAt: 1800 },
        v3: { vehicleId: 'v3', direction: 'NORTH', vehicleType: 'EMERGENCY', status: 'CLEARED', lastSeq: 4, arrivedAt: 1900 },
      },
    });
    const db1 = openDb(path);
    const s1 = new Store(db1);
    s1.saveJunction(full);
    s1.saveJunction(makeJunction('B'));
    db1.close();

    const db2 = openDb(path);
    const s2 = new Store(db2);
    expect(s2.loadJunction('A')).toEqual(full);
    expect(s2.loadJunction('nope')).toBeNull();
    expect(s2.listJunctions().map((j) => j.id)).toEqual(['A', 'B']);
    db2.close();
  });

  it('saveJunction syncs vehicles exactly (removed vehicles disappear)', () => {
    const s = mem();
    const v = (id: string) => ({ vehicleId: id, direction: 'EAST' as const, vehicleType: 'TRUCK' as const, status: 'ACTIVE' as const, lastSeq: 1, arrivedAt: 1 });
    s.saveJunction(makeJunction('A', { vehicles: { a: v('a'), b: v('b') } }));
    s.saveJunction(makeJunction('A', { vehicles: { b: { ...v('b'), lastSeq: 2 } } }));
    expect(Object.keys(s.loadJunction('A')!.vehicles)).toEqual(['b']);
    expect(s.loadJunction('A')!.vehicles.b!.lastSeq).toBe(2);
  });
});

describe('db migration', () => {
  it('adds recovery_cause and actual_since to a pre-existing junctions table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bay-'));
    dirs.push(dir);
    const path = join(dir, 'old.db');
    const raw = new Database(path);
    raw.exec(`CREATE TABLE junctions (id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, degraded_reason TEXT,
      controller_status TEXT NOT NULL, desired_state TEXT NOT NULL, actual_state TEXT NOT NULL, target_phase TEXT,
      epoch INTEGER NOT NULL, cmd_seq INTEGER NOT NULL, pending_json TEXT, state_since INTEGER NOT NULL,
      green_started_at INTEGER, red_since_ns INTEGER NOT NULL, red_since_ew INTEGER NOT NULL, all_red_since INTEGER,
      manual_json TEXT, updated_at INTEGER NOT NULL);
      INSERT INTO junctions VALUES ('A','A','AUTOMATIC',NULL,'ONLINE','ALL_RED','ALL_RED',NULL,0,0,NULL,1,NULL,1,1,1,NULL,1);`);
    raw.close();
    const db = openDb(path);
    const cols = (db.prepare('PRAGMA table_info(junctions)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['recovery_cause', 'actual_since']));
    const s = new Store(db).loadJunction('A')!;
    expect(s.recoveryCause ?? null).toBeNull();
    expect(s.actualSince).toBeUndefined();
    db.close();
  });
});

describe('Store incremental persistence', () => {
  const v = (id: string, over = {}) => ({ vehicleId: id, direction: 'EAST' as const, vehicleType: 'TRUCK' as const, status: 'ACTIVE' as const, lastSeq: 1, arrivedAt: 1, ...over });

  it('with the previous state, writes only vehicle rows whose record changed', () => {
    const db = openDb(':memory:');
    const s = new Store(db);
    const prev = makeJunction('A', { updatedAt: 100, vehicles: { a: v('a'), b: v('b') } });
    s.saveJunction(prev);
    const next = makeJunction('A', { updatedAt: 200, vehicles: Object.assign(Object.create(null), prev.vehicles, { b: v('b', { lastSeq: 2 }), c: v('c') }) });
    s.saveJunction(next, prev);
    const rows = db.prepare('SELECT vehicle_id, updated_at, last_seq FROM junction_vehicles ORDER BY vehicle_id').all();
    expect(rows).toEqual([
      { vehicle_id: 'a', updated_at: 100, last_seq: 1 },
      { vehicle_id: 'b', updated_at: 200, last_seq: 2 },
      { vehicle_id: 'c', updated_at: 200, last_seq: 1 },
    ]);
    const gone = makeJunction('A', { updatedAt: 300, vehicles: Object.assign(Object.create(null), { a: next.vehicles.a }) });
    s.saveJunction(gone, next);
    expect(Object.keys(s.loadJunction('A')!.vehicles)).toEqual(['a']);
  });

  it('listJunctions hydrates every junction with one vehicle query', () => {
    const db = openDb(':memory:');
    const s = new Store(db);
    for (const id of ['A', 'B', 'C']) s.saveJunction(makeJunction(id, { vehicles: { [id]: v(id) } }));
    let vehicleQueries = 0;
    const orig = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      if (/FROM junction_vehicles/i.test(sql)) vehicleQueries++;
      return orig(sql);
    };
    const all = s.listJunctions();
    expect(vehicleQueries).toBe(1);
    expect(all.map((j) => Object.keys(j.vehicles))).toEqual([['A'], ['B'], ['C']]);
  });

  it('purgeCleared deletes only old CLEARED rows; pruneEvents deletes old event ids', () => {
    const db = openDb(':memory:');
    const s = new Store(db);
    s.saveJunction(makeJunction('A', { updatedAt: 100, vehicles: { old: v('old', { status: 'CLEARED' }), act: v('act') } }));
    s.saveJunction(makeJunction('A', { updatedAt: 900, vehicles: { old: v('old', { status: 'CLEARED' }), act: v('act'), fresh: v('fresh', { status: 'CLEARED' }) } }), makeJunction('A', { vehicles: { old: v('old', { status: 'CLEARED' }), act: v('act') } }));
    expect(s.purgeCleared('A', 500)).toBe(0); // 'old' was rewritten at 900 (different object), so it is not older than 500
    expect(s.purgeCleared('A', 1000)).toBe(2);
    expect(Object.keys(s.loadJunction('A')!.vehicles)).toEqual(['act']);
    s.recordEvent('e-old', 'A', 'h', 10);
    s.recordEvent('e-new', 'A', 'h', 900);
    expect(s.pruneEvents(500)).toBe(1);
    expect(s.recordEvent('e-old', 'A', 'h', 1000)).toBe('NEW');
    expect(s.recordEvent('e-new', 'A', 'h', 1000)).toBe('DUPLICATE_SAME');
  });
});

describe('Store transactions', () => {
  it('rollback leaves no junction, vehicle, event or audit rows', () => {
    const db = openDb(':memory:');
    const s = new Store(db);
    expect(() =>
      s.transaction(() => {
        s.saveJunction(
          makeJunction('A', {
            vehicles: { v: { vehicleId: 'v', direction: 'EAST', vehicleType: 'TRUCK', status: 'ACTIVE', lastSeq: 1, arrivedAt: 1 } },
          }),
        );
        s.recordEvent('e1', 'A', 'h', 1);
        s.appendAudit(audit('A'));
        throw new Error('fail');
      }),
    ).toThrow('fail');
    for (const t of ['junctions', 'junction_vehicles', 'processed_events', 'audit_logs']) {
      expect((db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c).toBe(0);
    }
  });

  it('nested transactions are safe and return values', () => {
    const s = mem();
    const r = s.transaction(() => {
      s.saveJunction(makeJunction('A'));
      return s.transaction(() => s.appendAudit(audit('A')));
    });
    expect(r).toBe(1);
    expect(s.loadJunction('A')).not.toBeNull();
  });

  it('inner failure caught outside nested call still rolls back only that nested part or all, never corrupts', () => {
    const s = mem();
    s.transaction(() => {
      s.saveJunction(makeJunction('A'));
      try {
        s.transaction(() => {
          s.saveJunction(makeJunction('B'));
          throw new Error('inner');
        });
      } catch {
        /* swallowed */
      }
    });
    expect(s.loadJunction('A')).not.toBeNull();
    expect(s.loadJunction('B')).toBeNull();
  });
});

describe('audit immutability', () => {
  it('UPDATE and DELETE abort', () => {
    const db = openDb(':memory:');
    const s = new Store(db);
    s.appendAudit(audit('A'));
    expect(() => db.prepare('UPDATE audit_logs SET event_type = ?').run('Y')).toThrow(/immutable/i);
    expect(() => db.prepare('DELETE FROM audit_logs').run()).toThrow(/immutable/i);
  });
});

describe('recordEvent', () => {
  it('NEW, DUPLICATE_SAME, DUPLICATE_DIFFERENT', () => {
    const s = mem();
    expect(s.recordEvent('e1', 'A', 'h1', 1)).toBe('NEW');
    expect(s.recordEvent('e1', 'A', 'h1', 2)).toBe('DUPLICATE_SAME');
    expect(s.recordEvent('e1', 'A', 'h2', 3)).toBe('DUPLICATE_DIFFERENT');
  });

  it('hashPayload ignores timestamp and key order', () => {
    const a = hashPayload({ event_id: 'e', n: 1, timestamp: 'x', nested: { b: 1, a: 2 } });
    const b = hashPayload({ nested: { a: 2, b: 1 }, n: 1, event_id: 'e', timestamp: 999 });
    const c = hashPayload({ event_id: 'e', n: 2, timestamp: 'x', nested: { b: 1, a: 2 } });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('timestamp difference is still DUPLICATE_SAME', () => {
    const s = mem();
    const h1 = hashPayload({ event_id: 'e', vehicle_id: 'v', timestamp: '2026-01-01T00:00:00Z' });
    const h2 = hashPayload({ event_id: 'e', vehicle_id: 'v', timestamp: '2026-01-01T00:00:09Z' });
    s.recordEvent('e', 'A', h1, 1);
    expect(s.recordEvent('e', 'A', h2, 2)).toBe('DUPLICATE_SAME');
  });
});

describe('queryAudit', () => {
  it('filters, orders newest first, paginates, clamps limit', () => {
    const s = mem();
    for (let i = 0; i < 10; i++) {
      s.appendAudit(
        audit('A', {
          eventType: i % 2 ? 'ODD' : 'EVEN',
          direction: i < 5 ? 'NORTH' : 'EAST',
          mode: i < 8 ? 'AUTOMATIC' : 'EMERGENCY',
          createdAt: i,
          details: { i },
        }),
      );
    }
    s.appendAudit(audit('B'));

    const all = s.queryAudit('A', {});
    expect(all.items).toHaveLength(10);
    expect(all.items[0]!.details).toEqual({ i: 9 });
    expect(all.nextBeforeId).toBeNull();

    expect(s.queryAudit('A', { eventType: 'ODD' }).items).toHaveLength(5);
    expect(s.queryAudit('A', { direction: 'EAST' }).items).toHaveLength(5);
    expect(s.queryAudit('A', { mode: 'EMERGENCY' }).items).toHaveLength(2);
    expect(s.queryAudit('A', { eventType: 'ODD', direction: 'EAST' }).items.map((x) => x.details)).toEqual([{ i: 9 }, { i: 7 }, { i: 5 }]);

    const p1 = s.queryAudit('A', { limit: 4 });
    expect(p1.items.map((x) => x.id)).toEqual([10, 9, 8, 7]);
    expect(p1.nextBeforeId).toBe(7);
    const p2 = s.queryAudit('A', { limit: 4, beforeId: p1.nextBeforeId! });
    expect(p2.items.map((x) => x.id)).toEqual([6, 5, 4, 3]);
    const p3 = s.queryAudit('A', { limit: 4, beforeId: p2.nextBeforeId! });
    expect(p3.items.map((x) => x.id)).toEqual([2, 1]);
    expect(p3.nextBeforeId).toBeNull();

    expect(s.queryAudit('A', { limit: 100000 }).items).toHaveLength(10);
  });

  it('item shape carries camelCase fields', () => {
    const s = mem();
    s.appendAudit(audit('A', { eventType: 'T', direction: 'WEST', details: { k: 'v' }, createdAt: 77 }));
    expect(s.queryAudit("A", {}).items[0]!).toEqual({
      id: 1,
      junctionId: 'A',
      eventType: 'T',
      direction: 'WEST',
      mode: 'AUTOMATIC',
      desiredState: 'ALL_RED',
      actualState: 'ALL_RED',
      details: { k: 'v' },
      createdAt: 77,
    });
  });
});

describe('openDb', () => {
  it('sets pragmas', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bay-'));
    dirs.push(dir);
    const db: Database.Database = openDb(join(dir, 'p.db'));
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('synchronous', { simple: true })).toBe(2);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    db.close();
  });
});
