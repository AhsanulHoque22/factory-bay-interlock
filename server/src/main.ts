import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildApp } from './app';
import { SystemClock } from './infrastructure/clock';
import { openDb } from './infrastructure/db';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';
const DB_PATH = process.env.DB_PATH ?? './data/bay.db';

mkdirSync(dirname(DB_PATH), { recursive: true });
const { app } = await buildApp({ clock: SystemClock, db: openDb(DB_PATH), logger: true });

const stop = (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  app.close().then(() => process.exit(0), () => process.exit(1));
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

await app.listen({ port: PORT, host: HOST });
