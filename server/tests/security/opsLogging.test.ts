import { describe, expect, it } from 'vitest';
import { FakeClock } from '../helpers/fakeClock';
import { makeSecureApp } from './helpers';

/** Log and metric quality: operators must be able to see domain events and trust the numbers. */
const open = async () => {
  const clock = new FakeClock();
  const t = await makeSecureApp({ tokens: [] }, { clock });
  await t.call('POST', '/api/junctions', { payload: { id: 'A', name: 'Junction A' } });
  return { ...t, clock };
};
const arrive = (id: string, dir = 'NORTH') => ({
  event_id: id, event_type: 'VEHICLE_ARRIVED', vehicle_id: id, vehicle_type: 'TRUCK', sequence_no: 1, timestamp: 'x', junction_id: 'A', direction: dir,
});

describe('request logging', () => {
  it('does not log successful GET polls at info, but still logs writes and errors', async () => {
    const t = await open();
    const before = t.sink.records.length;
    for (let i = 0; i < 5; i++) await t.call('GET', '/api/junctions/A');
    await t.call('GET', '/api/junctions');
    const polled = t.sink.records.slice(before).filter((r) => r.level >= 30);
    expect(polled).toHaveLength(0);
    await t.call('POST', '/api/telemetry/events', { payload: arrive('x1') });
    await t.call('GET', '/api/junctions/NOPE');
    const msgs = t.sink.records.slice(before).filter((r) => r.res);
    expect(msgs.map((r) => r.res.statusCode).sort()).toEqual([200, 404]);
    expect(msgs.every((r) => r.reqId && typeof r.responseTime === 'number')).toBe(true);
    await t.app.close();
  });

  it('logs one line per logged request, not two', async () => {
    const t = await open();
    const before = t.sink.records.length;
    await t.call('POST', '/api/telemetry/events', { payload: arrive('x2') });
    const lines = t.sink.records.slice(before).filter((r) => r.reqId);
    expect(lines.filter((r) => r.msg === 'incoming request')).toHaveLength(0);
    expect(lines.filter((r) => r.msg === 'request completed')).toHaveLength(1);
    await t.app.close();
  });
});

describe('domain events reach the log', () => {
  it('logs a WARN with the junction id and reason when a junction enters DEGRADED', async () => {
    const t = await open();
    await t.call('PUT', '/api/junctions/A/controller', { payload: { behavior: 'ALWAYS_NACK' } });
    await t.call('POST', '/api/telemetry/events', { payload: arrive('n1') });
    await t.clock.advance(2500);
    const warn = t.sink.records.filter((r) => r.level === 40 && r.junctionId === 'A' && /DEGRADED/.test(r.msg));
    expect(warn.length).toBeGreaterThanOrEqual(1);
    expect(warn[0].reason).toBe('NACK');
    await t.app.close();
  });

  it('logs signal changes at info and never logs raw telemetry events', async () => {
    const t = await open();
    await t.call('POST', '/api/telemetry/events', { payload: arrive('t1') });
    await t.clock.advance(2500);
    const info = t.sink.records.filter((r) => r.level === 30 && r.junctionId === 'A');
    expect(info.some((r) => /signal/i.test(r.msg) && r.to === 'NS_GREEN')).toBe(true);
    expect(t.sink.records.some((r) => r.eventType === 'VEHICLE_ARRIVED')).toBe(false);
    await t.app.close();
  });
});

describe('metrics', () => {
  it('event loop lag is not inflated by the sampler resolution (idle server reads near zero)', async () => {
    const t = await open();
    await new Promise((r) => setTimeout(r, 120));
    const text = String((await t.call('GET', '/api/metrics')).raw);
    const mean = Number(/^bay_eventloop_lag_mean_seconds (\S+)/m.exec(text)?.[1]);
    expect(mean).toBeGreaterThanOrEqual(0);
    expect(mean).toBeLessThan(0.01);
    await t.app.close();
  });

  it('exports a current-mode gauge per junction so a stuck DEGRADED junction can be alerted on', async () => {
    const t = await open();
    const get = async () => String((await t.call('GET', '/api/metrics')).raw);
    let text = await get();
    expect(text).toMatch(/^bay_junctions_by_mode\{key="DEGRADED"\} 0$/m);
    expect(text).toMatch(/^bay_junctions_by_mode\{key="AUTOMATIC"\} 1$/m);
    await t.call('PUT', '/api/junctions/A/controller', { payload: { behavior: 'ALWAYS_NACK' } });
    await t.call('POST', '/api/telemetry/events', { payload: arrive('m1') });
    await t.clock.advance(2500);
    text = await get();
    expect(text).toMatch(/^bay_junctions_by_mode\{key="DEGRADED"\} 1$/m);
    expect(text).toMatch(/^bay_junctions_by_mode\{key="AUTOMATIC"\} 0$/m);
    await t.app.close();
  });
});
