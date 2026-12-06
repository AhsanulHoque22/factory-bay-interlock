import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { AppError, Coordinator, type MaintenanceConfig } from './application/coordinator';
import type { Clock } from './infrastructure/clock';
import { SimulatedController } from './infrastructure/controller';
import { Store } from './infrastructure/store';
import { registerRoutes } from './transport/routes';

export interface AppDeps {
  clock: Clock;
  db: Database.Database;
  logger?: boolean;
  maintenance?: Partial<MaintenanceConfig>;
  yieldInLock?: (junctionId: string) => Promise<void>;
}
export interface BuiltApp {
  app: FastifyInstance;
  coordinator: Coordinator;
  store: Store;
  controller: SimulatedController;
}

const errBody = (code: string, message: string) => ({ error: { code, message } });

/** Wires store, controller, coordinator and routes, then boots every persisted junction. */
export async function buildApp(deps: AppDeps): Promise<BuiltApp> {
  const app = Fastify({ logger: deps.logger ?? false });
  const store = new Store(deps.db);
  // Late-bound: the controller replies through the coordinator, which needs the controller to send.
  const controller = new SimulatedController({
    clock: deps.clock,
    onReply: (id, reply) => void coordinator.handleReply(id, reply).catch((e) => app.log.error({ err: e }, 'controller reply failed')),
  });
  const coordinator: Coordinator = new Coordinator({
    store, clock: deps.clock, controller,
    ...(deps.maintenance ? { maintenance: deps.maintenance } : {}),
    ...(deps.yieldInLock ? { yieldInLock: deps.yieldInLock } : {}),
    onError: (msg, err) => app.log.error({ err }, msg),
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send(errBody(err.code, err.message));
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send(errBody('INVALID_PAYLOAD', err.message));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(errBody('INTERNAL_ERROR', 'Internal server error'));
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send(errBody('NOT_FOUND', `${req.method} ${req.url} not found`)));

  registerRoutes(app, { coordinator, store, controller });
  app.addHook('onClose', async () => {
    coordinator.shutdown();
    if (deps.db.open) deps.db.close();
  });

  await coordinator.boot();
  return { app, coordinator, store, controller };
}
