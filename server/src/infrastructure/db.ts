import Database from 'better-sqlite3';

const SCHEMA = `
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

export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // Safe migration for DB files created before these columns existed.
  const cols = new Set((db.pragma('table_info(junctions)') as Array<{ name: string }>).map((c) => c.name));
  if (!cols.has('recovery_cause')) db.exec('ALTER TABLE junctions ADD COLUMN recovery_cause TEXT');
  if (!cols.has('actual_since')) db.exec('ALTER TABLE junctions ADD COLUMN actual_since INTEGER');
  return db;
}
