import { describe, expect, it, vi } from 'vitest';
import { makeSecureApp, TOKENS, type RoleName } from './helpers';

vi.mock('node:crypto', async (orig) => {
  const real = await orig<typeof import('node:crypto')>();
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) };
});
import { timingSafeEqual } from 'node:crypto';

type Perm = 'read' | 'operate' | 'simulate' | 'admin';
const GRANTS: Record<RoleName, Perm[]> = {
  viewer: ['read'],
  operator: ['read', 'operate'],
  simulator: ['read', 'simulate'],
  admin: ['read', 'operate', 'simulate', 'admin'],
};
const tel = { event_id: 'm1', event_type: 'VEHICLE_ARRIVED', vehicle_id: 'v', vehicle_type: 'TRUCK', sequence_no: 1, timestamp: 1, junction_id: 'A', direction: 'NORTH' };
const ENDPOINTS: Array<{ m: string; url: string; perm: Perm; payload?: unknown }> = [
  { m: 'GET', url: '/api/junctions', perm: 'read' },
  { m: 'GET', url: '/api/junctions/A', perm: 'read' },
  { m: 'GET', url: '/api/junctions/A/history', perm: 'read' },
  { m: 'GET', url: '/api/metrics', perm: 'read' },
  { m: 'POST', url: '/api/telemetry/events', perm: 'operate', payload: tel },
  { m: 'POST', url: '/api/junctions/A/commands', perm: 'operate', payload: { command: 'RETURN_TO_AUTOMATIC' } },
  { m: 'POST', url: '/api/controller/ack', perm: 'simulate', payload: { junction_id: 'A', command_id: 'x', result: 'NACK' } },
  { m: 'PUT', url: '/api/junctions/A/controller', perm: 'simulate', payload: { behavior: 'AUTO_ACK' } },
  { m: 'POST', url: '/api/junctions', perm: 'admin', payload: { id: 'Z', name: 'zed' } },
];

describe('role matrix (every endpoint x role)', async () => {
  for (const e of ENDPOINTS) {
    for (const role of Object.keys(TOKENS) as RoleName[]) {
      it(`${e.m} ${e.url} as ${role}`, async () => {
        const t = await makeSecureApp({ enableSimulator: true });
        await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'A' } });
        const r = await t.call(e.m, e.url, { token: TOKENS[role], payload: e.payload });
        if (GRANTS[role].includes(e.perm)) {
          expect([401, 403]).not.toContain(r.status);
        } else {
          expect(r.status).toBe(403);
          expect(r.body).toEqual({ error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } });
        }
        await t.app.close();
      });
    }
    it(`${e.m} ${e.url} without a token is 401`, async () => {
      const t = await makeSecureApp();
      const r = await t.call(e.m, e.url, { payload: e.payload });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
      expect(r.headers['www-authenticate']).toMatch(/^Bearer/);
      await t.app.close();
    });
  }
});

describe('authentication details', () => {
  it('no token, wrong token, wrong scheme, empty bearer and JWT-looking token all give the identical 401', async () => {
    const t = await makeSecureApp();
    const jwtish = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjF9.c2ln';
    const variants = [
      {},
      { token: 'x'.repeat(32) },
      { token: jwtish },
      { auth: `Basic ${Buffer.from('a:b').toString('base64')}` },
      { auth: 'Bearer' },
      { auth: 'Bearer ' },
      { auth: TOKENS.admin }, // missing scheme
      { auth: `bearer ${TOKENS.admin} extra` },
    ];
    const bodies = new Set<string>();
    for (const v of variants) {
      const r = await t.call('GET', '/api/junctions', v);
      expect(r.status).toBe(401);
      bodies.add(JSON.stringify(r.body));
    }
    expect(bodies.size).toBe(1);
    await t.app.close();
  });

  it('accepts the scheme case-insensitively', async () => {
    const t = await makeSecureApp();
    expect((await t.call('GET', '/api/junctions', { auth: `bearer ${TOKENS.viewer}` })).status).toBe(200);
    await t.app.close();
  });

  it('health and ready are public', async () => {
    const t = await makeSecureApp();
    expect((await t.call('GET', '/api/health')).status).toBe(200);
    expect((await t.call('GET', '/api/ready')).status).toBe(200);
    await t.app.close();
  });

  it('uses crypto.timingSafeEqual on equal-length digests', async () => {
    const t = await makeSecureApp();
    vi.mocked(timingSafeEqual).mockClear();
    await t.call('GET', '/api/junctions', { token: 'short' });
    expect(timingSafeEqual).toHaveBeenCalled(); // even a wrong-length token is compared (as digests)
    for (const [a, b] of vi.mocked(timingSafeEqual).mock.calls) expect((a as Buffer).length).toBe((b as Buffer).length);
    await t.app.close();
  });

  it('unknown routes are a plain 404 for authenticated callers', async () => {
    const t = await makeSecureApp();
    const r = await t.call('GET', '/api/nope', { token: TOKENS.viewer });
    expect(r.status).toBe(404);
    await t.app.close();
  });

  it('records the token name as the audit identity; a body operator_id is ignored when auth is on', async () => {
    const t = await makeSecureApp();
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'A' } });
    await t.call('POST', '/api/junctions/A/commands', { token: TOKENS.operator, payload: { command: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' } });
    let h = await t.call('GET', '/api/junctions/A/history?limit=100', { token: TOKENS.viewer });
    expect(JSON.stringify(h.body.items)).toContain('operator-client');
    await t.call('POST', '/api/junctions/A/commands', { token: TOKENS.operator, payload: { command: 'RETURN_TO_AUTOMATIC', operator_id: 'alice' } });
    h = await t.call('GET', '/api/junctions/A/history?limit=100&event_type=RETURN_TO_AUTOMATIC', { token: TOKENS.viewer });
    expect(JSON.stringify(h.body.items)).toContain('operator-client');
    expect(JSON.stringify(h.body.items)).not.toContain('alice');
    await t.app.close();
  });

  it('health reports auth state; open mode logs a loud warning at startup', async () => {
    const open = await makeSecureApp({ tokens: [] });
    expect((await open.call('GET', '/api/health')).body.auth).toBe('disabled');
    expect(open.sink.records.some((r) => r.level >= 40 && /AUTHENTICATION IS DISABLED/.test(r.msg))).toBe(true);
    expect((await open.call('GET', '/api/junctions')).status).toBe(200);
    await open.app.close();
    const secure = await makeSecureApp();
    expect((await secure.call('GET', '/api/health')).body.auth).toBe('enabled');
    await secure.app.close();
  });

  it('production config with no tokens cannot build an app', async () => {
    await expect(makeSecureApp({ nodeEnv: 'production', tokens: [] })).rejects.toThrow(/BAY_TOKENS/);
  });

  it('simulator endpoints are 404 when disabled, even for admin; other routes unaffected', async () => {
    const t = await makeSecureApp({ enableSimulator: false });
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'A' } });
    expect((await t.call('POST', '/api/controller/ack', { token: TOKENS.admin, payload: { junction_id: 'A', command_id: 'x', result: 'NACK' } })).status).toBe(404);
    expect((await t.call('PUT', '/api/junctions/A/controller', { token: TOKENS.admin, payload: { behavior: 'OFFLINE' } })).status).toBe(404);
    expect((await t.call('GET', '/api/junctions/A', { token: TOKENS.viewer })).status).toBe(200);
    await t.app.close();
  });
});
