import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Forward-only, versioned schema. `PRAGMA user_version` is the applied version. Each step runs in its own
 * transaction together with the version bump, so a crash mid-upgrade leaves the previous version intact and the
 * next boot resumes. NEVER edit a shipped step: append a new one. Steps must be idempotent on a file that
 * already has their effect (a v0 file written before this runner existed may already contain any prefix of them).
 */
const BASELINE = `
CREATE TABLE IF NOT EXISTS junctions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  degraded_reason TEXT,
  controller_status TEXT NOT NULL,
  desired_state TEXT NOT NULL,
  actual_state TEXT NOT NULL,
  target_phase TEXT,
  epoch INTEGER NOT NULL,
  cmd_seq INTEGER NOT NULL,
  pending_json TEXT,
  state_since INTEGER NOT NULL,
  green_started_at INTEGER,
  red_since_ns INTEGER NOT NULL,
  red_since_ew INTEGER NOT NULL,
  all_red_since INTEGER,
  manual_json TEXT,
  updated_at INTEGER NOT NULL,
  recovery_cause TEXT,
  actual_since INTEGER
);
CREATE TABLE IF NOT EXISTS junction_vehicles (
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id TEXT NOT NULL,
  direction TEXT,
  vehicle_type TEXT NOT NULL,
  status TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  arrived_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (junction_id, vehicle_id)
);
CREATE INDEX IF NOT EXISTS idx_vehicles_status_updated ON junction_vehicles (junction_id, status, updated_at);
CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_processed_at ON processed_events (processed_at);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  direction TEXT,
  mode TEXT NOT NULL,
  desired_state TEXT NOT NULL,
  actual_state TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_query ON audit_logs (junction_id, event_type, direction, mode, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_junction_id ON audit_logs (junction_id, id DESC);
CREATE TRIGGER IF NOT EXISTS audit_logs_no_update BEFORE UPDATE ON audit_logs
BEGIN SELECT RAISE(ABORT, 'audit_logs is immutable: UPDATE not allowed'); END;
CREATE TRIGGER IF NOT EXISTS audit_logs_no_delete BEFORE DELETE ON audit_logs
BEGIN SELECT RAISE(ABORT, 'audit_logs is immutable: DELETE not allowed'); END;
`;

const hasColumn = (db: Database.Database, table: string, col: string) =>
  (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some((c) => c.name === col);
const addColumn = (db: Database.Database, table: string, col: string, ddl: string) => {
  if (!hasColumn(db, table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
};

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'baseline schema (+ recovery_cause, actual_since for files created before they existed)',
    up: (db) => {
      db.exec(BASELINE);
      addColumn(db, 'junctions', 'recovery_cause', 'TEXT');
      addColumn(db, 'junctions', 'actual_since', 'INTEGER');
    },
  },
  {
    version: 2,
    name: 'junctions.version: optimistic concurrency token (detects a second writer)',
    up: (db) => addColumn(db, 'junctions', 'version', 'INTEGER NOT NULL DEFAULT 1'),
  },
];
export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export class SchemaTooNewError extends Error {
  readonly code = 'DB_SCHEMA_TOO_NEW';
}
export class DatabaseCorruptError extends Error {
  readonly code = 'DB_CORRUPT';
}
export class WriterLockError extends Error {
  readonly code = 'DB_LOCKED';
}

export function migrate(db: Database.Database): { from: number; to: number } {
  const from = db.pragma('user_version', { simple: true }) as number;
  if (from > LATEST_VERSION) {
    throw new SchemaTooNewError(`Database schema version ${from} is newer than this server supports (${LATEST_VERSION}). Upgrade the server; do not downgrade the data.`);
  }
  for (const m of MIGRATIONS) {
    if (m.version <= from) continue;
    db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    }).immediate();
  }
  return { from, to: LATEST_VERSION };
}

export type Durability = 'full' | 'normal';

