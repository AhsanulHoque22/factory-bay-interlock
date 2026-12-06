import { z } from 'zod';

export type Role = 'viewer' | 'operator' | 'simulator' | 'admin';
export const ROLES: readonly Role[] = ['viewer', 'operator', 'simulator', 'admin'];
export interface TokenEntry { name: string; role: Role; token: string }

export interface RateLimitConfig {
  enabled: boolean;
  windowMs: number;
  /** Requests per window per client IP (applied before authentication, so token guessing is throttled). */
  max: number;
  /** Stricter per-IP bucket for simulator and junction-creation endpoints. */
  strictMax: number;
  /** Requests per window per authenticated token. */
  tokenMax: number;
}

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  dbPath: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  tokens: TokenEntry[];
  enableSimulator: boolean;
  bodyLimit: number;
  rateLimit: RateLimitConfig;
  trustProxy: boolean | number | string;
  allowedOrigins: string[];
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
  keepAliveTimeoutMs: number;
  headersTimeoutMs: number;
  /** Time readiness reports 503 while the server still serves, before it stops accepting (lets a load balancer notice). */
  shutdownDrainMs: number;
  /** Upper bound for draining in-flight requests before a forced exit(1). */
  shutdownTimeoutMs: number;
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/** Defaults used when buildApp is called without config (tests, embedding): open auth, no limiter. */
export const TEST_CONFIG: AppConfig = {
  nodeEnv: 'test', port: 0, host: '127.0.0.1', dbPath: ':memory:', logLevel: 'info',
  tokens: [], enableSimulator: true, bodyLimit: 64 * 1024,
  rateLimit: { enabled: false, windowMs: 60_000, max: 600, strictMax: 60, tokenMax: 1200 },
  trustProxy: false, allowedOrigins: [],
  connectionTimeoutMs: 10_000, requestTimeoutMs: 30_000, keepAliveTimeoutMs: 5_000, headersTimeoutMs: 15_000,
  shutdownDrainMs: 0, shutdownTimeoutMs: 15_000,
};

export function resolveConfig(over: Partial<AppConfig> = {}): AppConfig {
  const c = { ...TEST_CONFIG, ...over, rateLimit: { ...TEST_CONFIG.rateLimit, ...(over.rateLimit ?? {}) } };
  if (c.nodeEnv === 'production' && c.tokens.length === 0) throw new ConfigError(['BAY_TOKENS: at least one API token is required when NODE_ENV=production']);
  return c;
}

const bool = (name: string) =>
  z.enum(['true', 'false'], { error: `${name} must be "true" or "false"` }).transform((v) => v === 'true');
const int = (name: string, min: number, max: number) =>
  z.string().regex(/^\d+$/, `${name} must be an integer`).transform(Number).pipe(z.number().min(min, `${name} must be >= ${min}`).max(max, `${name} must be <= ${max}`));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int('PORT', 0, 65535).default(3000),
  HOST: z.string().min(1).default('127.0.0.1'),
  DB_PATH: z.string().min(1).default('./data/bay.db'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], { error: 'LOG_LEVEL must be one of fatal|error|warn|info|debug|trace|silent' }).default('info'),
  BAY_TOKENS: z.string().default(''),
  ENABLE_SIMULATOR_ENDPOINTS: bool('ENABLE_SIMULATOR_ENDPOINTS').optional(),
  BODY_LIMIT_BYTES: int('BODY_LIMIT_BYTES', 1024, 10 * 1024 * 1024).default(64 * 1024),
  RATE_LIMIT_ENABLED: bool('RATE_LIMIT_ENABLED').default(true),
  RATE_LIMIT_WINDOW_MS: int('RATE_LIMIT_WINDOW_MS', 1000, 3_600_000).default(60_000),
  RATE_LIMIT_MAX: int('RATE_LIMIT_MAX', 1, 1_000_000).default(600),
  RATE_LIMIT_STRICT_MAX: int('RATE_LIMIT_STRICT_MAX', 1, 1_000_000).default(60),
  RATE_LIMIT_TOKEN_MAX: int('RATE_LIMIT_TOKEN_MAX', 1, 1_000_000).default(1200),
  TRUST_PROXY: z.string().default('false'),
  ALLOWED_ORIGINS: z.string().default(''),
  CONNECTION_TIMEOUT_MS: int('CONNECTION_TIMEOUT_MS', 1000, 600_000).default(10_000),
  REQUEST_TIMEOUT_MS: int('REQUEST_TIMEOUT_MS', 1000, 600_000).default(30_000),
  KEEPALIVE_TIMEOUT_MS: int('KEEPALIVE_TIMEOUT_MS', 1000, 600_000).default(5_000),
  HEADERS_TIMEOUT_MS: int('HEADERS_TIMEOUT_MS', 1000, 600_000).default(15_000),
  SHUTDOWN_DRAIN_MS: int('SHUTDOWN_DRAIN_MS', 0, 60_000).default(0),
  SHUTDOWN_TIMEOUT_MS: int('SHUTDOWN_TIMEOUT_MS', 1000, 120_000).default(15_000),
});

