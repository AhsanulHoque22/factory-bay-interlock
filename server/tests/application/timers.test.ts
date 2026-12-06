import { describe, expect, it } from 'vitest';
import { TimerRegistry } from '../../src/application/timers';
import { ev, makeApp } from '../helpers/app';
import { FakeClock } from '../helpers/fakeClock';

describe('TimerRegistry dedupe', () => {
  it('keeps the earliest timer per (key, dedupe key); an earlier one replaces a later one', async () => {
    const clock = new FakeClock(0);
    const reg = new TimerRegistry(clock);
    const fired: string[] = [];
    reg.arm('A', 1000, () => fired.push('late'), 'MIN_GREEN:1');
    reg.arm('A', 2000, () => fired.push('later'), 'MIN_GREEN:1'); // dropped
    reg.arm('A', 500, () => fired.push('early'), 'MIN_GREEN:1'); // replaces 'late'
    reg.arm('A', 700, () => fired.push('other-epoch'), 'MIN_GREEN:2');
    reg.arm('A', 900, () => fired.push('plain'));
    expect(clock.pendingTimers()).toBe(3);
    await clock.advance(5000);
    expect(fired).toEqual(['early', 'other-epoch', 'plain']);
    // fired entries are forgotten: the same dedupe key can be armed again
    reg.arm('A', 10, () => fired.push('again'), 'MIN_GREEN:1');
    await clock.advance(10);
    expect(fired.at(-1)).toBe('again');
  });

  it('cancelAll clears dedupe state and empties the key', async () => {
    const clock = new FakeClock(0);
    const reg = new TimerRegistry(clock);
    reg.arm('A', 1000, () => {}, 'k');
    reg.cancelAll('A');
    expect(clock.pendingTimers()).toBe(0);
    reg.arm('A', 1000, () => {}, 'k');
    expect(clock.pendingTimers()).toBe(1);
    reg.cancelAll('A');
    expect(reg.keyCount()).toBe(0);
  });
});

describe('recheck timers do not pile up', () => {
  it('200 EAST arrivals during NS green leave a handful of timers and East is still served', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'n1' }));
    await t.clock.advance(2500);
    expect((await t.call('GET', '/api/junctions/A')).body.actualState).toBe('NS_GREEN');
    for (let i = 0; i < 200; i++) await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: `e${i}`, direction: 'EAST' }));
    expect(t.clock.pendingTimers()).toBeLessThanOrEqual(5);
    await t.clock.advance(30_000);
    expect((await t.call('GET', '/api/junctions/A')).body.actualState).toBe('EW_GREEN');
  });
});
