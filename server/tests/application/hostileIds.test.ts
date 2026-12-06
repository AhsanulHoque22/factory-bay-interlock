import { describe, expect, it } from 'vitest';
import { ev, history, makeApp, tmpDbFile } from '../helpers/app';
import { FakeClock } from '../helpers/fakeClock';

const snap = async (t: Awaited<ReturnType<typeof makeApp>>, id = 'A') => (await t.call('GET', `/api/junctions/${id}`)).body;
const HOSTILE = ['__proto__', 'constructor', 'toString'];

describe('hostile vehicle ids', () => {
  it('count, clear and survive a reload like any other id', async () => {
    const file = tmpDbFile();
    const clock = new FakeClock();
    const t = await makeApp({ file, clock });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (const [i, id] of HOSTILE.entries()) {
      const r = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: id, direction: 'EAST', event_id: `h${i}` }));
      expect(r.body.status).toBe('ENQUEUED');
    }
    let s = await snap(t);
    expect(s.queues).toEqual({ NORTH: 0, SOUTH: 0, EAST: 3, WEST: 0 });
    expect(s.activeVehicles.map((v: any) => v.vehicleId).sort()).toEqual([...HOSTILE].sort());
    // a stale replay of the same id must be ignored, not treated as new
    const again = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: '__proto__', direction: 'EAST', event_id: 'h-again', sequence_no: 1 }));
    expect(again.body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    // reload from the store
    const t2 = await makeApp({ file, clock: new FakeClock(clock.now + 100) });
    s = await snap(t2);
    expect(s.queues.EAST).toBe(3);
    // clearing works and CLEARED_BEFORE_ARRIVED works for a fresh hostile id on another junction state
    const c = await t2.call('POST', '/api/telemetry/events', ev({ vehicle_id: '__proto__', event_type: 'VEHICLE_CLEARED', sequence_no: 2, event_id: 'h-clear' }));
    expect(c.body.status).toBe('DEQUEUED');
    expect((await snap(t2)).queues.EAST).toBe(2);
  });

  it('CLEARED first for a hostile id is tombstoned, not DEQUEUED', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (const [i, id] of HOSTILE.entries()) {
      const r = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: id, event_type: 'VEHICLE_CLEARED', event_id: `c${i}` }));
      expect(r.body.status).toBe('CLEARED_BEFORE_ARRIVED_TOMBSTONED');
    }
  });

  it('an EMERGENCY with id __proto__ preempts', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1' }));
    await t.clock.advance(2500);
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: '__proto__', vehicle_type: 'EMERGENCY', direction: 'EAST' }));
    expect((await snap(t)).mode).toBe('EMERGENCY');
    await t.clock.advance(20_000);
    expect((await snap(t)).actualState).toBe('EW_GREEN');
    expect((await history(t)).map((h) => h.eventType)).toContain('EMERGENCY_PREEMPTION');
  });

  it('caps vehicle_id and timestamp length at 64', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    expect((await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'x'.repeat(65) }))).status).toBe(400);
    expect((await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'x'.repeat(64) }))).status).toBe(200);
    expect((await t.call('POST', '/api/telemetry/events', ev({ timestamp: 't'.repeat(65) }))).status).toBe(400);
  });
});
