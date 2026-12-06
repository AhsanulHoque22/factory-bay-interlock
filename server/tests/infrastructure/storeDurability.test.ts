import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { WriterLockError, openDb } from '../../src/infrastructure/db';
import { Store, StoreConflictError } from '../../src/infrastructure/store';
import { makeJunction } from '../helpers/junction';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bay-sd-'));
  dirs.push(d);
  return join(d, 'bay.db');
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tick = () => new Promise((r) => setImmediate(r));
const audit = (junctionId: string, i = 0) => ({ junctionId, eventType: `E${i}`, direction: null, mode: 'AUTOMATIC' as const, desiredState: 'ALL_RED' as const, actualState: 'ALL_RED' as const, details: {}, createdAt: i });

describe('group commit', () => {
  it('stages from many callers in one event-loop turn share exactly one COMMIT', async () => {
    const store = new Store(openDb(':memory:'));
    store.saveJunction(makeJunction('A'));
    const before = store.commitStats().commits;
    const durables: Array<Promise<void>> = [];
    for (let i = 0; i < 25; i++) durables.push(store.stage(() => store.appendAudit(audit('A', i))).durable);
    expect(store.queryAudit('A', { limit: 500 }).items.length).toBe(25); // visible on the writer connection
    await Promise.all(durables);
    expect(store.commitStats().commits - before).toBe(1);
    expect(store.commitStats().maxBatch).toBe(25);
  });

  it('after-callbacks run in staging order, after COMMIT, before the durable promise settles', async () => {
    const file = tmp();
    const store = new Store(openDb(file, { guard: false }));
    store.saveJunction(makeJunction('A'));
    const log: string[] = [];
    const seenFromReader: number[] = [];
    const a = store.stage(() => store.appendAudit(audit('A', 1)), () => {
      log.push('after1');
      seenFromReader.push(store.queryAudit('A', {}).items.length); // read connection sees only committed rows
    });
    const b = store.stage(() => store.appendAudit(audit('A', 2)), () => log.push('after2'));
    void a.durable.then(() => log.push('durable1'));
    expect(store.queryAudit('A', {}).items.length).toBe(0); // not committed yet: reader connection is isolated
    await Promise.all([a.durable, b.durable]);
    expect(log).toEqual(['after1', 'after2', 'durable1']);
    expect(seenFromReader).toEqual([2]);
  });

  it('a throwing stage rolls back only its own writes (savepoint) and the batch still commits', async () => {
    const store = new Store(openDb(':memory:'));
    store.saveJunction(makeJunction('A'));
    const ok = store.stage(() => store.appendAudit(audit('A', 1)));
    expect(() => store.stage(() => { store.appendAudit(audit('A', 2)); throw new Error('nope'); })).toThrow('nope');
    const ok2 = store.stage(() => store.appendAudit(audit('A', 3)));
    await Promise.all([ok.durable, ok2.durable]);
    expect(store.queryAudit('A', {}).items.map((r) => r.eventType).sort()).toEqual(['E1', 'E3']);
  });

  it('maxBatch forces a flush so a batch never grows unbounded', async () => {
    const store = new Store(openDb(':memory:'), { maxBatch: 10 });
    store.saveJunction(makeJunction('A'));
    const before = store.commitStats().commits;
    const ds = Array.from({ length: 25 }, (_, i) => store.stage(() => store.appendAudit(audit('A', i))).durable);
    await Promise.all(ds);
    expect(store.commitStats().commits - before).toBe(3);
  });

  it('a failed COMMIT rejects every waiter, rolls the batch back, reports it, and the store keeps working', async () => {
    const db = openDb(':memory:');
    const store = new Store(db);
    store.saveJunction(makeJunction('A'));
    await tick();
    const failed: string[] = [];
    const a = store.stage(() => store.appendAudit(audit('A', 1)), undefined, () => failed.push('a'));
    const b = store.stage(() => store.appendAudit(audit('A', 2)), undefined, () => failed.push('b'));
    const realExec = db.exec.bind(db);
    (db as any).exec = (sql: string) => {
      if (sql === 'COMMIT') throw new Error('disk I/O error');
      return realExec(sql);
    };
    const results = await Promise.allSettled([a.durable, b.durable]);
    (db as any).exec = realExec;
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(failed).toEqual(['a', 'b']);
    expect(store.queryAudit('A', {}).items.length).toBe(0);
    await store.stage(() => store.appendAudit(audit('A', 9))).durable;
    expect(store.queryAudit('A', {}).items.length).toBe(1);
    expect(store.commitStats().failedCommits).toBe(1);
  });

  it('flush() commits synchronously (used by shutdown)', () => {
    const store = new Store(openDb(':memory:'));
    store.saveJunction(makeJunction('A'));
    store.stage(() => store.appendAudit(audit('A', 1)));
    store.flush();
    expect(store.commitStats().pending).toBe(0);
  });
});