export interface OpenDbOptions {
  /** `full`: fsync every commit (zero loss). `normal`: WAL syncs at checkpoints (may lose the last few ms). Default: env DURABILITY, else `full`. */
  durability?: Durability;
  /** Refuse to open a file another process has open (default true; env SINGLE_WRITER_GUARD=off disables). */
  guard?: boolean;
  /** PRAGMA quick_check at startup (default true). */
  integrityCheck?: boolean;
}

export function durabilityFromEnv(env: NodeJS.ProcessEnv = process.env): Durability {
  const v = (env.DURABILITY ?? 'full').toLowerCase();
  if (v !== 'full' && v !== 'normal') throw new Error(`DURABILITY must be "full" or "normal", got "${env.DURABILITY}"`);
  return v;
}

/**
 * Exclusive OS-level lock held for the life of the process through a sidecar SQLite file in
 * `locking_mode=EXCLUSIVE`. The kernel drops it on any death (including kill -9), so there is never a stale lock to clean.
 */
function acquireWriterLock(path: string): Database.Database {
  const lockPath = `${path}.lock`;
  const lk = new Database(lockPath, { timeout: 0 });
  try {
    lk.pragma('locking_mode = EXCLUSIVE');
    lk.exec('CREATE TABLE IF NOT EXISTS writer (pid INTEGER)');
    lk.exec('BEGIN EXCLUSIVE; DELETE FROM writer; COMMIT');
    lk.prepare('INSERT INTO writer (pid) VALUES (?)').run(process.pid);
  } catch (e) {
    try { lk.close(); } catch { /* ignore */ }
    const code = (e as { code?: string }).code ?? '';
    if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) {
      throw new WriterLockError(
        `Another process already has ${path} open for writing (lock ${lockPath} is held). Only one server may use a database file: stop the other instance, or point DB_PATH somewhere else.`,
      );
    }
    throw e;
  }
  return lk;
}

const CORRUPT_CODES = new Set(['SQLITE_NOTADB', 'SQLITE_CORRUPT', 'SQLITE_CORRUPT_VTAB', 'SQLITE_CORRUPT_INDEX', 'SQLITE_CORRUPT_SEQUENCE']);
const corrupt = (path: string, detail: string) =>
  new DatabaseCorruptError(`Database file ${path} failed its integrity check (${detail}). Do not start on it: restore the latest backup (docs/OPERATIONS.md, "Backup and restore") or move the file aside to start empty.`);

export function openDb(path: string, opts: OpenDbOptions = {}): Database.Database {
  const memory = path === ':memory:';
  if (!memory) mkdirSync(dirname(path), { recursive: true });
  const guard = !memory && (opts.guard ?? process.env.SINGLE_WRITER_GUARD !== 'off');
  const lock = guard ? acquireWriterLock(path) : null;
  let db: Database.Database | undefined;
  try {
    db = new Database(path);
    try {
      db.pragma('journal_mode = WAL');
      if (!memory && (opts.integrityCheck ?? true)) {
        const res = db.pragma('quick_check') as Array<{ quick_check: string }>;
        if (res.length !== 1 || res[0]!.quick_check !== 'ok') throw corrupt(path, res.slice(0, 3).map((r) => r.quick_check).join('; '));
      }
    } catch (e) {
      if (e instanceof DatabaseCorruptError) throw e;
      if (CORRUPT_CODES.has((e as { code?: string }).code ?? '')) throw corrupt(path, (e as Error).message);
      throw e;
    }
    db.pragma(`synchronous = ${(opts.durability ?? durabilityFromEnv()) === 'normal' ? 'NORMAL' : 'FULL'}`);
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    migrate(db);
  } catch (e) {
    try { db?.close(); } catch { /* ignore */ }
    try { lock?.close(); } catch { /* ignore */ }
    throw e;
  }
  if (lock) {
    const close = db.close.bind(db);
    db.close = () => {
      try {
        return close();
      } finally {
        lock.close();
      }
    };
  }
  return db;
}
