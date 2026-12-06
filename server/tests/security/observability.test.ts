import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/infrastructure/db';
import { makeSecureApp, TOKENS } from './helpers';

/** Minimal strict parser for the Prometheus text format (0.0.4). */
function parseProm(text: string) {
  const samples: Array<{ name: string; labels: Record<string, string>; value: number }> = [];
  const types = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line.startsWith('# HELP ')) continue;
    if (line.startsWith('# TYPE ')) { const [, , n, ty] = line.split(' '); types.set(n!, ty!); continue; }
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})? (-?[0-9.eE+-]+|NaN|\+Inf|-Inf)$/.exec(line);
    if (!m) throw new Error(`invalid exposition line: ${line}`);
    const labels: Record<string, string> = {};
    if (m[3]) for (const kv of m[3].match(/[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\]|\\.)*"/g) ?? []) { const i = kv.indexOf('='); labels[kv.slice(0, i)] = kv.slice(i + 2, -1); }
    samples.push({ name: m[1]!, labels, value: Number(m[4]) });
  }
  return { samples, types };
}

describe('request id and log redaction', () => {
  it('echoes a valid x-request-id, generates one otherwise, and logs it on every line of the request', async () => {
    const t = await makeSecureApp();
    const r = await t.call('GET', '/api/health', { headers: { 'x-request-id': 'req-abc.123' } });
    expect(r.headers['x-request-id']).toBe('req-abc.123');
    const g = await t.call('GET', '/api/health', { headers: { 'x-request-id': 'bad id\twith spaces' } });
    expect(g.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    // Quiet GETs are logged at debug (the console polls every second), so check the id on a request that is logged at info.
    await t.call('GET', '/api/junctions/NOPE', { headers: { 'x-request-id': 'req-abc.123' }, token: TOKENS.viewer });
    const mine = t.sink.records.filter((x) => x.reqId === 'req-abc.123');
    expect(mine.length).toBeGreaterThanOrEqual(1); // one 'request completed' line per logged request
    await t.app.close();
  });

  it('never writes bearer values, cookies, or request bodies to the log', async () => {
    const t = await makeSecureApp();
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'SECRETBODYNAME' } });
    await t.call('GET', '/api/junctions', { token: TOKENS.viewer, headers: { cookie: 'sid=COOKIESECRET' } });
    await t.call('GET', '/api/junctions', { token: 'wrong-token-value-1234567890abcd' });
    await t.call('GET', '/api/junctions/A/history?limit=bad', { token: TOKENS.viewer });
    const log = t.sink.text;
    for (const secret of [...Object.values(TOKENS), 'wrong-token-value-1234567890abcd', 'COOKIESECRET', 'SECRETBODYNAME']) {
      expect(log, secret).not.toContain(secret);
    }
    expect(log).not.toMatch(/Bearer\s+\S{8,}/);
    expect(t.sink.records.some((r) => r.msg === 'request completed')).toBe(true);
    await t.app.close();
  });
});

describe('/api/metrics', () => {
  it('is valid Prometheus text, counts requests by route and status class, and needs a token', async () => {
    const t = await makeSecureApp();
    expect((await t.call('GET', '/api/metrics')).status).toBe(401);
    await t.call('GET', '/api/junctions', { token: TOKENS.viewer });
    await t.call('GET', '/api/junctions/NOPE', { token: TOKENS.viewer });
    const m = await t.call('GET', '/api/metrics', { token: TOKENS.viewer });
    expect(m.status).toBe(200);
    expect(m.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
    const { samples, types } = parseProm(m.raw);
    const val = (name: string, labels: Record<string, string>) =>
      samples.find((s) => s.name === name && Object.entries(labels).every(([k, v]) => s.labels[k] === v))?.value;
    expect(types.get('bay_http_requests_total')).toBe('counter');
    expect(types.get('bay_http_request_duration_seconds')).toBe('histogram');
    expect(val('bay_http_requests_total', { route: '/api/junctions', status_class: '2xx' })).toBe(1);
    expect(val('bay_http_requests_total', { route: '/api/junctions/:id', status_class: '4xx' })).toBe(1);
    expect(val('bay_http_requests_total', { route: '/api/metrics', status_class: '4xx' })).toBe(1); // the unauthenticated scrape
    expect(val('bay_http_request_duration_seconds_count', { route: '/api/junctions' })).toBe(1);
    expect(samples.some((s) => s.name === 'bay_http_request_duration_seconds_bucket' && s.labels.le === '+Inf')).toBe(true);
    for (const n of ['process_resident_memory_bytes', 'bay_eventloop_lag_p99_seconds', 'process_uptime_seconds']) expect(val(n, {}), n).toBeGreaterThanOrEqual(0);
    await t.app.close();
  });

  it('exposes stats from an injected provider (counters, gauges, nested maps)', async () => {
    const t = await makeSecureApp({}, { stats: () => ({ queueDepth: 7, duplicateEvents: 3, junctionsByMode: { AUTOMATIC: 2, DEGRADED: 1 } }) });
    const m = await t.call('GET', '/api/metrics', { token: TOKENS.viewer });
    const { samples } = parseProm(m.raw);
    expect(samples.find((s) => s.name === 'bay_queue_depth')?.value).toBe(7);
    expect(samples.find((s) => s.name === 'bay_duplicate_events')?.value).toBe(3);
    expect(samples.find((s) => s.name === 'bay_junctions_by_mode' && s.labels.key === 'DEGRADED')?.value).toBe(1);
    await t.app.close();
  });

  it('survives hostile route labels (unmatched paths collapse to one label)', async () => {
    const t = await makeSecureApp();
    await t.call('GET', '/api/x"y\\z', { token: TOKENS.viewer });
    const m = await t.call('GET', '/api/metrics', { token: TOKENS.viewer });
    expect(() => parseProm(m.raw)).not.toThrow();
    expect(m.raw).not.toContain('x"y');
    await t.app.close();
  });
});

describe('/api/ready and shutdown flag', () => {
  it('is 200 with a working DB, 503 once shutdown begins; health stays 200', async () => {
    const t = await makeSecureApp();
    expect((await t.call('GET', '/api/ready')).status).toBe(200);
    t.beginShutdown();
    const r = await t.call('GET', '/api/ready');
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('SHUTTING_DOWN');
    expect(r.headers['retry-after']).toBeDefined();
    expect((await t.call('GET', '/api/health')).status).toBe(200);
    await t.app.close();
  });

  it('is 503 when the database is unreachable', async () => {
    const db = openDb(':memory:');
    const t = await makeSecureApp({}, { db });
    expect((await t.call('GET', '/api/ready')).status).toBe(200);
    db.close();
    const r = await t.call('GET', '/api/ready');
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('DB_UNAVAILABLE');
    await t.app.close();
  });
});
