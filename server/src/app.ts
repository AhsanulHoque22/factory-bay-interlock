import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { AppError, Coordinator, type MaintenanceConfig } from './application/coordinator';
import { resolveConfig, type AppConfig } from './config';
import type { Clock } from './infrastructure/clock';
import { SimulatedController } from './infrastructure/controller';
import { Store } from './infrastructure/store';
import { Metrics, type StatsProvider } from './observability/metrics';
import { authHook } from './transport/auth';
import { registerRoutes } from './transport/routes';

export interface AppDeps {
  clock: Clock;
  db: Database.Database;
  /** true: JSON logs to stdout at config.logLevel. Ignored when logStream is given. */
  logger?: boolean;
  /** Capture sink for structured logs (tests). Implies logging on. */
  logStream?: { write(msg: string): void };
  config?: Partial<AppConfig>;
  /**
   * Domain counters for /api/metrics. If omitted, the coordinator's own `stats()` is used
   * (see observability/metrics.ts for the accepted shape).
   */
  stats?: StatsProvider;
  /** Called when the store is fenced (writer conflict): the process must stop. main.ts exits 1. */
  onFatal?: (err: Error) => void;
  maintenance?: Partial<MaintenanceConfig>;
  yieldInLock?: (junctionId: string) => Promise<void>;
}
export interface BuiltApp {
  app: FastifyInstance;
  coordinator: Coordinator;
  store: Store;
  controller: SimulatedController;
  /** Flips /api/ready to 503 and asks keep-alive clients to reconnect. Call before app.close(). */
  beginShutdown(): void;
  config: AppConfig;
}

const errBody = (code: string, message: string) => ({ error: { code, message } });
const SLOW_MS = 200;
const REQ_ID = /^[A-Za-z0-9._-]{1,64}$/;
const isQueueFull = (e: unknown) => !!e && typeof e === 'object' && ((e as any).name === 'QueueFullError' || (e as any).code === 'QUEUE_FULL');

