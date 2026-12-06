import { buildApp, type AppDeps } from '../../src/app';
import type { AppConfig } from '../../src/config';
import { openDb } from '../../src/infrastructure/db';
import { FakeClock } from '../helpers/fakeClock';

export const TOKENS = {
  viewer: 'viewer-token-0123456789abcdef0123',
  operator: 'operator-token-0123456789abcdef01',
  simulator: 'simulator-token-0123456789abcdef0',
  admin: 'admin-token-0123456789abcdef012345',
} as const;
export type RoleName = keyof typeof TOKENS;

export const tokenConfig = (): AppConfig['tokens'] =>
  (Object.keys(TOKENS) as RoleName[]).map((r) => ({ name: `${r}-client`, role: r, token: TOKENS[r] }));

export class LogSink {
  lines: string[] = [];
  write(s: string) { this.lines.push(s); }
  get text() { return this.lines.join(''); }
  get records(): any[] { return this.lines.flatMap((l) => l.split('\n')).filter(Boolean).map((l) => JSON.parse(l)); }
}

export async function makeSecureApp(config: Partial<AppConfig> = {}, deps: Partial<AppDeps> = {}) {
  const sink = new LogSink();
  const built = await buildApp({
    clock: new FakeClock(),
    db: openDb(':memory:'),
    logStream: sink,
    config: { tokens: tokenConfig(), ...config },
    ...deps,
  });
  const call = async (method: string, url: string, opts: { token?: string; auth?: string; payload?: unknown; headers?: Record<string, string>; ct?: string } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.auth) headers.authorization = opts.auth;
    if (opts.ct) headers['content-type'] = opts.ct;
    const res = await built.app.inject({ method: method as any, url, headers, ...(opts.payload !== undefined ? { payload: opts.payload as any } : {}) });
    let body: any = null;
    try { body = res.body ? res.json() : null; } catch { body = res.body; }
    return { status: res.statusCode, body, headers: res.headers, raw: res.body };
  };
  return { ...built, call, sink };
}