const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{24,256}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** `name:role:token` entries, comma separated. Never echoes a token in an error. */
export function parseTokens(raw: string, issues: string[]): TokenEntry[] {
  const out: TokenEntry[] = [];
  const names = new Set<string>();
  const secrets = new Set<string>();
  raw.split(',').map((s) => s.trim()).filter(Boolean).forEach((entry, i) => {
    const at = `BAY_TOKENS entry #${i + 1}`;
    const parts = entry.split(':');
    if (parts.length !== 3) return void issues.push(`${at}: expected name:role:token`);
    const [name, role, token] = parts as [string, string, string];
    if (!NAME_RE.test(name)) issues.push(`${at}: name must match ${NAME_RE}`);
    if (!(ROLES as readonly string[]).includes(role)) issues.push(`${at}: role must be one of ${ROLES.join('|')}`);
    if (!TOKEN_RE.test(token)) issues.push(`${at}: token must be at least 24 characters of [A-Za-z0-9._~+/=-]`);
    if (names.has(name)) issues.push(`${at}: duplicate name "${name}"`);
    if (secrets.has(token)) issues.push(`${at}: duplicate token value`);
    names.add(name); secrets.add(token);
    out.push({ name, role: role as Role, token });
  });
  return out;
}

/** Validates the whole environment in one pass and throws a single ConfigError listing every problem. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const issues: string[] = [];
  const parsed = envSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== '')));
  if (!parsed.success) {
    for (const i of parsed.error.issues) issues.push(`${String(i.path[0] ?? 'env')}: ${i.message}`);
  }
  const e = parsed.success ? parsed.data : undefined;
  const tokens = parseTokens(env.BAY_TOKENS ?? '', issues);

  const tp = (env.TRUST_PROXY ?? 'false').trim();
  const trustProxy: AppConfig['trustProxy'] = tp === 'true' ? true : tp === 'false' || tp === '' ? false : /^\d+$/.test(tp) ? Number(tp) : tp;

  const origins = (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const o of origins) {
    try { const u = new URL(o); if (!/^https?:$/.test(u.protocol) || u.origin !== o) throw new Error(); } catch { issues.push(`ALLOWED_ORIGINS: "${o}" is not an exact origin like https://console.example (wildcards are not allowed)`); }
  }
  if (e && e.REQUEST_TIMEOUT_MS < e.HEADERS_TIMEOUT_MS) issues.push('REQUEST_TIMEOUT_MS must be >= HEADERS_TIMEOUT_MS');
  if (e?.NODE_ENV === 'production' && tokens.length === 0 && !issues.some((m) => m.startsWith('BAY_TOKENS'))) {
    issues.push('BAY_TOKENS: at least one API token is required when NODE_ENV=production (format name:role:token, comma separated)');
  }
  if (issues.length || !e) throw new ConfigError(issues);

  return {
    nodeEnv: e.NODE_ENV, port: e.PORT, host: e.HOST, dbPath: e.DB_PATH, logLevel: e.LOG_LEVEL, tokens,
    enableSimulator: e.ENABLE_SIMULATOR_ENDPOINTS ?? e.NODE_ENV !== 'production',
    bodyLimit: e.BODY_LIMIT_BYTES,
    rateLimit: { enabled: e.RATE_LIMIT_ENABLED, windowMs: e.RATE_LIMIT_WINDOW_MS, max: e.RATE_LIMIT_MAX, strictMax: e.RATE_LIMIT_STRICT_MAX, tokenMax: e.RATE_LIMIT_TOKEN_MAX },
    trustProxy, allowedOrigins: origins,
    connectionTimeoutMs: e.CONNECTION_TIMEOUT_MS, requestTimeoutMs: e.REQUEST_TIMEOUT_MS,
    keepAliveTimeoutMs: e.KEEPALIVE_TIMEOUT_MS, headersTimeoutMs: e.HEADERS_TIMEOUT_MS,
    shutdownDrainMs: e.SHUTDOWN_DRAIN_MS, shutdownTimeoutMs: e.SHUTDOWN_TIMEOUT_MS,
  };
}
