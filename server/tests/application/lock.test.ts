import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { openDb } from '../../src/infrastructure/db';
import { ev } from '../helpers/app';
import { FakeClock } from '../helpers/fakeClock';

/** The critical section yields to the event loop, so only the junction mutex can keep requests apart. */
async function setup() {
  const inside = new Map<string, number>();
  let maxSame = 0;
  let maxAcross = 0;
  let total = 0;
  const built = await buildApp({
    clock: new FakeClock(),
    db: openDb(':memory:'),
    yieldInLock: async (id) => {
      inside.set(id, (inside.get(id) ?? 0) + 1);
      total++;
      maxSame = Math.max(maxSame, inside.get(id)!);
      maxAcross = Math.max(maxAcross, [...inside.values()].filter((n) => n > 0).length);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      inside.set(id, inside.get(id)! - 1);
    },
  });
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await built.app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.json() };
  };
  return { call, stats: () => ({ maxSame, maxAcross, total }) };
}

describe('KeyedMutex is load-bearing', () => {
  it('overlapping requests for one junction are serialised: no lost updates, never two inside', async () => {
    const t = await setup();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `v${i}`, direction: 'EAST' }))));
    expect(rs.every((r) => r.body.status === 'ENQUEUED')).toBe(true);
    expect(t.stats().maxSame).toBe(1);
    expect((await t.call('GET', '/api/junctions/A')).body.queues.EAST).toBe(20); // a lost update would show fewer
  });

  it('requests for different junctions run in parallel', async () => {
    const t = await setup();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/junctions', { id: 'B', name: 'B' });
    await Promise.all([
      ...Array.from({ length: 5 }, (_, i) => t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `a${i}`, junction_id: 'A', direction: 'EAST' }))),
      ...Array.from({ length: 5 }, (_, i) => t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `b${i}`, junction_id: 'B', direction: 'EAST' }))),
    ]);
    expect(t.stats().maxAcross).toBe(2);
    expect(t.stats().maxSame).toBe(1);
  });
});
