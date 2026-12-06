import { describe, expect, it } from 'vitest';
import { ev, makeApp } from '../helpers/app';

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

describe('persistence cost per event', () => {
  it('3000 distinct CLEARED-only vehicles finish quickly and per-event time stays roughly flat', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const times: number[] = [];
    const t0 = performance.now();
    for (let i = 0; i < 3000; i++) {
      const a = performance.now();
      const r = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `ghost${i}`, event_type: 'VEHICLE_CLEARED', event_id: `g${i}` }));
      times.push(performance.now() - a);
      if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    }
    const total = performance.now() - t0;
    const first = avg(times.slice(0, 100));
    const last = avg(times.slice(-100));
    console.log(`scale: total ${Math.round(total)} ms, first100 ${first.toFixed(3)} ms, last100 ${last.toFixed(3)} ms`);
    expect(total).toBeLessThan(8000);
    // Reads are O(N) (full hydrate) but writes are O(1): allow generous growth, forbid the old O(N) writes.
    expect(last).toBeLessThan(first * 3 + 2);
  });
});
