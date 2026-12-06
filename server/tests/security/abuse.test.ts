import { describe, expect, it } from 'vitest';
import { makeSecureApp, TOKENS } from './helpers';

const rl = { enabled: true, max: 5, strictMax: 2, windowMs: 60_000, tokenMax: 1000 };

describe('input and abuse controls', () => {
  it('oversize body is 413 PAYLOAD_TOO_LARGE in the error shape', async () => {
    const t = await makeSecureApp({ bodyLimit: 1024 });
    const r = await t.call('POST', '/api/telemetry/events', { token: TOKENS.operator, payload: { pad: 'x'.repeat(5000) } });
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    await t.app.close();
  });

  it('rejects non-JSON content types with 415', async () => {
    const t = await makeSecureApp();
    const r = await t.call('POST', '/api/telemetry/events', { token: TOKENS.operator, ct: 'text/plain', payload: 'hello' });
    expect(r.status).toBe(415);
    expect(r.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    await t.app.close();
  });

  it('per-IP limit returns 429 with Retry-After, even for unauthenticated attempts (token guessing is throttled)', async () => {
    const t = await makeSecureApp({ rateLimit: rl });
    const statuses: number[] = [];
    let last: any;
    for (let i = 0; i < 8; i++) { last = await t.call('GET', '/api/junctions', { token: 'wrong-' + i }); statuses.push(last.status); }
    expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(5).every((s) => s === 429)).toBe(true);
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    expect(last.body.error.code).toBe('RATE_LIMITED');
    await t.app.close();
  });

  it('health and ready are exempt from the limiter so probes never starve', async () => {
    const t = await makeSecureApp({ rateLimit: { ...rl, max: 1 } });
    for (let i = 0; i < 5; i++) expect((await t.call('GET', '/api/health')).status).toBe(200);
    await t.app.close();
  });

  it('strict bucket on simulator and creation endpoints', async () => {
    const t = await makeSecureApp({ rateLimit: { ...rl, max: 1000, strictMax: 2 } });
    const out: number[] = [];
    for (let i = 0; i < 4; i++) out.push((await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: `J${i}`, name: 'x' } })).status);
    expect(out).toEqual([201, 201, 429, 429]);
    const sim: number[] = [];
    for (let i = 0; i < 3; i++) sim.push((await t.call('PUT', '/api/junctions/J0/controller', { token: TOKENS.simulator, payload: { behavior: 'AUTO_ACK' } })).status);
    expect(sim).toEqual([200, 200, 429]);
    await t.app.close();
  });

  it('per-token limit applies independently of the IP limit', async () => {
    const t = await makeSecureApp({ rateLimit: { ...rl, max: 1000, tokenMax: 3 } });
    const s: number[] = [];
    for (let i = 0; i < 5; i++) s.push((await t.call('GET', '/api/junctions', { token: TOKENS.viewer })).status);
    expect(s).toEqual([200, 200, 200, 429, 429]);
    expect((await t.call('GET', '/api/junctions', { token: TOKENS.admin })).status).toBe(200); // other token unaffected
    await t.app.close();
  });

  it('duplicate or array query params are rejected, not coerced', async () => {
    const t = await makeSecureApp();
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'A' } });
    for (const q of ['limit=1&limit=2', 'direction=NORTH&direction=EAST', 'event_type=a&event_type=b']) {
      const r = await t.call('GET', `/api/junctions/A/history?${q}`, { token: TOKENS.viewer });
      expect(r.status, q).toBe(400);
      expect(r.body.error.code).toBe('INVALID_PAYLOAD');
    }
    await t.app.close();
  });

  it('security headers are present on API responses, and responses are not cacheable', async () => {
    const t = await makeSecureApp();
    const r = await t.call('GET', '/api/health');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(r.headers['strict-transport-security']).toMatch(/max-age=/);
    expect(r.headers['x-frame-options']).toBeDefined();
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-powered-by']).toBeUndefined();
    await t.app.close();
  });

  it('CORS is off by default and an allow-list only echoes listed origins', async () => {
    const none = await makeSecureApp();
    const r0 = await none.call('GET', '/api/health', { headers: { origin: 'https://evil.example' } });
    expect(r0.headers['access-control-allow-origin']).toBeUndefined();
    await none.app.close();
    const t = await makeSecureApp({ allowedOrigins: ['https://console.example'] });
    const ok = await t.call('GET', '/api/health', { headers: { origin: 'https://console.example' } });
    expect(ok.headers['access-control-allow-origin']).toBe('https://console.example');
    const bad = await t.call('GET', '/api/health', { headers: { origin: 'https://evil.example' } });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
    const pre = await t.call('OPTIONS', '/api/telemetry/events', { headers: { origin: 'https://console.example', 'access-control-request-method': 'POST' } });
    expect(pre.status).toBeLessThan(300);
    expect(pre.headers['access-control-allow-origin']).toBe('https://console.example');
    await t.app.close();
  });

  it('trust proxy: client IP comes from X-Forwarded-For only when enabled', async () => {
    const lim = { ...rl, max: 2 };
    const off = await makeSecureApp({ rateLimit: lim, trustProxy: false });
    const a: number[] = [];
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) a.push((await off.call('GET', '/api/junctions', { token: TOKENS.viewer, headers: { 'x-forwarded-for': ip } })).status);
    expect(a).toEqual([200, 200, 429]); // header ignored: one client
    await off.app.close();
    const on = await makeSecureApp({ rateLimit: lim, trustProxy: true });
    const b: number[] = [];
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) b.push((await on.call('GET', '/api/junctions', { token: TOKENS.viewer, headers: { 'x-forwarded-for': ip } })).status);
    expect(b).toEqual([200, 200, 200]);
    await on.app.close();
  });

  it('a typed queue-full error from the coordinator maps to 503 with Retry-After', async () => {
    const t = await makeSecureApp({}, {});
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'A' } });
    const err = Object.assign(new Error('queue full'), { name: 'QueueFullError', code: 'QUEUE_FULL' });
    (t.coordinator as any).ingestTelemetry = async () => { throw err; };
    const r = await t.call('POST', '/api/telemetry/events', {
      token: TOKENS.operator,
      payload: { event_id: 'q', event_type: 'VEHICLE_CLEARED', vehicle_id: 'v', vehicle_type: 'TRUCK', sequence_no: 1, timestamp: 1, junction_id: 'A' },
    });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('QUEUE_FULL');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    await t.app.close();
  });
});

describe('unmatched routes are rate limited too', () => {
  it('a flood of 404s from one IP is throttled to 429', async () => {
    const t = await makeSecureApp({ rateLimit: rl });
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await t.call('GET', `/api/nope-${i}`, { token: TOKENS.viewer })).status);
    expect(statuses.slice(0, 5).every((s) => s === 404)).toBe(true);
    expect(statuses.slice(5).every((s) => s === 429)).toBe(true);
    await t.app.close();
  });
});
