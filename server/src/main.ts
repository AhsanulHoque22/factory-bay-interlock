import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildApp } from './app';
import { ConfigError, loadConfig } from './config';
import { SystemClock } from './infrastructure/clock';
import { DatabaseCorruptError, WriterLockError, openDb } from './infrastructure/db';

let config;
try {
  config = loadConfig();
} catch (e) {
  // Fail fast and loud. Messages never contain secret values.
  console.error(e instanceof ConfigError ? `FATAL: ${e.message}` : `FATAL: ${String(e)}`);
  process.exit(1);
}

mkdirSync(dirname(config.dbPath), { recursive: true });
let db;
try {
  db = openDb(config.dbPath);
} catch (e) {
  // Operator-facing startup failures: a readable message, no stack trace.
  if (e instanceof WriterLockError || e instanceof DatabaseCorruptError) {
    console.error(`FATAL: ${e.message}`);
    process.exit(1);
  }
  throw e;
}
const built = await buildApp({
  clock: SystemClock, db, logger: true, config,
  // A fenced store (second writer detected) must not keep serving: exit so the supervisor restarts or alerts.
  onFatal: (err) => { console.error(`FATAL: ${err.message}`); process.exit(1); },
});
const { app } = built;

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal, drainMs: config.shutdownDrainMs }, 'shutting down');
  built.beginShutdown(); // /api/ready -> 503 while we keep serving, so a load balancer stops routing here
  // Hard bound: if in-flight requests do not finish in time, exit non-zero rather than hang.
  setTimeout(() => { app.log.error('shutdown timed out, forcing exit'); process.exit(1); }, config.shutdownDrainMs + config.shutdownTimeoutMs).unref();
  setTimeout(() => {
    // close(): stop accepting, wait for in-flight requests, then onClose stops timers and closes the DB.
    app.close().then(() => process.exit(0), (e) => { app.log.error({ err: e }, 'close failed'); process.exit(1); });
  }, config.shutdownDrainMs);
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

await app.listen({ port: config.port, host: config.host });
