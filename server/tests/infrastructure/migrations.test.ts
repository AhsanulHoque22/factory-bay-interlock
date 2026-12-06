import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { DatabaseCorruptError, LATEST_VERSION, MIGRATIONS, SchemaTooNewError, migrate, openDb } from '../../src/infrastructure/db';

const fixture = readFileSync(join(__dirname, '../fixtures/schema_v0.sql'), 'utf8');
const tmp = () => join(mkdtempSync(join(tmpdir(), 'bay-mig-')), 'bay.db');

/** A database exactly as the pre-migration-runner server wrote it: today's schema, user_version 0, one junction. */
function makeV0(file: string, opts: { legacyColumns?: boolean } = {}) {
  const raw = new Database(file);
  raw.exec(fixture);
  if (opts.legacyColumns) raw.exec('ALTER TABLE junctions DROP COLUMN recovery_cause; ALTER TABLE junctions DROP COLUMN actual_since;');
  const cols = opts.legacyColumns
    ? '(id,name,mode,controller_status,desired_state,actual_state,epoch,cmd_seq,state_since,red_since_ns,red_since_ew,updated_at)'
    : '(id,name,mode,controller_status,desired_state,actual_state,epoch,cmd_seq,state_since,red_since_ns,red_since_ew,updated_at)';
  raw.exec(`INSERT INTO junctions ${cols} VALUES ('A','Old A','AUTOMATIC','ONLINE','ALL_RED','ALL_RED',3,7,100,100,100,100)`);
  raw.exec(`INSERT INTO audit_logs (junction_id,event_type,direction,mode,desired_state,actual_state,details_json,created_at) VALUES ('A','JUNCTION_CREATED',NULL,'AUTOMATIC','ALL_RED','ALL_RED','{}',100)`);
  expect(raw.pragma('user_version', { simple: true })).toBe(0);
  raw.close();
}

describe('versioned migrations (PRAGMA user_version)', () => {
  it('upgrades a v0 file written by the current schema, keeping every row', () => {
    const file = tmp();
    makeV0(file);
    const db = openDb(file, { guard: false });
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
    expect(db.prepare('SELECT name, epoch, version FROM junctions').get()).toEqual({ name: 'Old A', epoch: 3, version: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get()).toEqual({ n: 1 });
    db.close();
  });

  it('upgrades an older v0 file that still lacks recovery_cause and actual_since', () => {
    const file = tmp();
    makeV0(file, { legacyColumns: true });
    const db = openDb(file, { guard: false });
    const cols = (db.pragma('table_info(junctions)') as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['recovery_cause', 'actual_since', 'version']));
    expect(db.prepare('SELECT id FROM junctions').all()).toEqual([{ id: 'A' }]);
    db.close();
  });

  it('is idempotent: reopening an up-to-date file changes nothing, and migrate() twice is a no-op', () => {
    const file = tmp();
    openDb(file, { guard: false }).close();
    const db = openDb(file, { guard: false });
    expect(migrate(db)).toEqual({ from: LATEST_VERSION, to: LATEST_VERSION });
    db.close();
  });

  it('migrations are ordered, contiguous, start at 1, and each failure rolls back its own step', () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    const db = new Database(':memory:');
    const real = MIGRATIONS[1]!.up;
    MIGRATIONS[1]!.up = () => {
      throw new Error('boom');
    };
    try {
      expect(() => migrate(db)).toThrow('boom');
      // step 1 committed, step 2 rolled back, so the next boot resumes at 2
      expect(db.pragma('user_version', { simple: true })).toBe(1);
    } finally {
      MIGRATIONS[1]!.up = real;
    }
    expect(migrate(db)).toEqual({ from: 1, to: LATEST_VERSION });
  });

  it('refuses a database written by a newer server', () => {
    const file = tmp();
    const raw = new Database(file);
    raw.pragma(`user_version = ${LATEST_VERSION + 5}`);
    raw.close();
    expect(() => openDb(file, { guard: false })).toThrow(SchemaTooNewError);
  });

  it('keeps the audit immutability triggers after migration', () => {
    const file = tmp();
    makeV0(file);
    const db = openDb(file, { guard: false });
    expect(() => db.exec('DELETE FROM audit_logs')).toThrow(/immutable/);
    expect(() => db.exec("UPDATE audit_logs SET event_type='x'")).toThrow(/immutable/);
    db.close();
  });
});

describe('startup integrity check', () => {
  it('a garbage file is a fatal error that names the file', () => {
    const file = tmp();
    writeFileSync(file, Buffer.alloc(8192, 0x41));
    expect(() => openDb(file, { guard: false })).toThrow(DatabaseCorruptError);
    expect(() => openDb(file, { guard: false })).toThrow(file);
  });

  it('a database with a damaged page fails quick_check with the file name', () => {
    const file = tmp();
    const db = openDb(file, { guard: false });
    db.exec('CREATE TABLE filler (x BLOB)');
    const ins = db.prepare('INSERT INTO filler VALUES (?)');
    for (let i = 0; i < 400; i++) ins.run(Buffer.alloc(2000, i));
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    const buf = readFileSync(file);
    for (let p = 6; p < buf.length / 4096 - 1; p++) buf.fill(0xff, p * 4096, p * 4096 + 4096); // wreck interior pages
    writeFileSync(file, buf);
    let err: unknown;
    try {
      openDb(file, { guard: false });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DatabaseCorruptError);
    expect(String((err as Error).message)).toContain(file);
  });
});
