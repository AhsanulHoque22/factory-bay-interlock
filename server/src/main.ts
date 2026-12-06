import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildApp } from './app';
import { ConfigError, loadConfig } from './config';
import { SystemClock } from './infrastructure/clock';
import { openDb } from './infrastructure/db';

let config;
try {
  config = loadConfig();
} catch (e) {
  // Fail fast and loud. Messages never contain secret values.
  console.error(e instanceof ConfigError ? `FATAL: ${e.message}` : `FATAL: ${String(e)}`);
  process.exit(1);
}

mkdirSync(dirname(config.dbPath), { recursive: true });
const built = await buildApp({ clock: SystemClock, db: openDb(config.dbPath), logger: true, config });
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