describe('optimistic version and single-writer guard', () => {
  it('a second writer that bumped the row makes the next save a StoreConflictError', () => {
    const file = tmp();
    const a = new Store(openDb(file, { guard: false }));
    a.saveJunction(makeJunction('A'));
    a.saveJunction(makeJunction('A', { epoch: 1 }));
    const sneaky = new Database(file);
    sneaky.prepare('UPDATE junctions SET version = version + 1 WHERE id = ?').run('A');
    sneaky.close();
    expect(() => a.saveJunction(makeJunction('A', { epoch: 2 }))).toThrow(StoreConflictError);
    expect(() => a.saveJunction(makeJunction('A', { epoch: 2 }))).toThrow(/another writer/i);
  });

  it('version increments by one per save and reloads from the database', () => {
    const file = tmp();
    const db = openDb(file, { guard: false });
    const s = new Store(db);
    s.saveJunction(makeJunction('A'));
    s.saveJunction(makeJunction('A', { epoch: 1 }));
    expect(db.prepare('SELECT version FROM junctions').get()).toEqual({ version: 2 });
    const s2 = new Store(db);
    s2.saveJunction(makeJunction('A', { epoch: 5 })); // unknown version is read from the row, not assumed
    expect(db.prepare('SELECT version FROM junctions').get()).toEqual({ version: 3 });
  });

  it('refuses to open the same file twice, with a readable message', () => {
    const file = tmp();
    const first = openDb(file);
    let err: unknown;
    try {
      openDb(file);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WriterLockError);
    expect((err as Error).message).toContain(file);
    expect((err as Error).message).toMatch(/another/i);
    first.close();
    openDb(file).close(); // released on close
  });
});

describe('maintenance: checkpoint, backup, archive, retention', () => {
  it('checkpoints and truncates the WAL once it passes the limit', async () => {
    const file = tmp();
    const store = new Store(openDb(file, { guard: false }), { walLimitBytes: 50_000, checkpointEveryCommits: 1 });
    store.saveJunction(makeJunction('A'));
    for (let i = 0; i < 80; i++) await store.stage(() => store.appendAudit({ ...audit('A', i), details: { pad: 'x'.repeat(2000) } })).durable;
    expect(store.commitStats().checkpoints).toBeGreaterThan(0);
    expect(statSync(`${file}-wal`).size).toBeLessThan(200_000);
  });

  it('backup() writes a consistent copy that passes quick_check and holds the rows; restore is a file copy', async () => {
    const file = tmp();
    const dest = tmp();
    const store = new Store(openDb(file, { guard: false }));
    store.saveJunction(makeJunction('A'));
    for (let i = 0; i < 20; i++) await store.stage(() => store.appendAudit(audit('A', i))).durable;
    const res = await store.backup(dest);
    expect(res.integrity).toBe('ok');
    const restored = openDb(dest, { guard: false });
    expect(restored.prepare('SELECT COUNT(*) AS n FROM audit_logs').get()).toEqual({ n: 20 });
    restored.close();
  });

  it('retention is config-driven: tombstones and processed_events use the passed windows', () => {
    const store = new Store(openDb(':memory:'));
    store.saveJunction(makeJunction('A', { vehicles: { v1: { vehicleId: 'v1', direction: 'NORTH', vehicleType: 'TRUCK', status: 'CLEARED', lastSeq: 2, arrivedAt: 1 } } as any, updatedAt: 100 }));
    store.recordEvent('e1', 'A', 'h', 100);
    expect(store.purgeCleared('A', 99)).toBe(0);
    expect(store.purgeCleared('A', 101)).toBe(1);
    expect(store.pruneEvents(99)).toBe(0);
    expect(store.pruneEvents(101)).toBe(1);
  });

  it('auditStats reports rows, bytes and raises the alarm flag past the configured row limit', () => {
    const store = new Store(openDb(':memory:'), { auditAlarmRows: 3 });
    store.saveJunction(makeJunction('A'));
    for (let i = 0; i < 3; i++) store.appendAudit(audit('A', i));
    expect(store.auditStats()).toMatchObject({ rows: 3, alarm: false });
    store.appendAudit(audit('A', 9));
    expect(store.auditStats()).toMatchObject({ rows: 4, alarm: true });
    expect(store.auditStats().dbBytes).toBeGreaterThan(0);
  });

  it('exportAudit() writes NDJSON up to an id without touching the immutable table', () => {
    const file = tmp();
    const out = tmp() + '.ndjson';
    const store = new Store(openDb(file, { guard: false }));
    store.saveJunction(makeJunction('A'));
    for (let i = 0; i < 5; i++) store.appendAudit(audit('A', i));
    const r = store.exportAudit(out, { upToId: 3 });
    expect(r.rows).toBe(3);
    const lines = readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id)).toEqual([1, 2, 3]);
    expect(store.auditStats().rows).toBe(5);
  });

  it('DURABILITY maps to the synchronous pragma (2 = FULL, 1 = NORMAL)', () => {
    const f = openDb(tmp(), { guard: false, durability: 'full' });
    const n = openDb(tmp(), { guard: false, durability: 'normal' });
    expect(f.pragma('synchronous', { simple: true })).toBe(2);
    expect(n.pragma('synchronous', { simple: true })).toBe(1);
    expect(existsSync(f.name)).toBe(true);
  });
});