/** Wires store, controller, coordinator and routes, then boots every persisted junction. */
export async function buildApp(deps: AppDeps): Promise<BuiltApp> {
  const cfg = resolveConfig(deps.config);
  const logging = deps.logStream || deps.logger;
  const app = Fastify({
    logger: logging
      ? {
          level: cfg.logLevel,
          ...(deps.logStream ? { stream: deps.logStream } : {}),
          // Defence in depth: the serializers below already omit headers, redaction catches anything bound later.
          redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', 'headers.authorization', '*.token', '*.password', '*.authorization'], censor: '[REDACTED]' },
          // Path only (no query string), no headers, no body.
          serializers: {
            req: (r: any) => ({ method: r.method, url: String(r.url).split('?')[0], remoteAddress: r.ip }),
            res: (r: any) => ({ statusCode: r.statusCode }),
          },
        }
      : false,
    // One line per interesting request instead of two per request (see the onResponse hook). Polls are 90% of traffic.
    disableRequestLogging: true,
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && REQ_ID.test(h) ? h : randomUUID();
    },
    bodyLimit: cfg.bodyLimit,
    trustProxy: cfg.trustProxy as boolean | string,
    connectionTimeout: cfg.connectionTimeoutMs,
    requestTimeout: cfg.requestTimeoutMs,
    keepAliveTimeout: cfg.keepAliveTimeoutMs,
    forceCloseConnections: 'idle',
  });
  if (app.server) app.server.headersTimeout = cfg.headersTimeoutMs;
  // Strict content types: JSON only. (Fastify also accepts text/plain by default; a text body can never be valid here.)
  app.removeContentTypeParser('text/plain');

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
    onEvent: (level, msg, data) => app.log[level](data, msg),
    ...(deps.onFatal ? { onFatal: deps.onFatal } : {}),
  });

  const authEnabled = cfg.tokens.length > 0;
  if (!authEnabled) app.log.warn('AUTHENTICATION IS DISABLED: no BAY_TOKENS configured, every endpoint is open. Never expose this instance beyond localhost.');
  if (cfg.nodeEnv === 'production' && cfg.enableSimulator) app.log.warn('Simulator endpoints are ENABLED in production: any simulator-role caller can forge controller ACKs.');

  const metrics = new Metrics(deps.stats ?? (() => coordinator.stats()));
  let shuttingDown = false;

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof AppError) {
      if (err.status === 503) reply.header('retry-after', '1');
      return reply.code(err.status).send(errBody(err.code, err.message));
    }
    // Hook for the coordinator's bounded per-junction queues: a typed queue-full error is back-pressure, not a bug.
    if (isQueueFull(err)) return reply.code(503).header('retry-after', '1').send(errBody('QUEUE_FULL', 'Junction queue is full, retry shortly'));
    const sc = err.statusCode;
    if (sc && sc >= 400 && sc < 500) {
      const code = sc === 413 ? 'PAYLOAD_TOO_LARGE' : sc === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : sc === 429 ? 'RATE_LIMITED' : 'INVALID_PAYLOAD';
      return reply.code(sc).send(errBody(code, sc === 429 ? 'Too many requests' : err.message));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(errBody('INTERNAL_ERROR', 'Internal server error'));
  });

  await app.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
  });
  if (cfg.allowedOrigins.length) {
    await app.register(cors, {
      origin: cfg.allowedOrigins, // exact-match allow-list; unlisted origins get no CORS headers
      methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
      allowedHeaders: ['authorization', 'content-type', 'x-request-id'],
      maxAge: 600,
    });
  }
  const rl = cfg.rateLimit;
  const buildErr = () => Object.assign(new Error('Too many requests'), { statusCode: 429 });
  if (rl.enabled) {
    // Per client IP, evaluated BEFORE authentication so unauthenticated token guessing is throttled too.
    await app.register(rateLimit, { global: true, max: rl.max, timeWindow: rl.windowMs, errorResponseBuilder: buildErr });
  }
  // Unmatched routes are not covered by the global limiter unless the not-found handler opts in.
  app.setNotFoundHandler(
    rl.enabled ? { preHandler: app.rateLimit() } : {},
    (req, reply) => reply.code(404).send(errBody('NOT_FOUND', `${req.method} ${String(req.url).split('?')[0]} not found`)),
  );

  app.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
    void reply.header('cache-control', 'no-store');
    if (shuttingDown) void reply.header('connection', 'close');
  });
  app.addHook('onResponse', async (req, reply) => {
    metrics.observe(req.method, req.routeOptions?.url ?? 'unmatched', reply.statusCode, reply.elapsedTime / 1000);
    // Successful fast GETs (the console polls every second) are debug; writes, errors and slow requests are info or warn.
    const noisy = req.method === 'GET' && reply.statusCode < 400 && reply.elapsedTime < SLOW_MS;
    const level = reply.statusCode >= 500 ? 'warn' : noisy ? 'debug' : 'info';
    req.log[level]({ req, res: reply, responseTime: reply.elapsedTime }, 'request completed');
  });

  const exempt = { config: { rateLimit: false } } as const;
  app.get('/api/health', exempt, async () => ({ ...coordinator.health(), auth: authEnabled ? ('enabled' as const) : ('disabled' as const) }));
  app.get('/api/ready', exempt, async (_req, reply) => {
    if (shuttingDown) return reply.code(503).header('retry-after', '5').send(errBody('SHUTTING_DOWN', 'Server is shutting down'));
    try { deps.db.prepare('SELECT 1').get(); } catch { return reply.code(503).header('retry-after', '5').send(errBody('DB_UNAVAILABLE', 'Database is not reachable')); }
    return { status: 'ready' };
  });

  // Everything below requires a valid token (when auth is on), then is limited per token.
  await app.register(async (api) => {
    // Route-level (not instance-level) so the order is: IP limiter (root plugin) -> auth -> token limiter.
    // Instance hooks always run before route hooks, which would put auth ahead of the IP limiter.
    const auth = authHook(cfg.tokens, errBody);
    api.addHook('onRoute', (o: any) => { o.onRequest = [...(Array.isArray(o.onRequest) ? o.onRequest : o.onRequest ? [o.onRequest] : []), auth]; });
    if (rl.enabled) {
      await api.register(rateLimit, {
        global: true, max: rl.tokenMax, timeWindow: rl.windowMs, nameSpace: 'token-',
        keyGenerator: (req) => req.principal?.name ?? req.ip, errorResponseBuilder: buildErr,
      });
    }
    registerRoutes(api, {
      coordinator, store, controller,
      enableSimulator: cfg.enableSimulator,
      strictConfig: rl.enabled ? { rateLimit: { max: rl.strictMax, timeWindow: rl.windowMs } } : {},
      extra: (a) => {
        a.get('/api/metrics', { config: { perm: 'read' } }, async (_req, reply) =>
          reply.type('text/plain; version=0.0.4; charset=utf-8').send(metrics.render()));
      },
    });
  });

  app.addHook('onClose', async () => {
    metrics.close();
    coordinator.shutdown();
    if (deps.db.open) deps.db.close();
  });

  await coordinator.boot();
  return { app, coordinator, store, controller, config: cfg, beginShutdown: () => { shuttingDown = true; } };
}
