import { describe, expect, it } from 'vitest';
import { makeSecureApp, TOKENS } from './helpers';

/** Guards the wiring between the coordinator's counters and /api/metrics (it once silently exported nothing). */
describe('domain metrics come from the coordinator', () => {
  it('exports events, junction count and a cumulative mutex-wait histogram after real traffic', async () => {
    const t = await makeSecureApp();
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'Junction A' } });
    for (let i = 0; i < 3; i++) {
      await t.call('POST', '/api/telemetry/events', {
        token: TOKENS.operator,
        payload: { event_id: `e${i}`, event_type: 'VEHICLE_ARRIVED', vehicle_id: `v${i}`, vehicle_type: 'TRUCK', sequence_no: 1, timestamp: 'x', junction_id: 'A', direction: 'EAST' },
      });
    }
    await t.call('POST', '/api/telemetry/events', {
      token: TOKENS.operator,
      payload: { event_id: 'e0', event_type: 'VEHICLE_ARRIVED', vehicle_id: 'v0', vehicle_type: 'TRUCK', sequence_no: 1, timestamp: 'y', junction_id: 'A', direction: 'EAST' },
    });
    const r = await t.call('GET', '/api/metrics', { token: TOKENS.viewer });
    expect(r.status).toBe(200);
    const text = String(r.body);
    const val = (re: RegExp) => Number(re.exec(text)?.[1]);
    expect(val(/^bay_events_processed (\d+)/m)).toBeGreaterThanOrEqual(4);
    expect(val(/^bay_duplicates (\d+)/m)).toBeGreaterThanOrEqual(1);
    expect(val(/^bay_junctions (\d+)/m)).toBe(1);
    expect(text).toMatch(/^# TYPE bay_mutex_wait_ms histogram$/m);
    // Cumulative buckets never decrease and the +Inf bucket equals the count.
    const b = [...text.matchAll(/^bay_mutex_wait_ms_bucket\{le="([^"]+)"\} (\d+)$/gm)].map((m) => Number(m[2]));
    expect(b.length).toBeGreaterThan(5);
    for (let i = 1; i < b.length; i++) expect(b[i]!).toBeGreaterThanOrEqual(b[i - 1]!);
    expect(b[b.length - 1]).toBe(val(/^bay_mutex_wait_ms_count (\d+)/m));
    expect(text).toMatch(/le="\+Inf"/);
    await t.app.close();
  });
});
