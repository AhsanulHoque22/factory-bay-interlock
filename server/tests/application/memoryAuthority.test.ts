import { describe, expect, it } from 'vitest';
import { resetStats, getStats } from '../../src/application/stats';
import { ev, history, makeApp, tmpDbFile } from '../helpers/app';

const snap = async (t: Awaited<ReturnType<typeof makeApp>>, id = 'A') => (await t.call('GET', `/api/junctions/${id}`)).body;

describe('in-memory authority (actor per junction)', () => {
  it('GET snapshots and lists are served from memory: the store is never read', async () => {
    const t = await makeApp({ file: tmpDbFile() });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1', direction: 'NORTH' }));
    let reads = 0;
    for (const m of ['loadJunction', 'listJunctions', 'junctionIds', 'loadVehicle'] as const) {
      const real = (t.store as any)[m].bind(t.store);
      (t.store as any)[m] = (...a: unknown[]) => (reads++, real(...a));
    }
    expect((await snap(t)).queues.NORTH).toBe(1);
    expect((await t.call('GET', '/api/junctions')).body).toHaveLength(1);
    expect((await t.call('GET', '/api/health')).body.junctions).toBe(1);
    expect(reads).toBe(0);
  });

  it('the write path does not reload the junction: a telemetry event never calls loadJunction', async () => {
    const t = await makeApp({ file: tmpDbFile() });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const real = t.store.loadJunction.bind(t.store);
    let loads = 0;
    t.store.loadJunction = ((...a: Parameters<typeof real>) => (loads++, real(...a))) as typeof real;
    for (let i = 0; i < 10; i++) await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `m${i}`, direction: 'EAST' }));
    expect(loads).toBe(0);
  });

  it('memory and disk agree: after many mixed events a cold reload of the file equals the served snapshot', async () => {
    const file = tmpDbFile();
    const t = await makeApp({ file });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (let i = 0; i < 12; i++) await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `m${i}`, direction: i % 2 ? 'EAST' : 'NORTH' }));
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'm3', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
    await t.clock.advance(2600);
    const served = await snap(t);
    const onDisk = t.coordinator.view(t.store.loadJunction('A', { activeOnly: true })!);
    expect(onDisk).toEqual(served);
  });

  it('a tombstone is found on disk even though memory holds ACTIVE vehicles only (clear before arrive)', async () => {
    const t = await makeApp({ file: tmpDbFile() });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const clr = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'x', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }));
    expect(clr.body.status).toBe('CLEARED_BEFORE_ARRIVED_TOMBSTONED');
    expect((t.coordinator as any).states.get('A').vehicles.x).toBeUndefined(); // not held in memory
    const late = await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'x', sequence_no: 1, direction: 'NORTH' }));
    expect(late.body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    expect((await snap(t)).queues.NORTH).toBe(0);
  });

  it('an acknowledged write is already durable: a second connection sees it when the response returns', async () => {
    const file = tmpDbFile();
    const t = await makeApp({ file });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'd1', direction: 'NORTH' }));
    const Database = (await import('better-sqlite3')).default;
    const other = new Database(file, { readonly: true });
    expect(other.prepare("SELECT COUNT(*) AS n FROM junction_vehicles WHERE vehicle_id='d1'").get()).toEqual({ n: 1 });
    expect(other.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='VEHICLE_ARRIVED'").get()).toEqual({ n: 1 });
    other.close();
  });

  it('concurrent requests share commits: 40 simultaneous events need far fewer than 40 COMMITs', async () => {
    const t = await makeApp({ file: tmpDbFile() });
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const before = t.store.commitStats().commits;
    const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `g${i}`, direction: 'EAST' }))));
    expect(rs.every((r) => r.body.status === 'ENQUEUED')).toBe(true);
    expect(t.store.commitStats().commits - before).toBeLessThanOrEqual(3);
    expect((await snap(t)).queues.EAST).toBe(40);
    expect((await history(t, 'A', '&event_type=VEHICLE_ARRIVED')).length).toBe(40);
  });

  it('many arrivals during the all-red hold arm one ALL_RED_DONE timer, not one each, and green still comes at 2 s', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (let i = 0; i < 60; i++) await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `h${i}`, direction: 'NORTH' }));
    expect(t.clock.pendingTimers()).toBeLessThanOrEqual(4);
    await t.clock.advance(2000);
    await t.clock.advance(200);
    expect((await snap(t)).actualState).toBe('NS_GREEN');
  });

  it('counts events, duplicates and transitions in getStats()', async () => {
    resetStats();
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const e = ev({ vehicle_id: 's1', direction: 'NORTH' });
    await t.call('POST', '/api/telemetry/events', e);
    await t.call('POST', '/api/telemetry/events', e);
    await t.clock.advance(2200);
    const s = getStats();
    expect(s.eventsProcessed).toBe(2);
    expect(s.duplicates).toBe(1);
    expect(s.stateTransitions).toBeGreaterThanOrEqual(1);
    expect(s.commits).toBeGreaterThan(0);
    expect(s.mutexWaitMs.count).toBeGreaterThan(0);
    expect(Object.keys(s.mutexWaitMs.buckets)).toContain('inf');
    expect(getStats()).not.toBe(getStats()); // a fresh copy each call
  });
});
