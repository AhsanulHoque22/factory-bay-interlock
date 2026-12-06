import { describe, expect, it } from 'vitest';
import type { ControllerReply } from '../../src/domain/types';
import { SimulatedController } from '../../src/infrastructure/controller';
import { FakeClock } from '../helpers/fakeClock';

function setup() {
  const clock = new FakeClock(0);
  const replies: Array<[string, ControllerReply, number]> = [];
  const c = new SimulatedController({ clock, onReply: (j, r) => replies.push([j, r, clock.nowMs()]) });
  return { clock, replies, c };
}

describe('SimulatedController', () => {
  it('defaults to AUTO_ACK 200ms and records plant state', async () => {
    const { clock, replies, c } = setup();
    expect(c.getBehavior('A')).toEqual({ behavior: 'AUTO_ACK', delayMs: 200 });
    expect(c.plantState('A')).toBe('ALL_RED');
    c.send('A', 'A-1-1', 'NS_GREEN');
    expect(c.plantState('A')).toBe('NS_GREEN');
    await clock.advance(199);
    expect(replies).toHaveLength(0);
    await clock.advance(1);
    expect(replies).toEqual([['A', { commandId: 'A-1-1', result: 'ACK', reportedState: 'NS_GREEN' }, 200]]);
  });

  it('ALWAYS_NACK replies NACK after delay', async () => {
    const { clock, replies, c } = setup();
    c.setBehavior('A', { behavior: 'ALWAYS_NACK', delayMs: 50 });
    c.send('A', 'x', 'EW_GREEN');
    await clock.advance(50);
    expect(replies[0]![1]).toEqual({ commandId: 'x', result: 'NACK' });
  });

  it('OFFLINE never replies and reports OFFLINE status', async () => {
    const { clock, replies, c } = setup();
    c.setBehavior('A', { behavior: 'OFFLINE' });
    c.send('A', 'x', 'NS_GREEN');
    await clock.advance(60_000);
    expect(replies).toHaveLength(0);
    expect(c.controllerStatus('A')).toBe('OFFLINE');
    c.setBehavior('A', { behavior: 'AUTO_ACK' });
    expect(c.controllerStatus('A')).toBe('ONLINE');
  });

  it('MANUAL_ACK never replies by itself', async () => {
    const { clock, replies, c } = setup();
    c.setBehavior('A', { behavior: 'MANUAL_ACK' });
    c.send('A', 'x', 'NS_GREEN');
    await clock.advance(60_000);
    expect(replies).toHaveLength(0);
  });

  it('SLOW_ACK defaults to 4000ms, later than the 3s watchdog', async () => {
    const { clock, replies, c } = setup();
    c.setBehavior('A', { behavior: 'SLOW_ACK' });
    expect(c.getBehavior('A').delayMs).toBe(4000);
    c.send('A', 'x', 'NS_GREEN');
    await clock.advance(3000);
    expect(replies).toHaveLength(0);
    await clock.advance(1000);
    expect(replies).toHaveLength(1);
    expect(replies[0]![1].result).toBe('ACK');
  });

  it('reportedStateOverride simulates divergence', async () => {
    const { clock, replies, c } = setup();
    c.setBehavior('A', { behavior: 'AUTO_ACK', reportedStateOverride: 'NS_GREEN' });
    c.send('A', 'x', 'ALL_RED');
    expect(c.plantState('A')).toBe('ALL_RED');
    await clock.advance(200);
    expect(replies[0]![1].reportedState).toBe('NS_GREEN');
  });

  it('junctions are independent', async () => {
    const { clock, replies, c } = setup();
    c.setBehavior('B', { behavior: 'OFFLINE' });
    c.send('A', 'a', 'NS_GREEN');
    c.send('B', 'b', 'EW_GREEN');
    await clock.advance(1000);
    expect(replies.map((r) => r[0])).toEqual(['A']);
    expect(c.plantState('B')).toBe('EW_GREEN');
  });

  it('dispose cancels pending reply timers and later sends are no-ops', async () => {
    const { clock, replies, c } = setup();
    c.send('A', 'x1', 'NS_GREEN');
    expect(clock.pendingTimers()).toBe(1);
    c.dispose();
    expect(clock.pendingTimers()).toBe(0);
    c.send('A', 'x2', 'NS_GREEN');
    expect(clock.pendingTimers()).toBe(0);
    await clock.advance(10_000);
    expect(replies).toEqual([]);
  });

  it('a delivered reply forgets its timer handle (no growth)', async () => {
    const { clock, c } = setup();
    for (let i = 0; i < 5; i++) c.send('A', `x${i}`, 'NS_GREEN');
    await clock.advance(1000);
    c.dispose();
    expect(clock.pendingTimers()).toBe(0);
  });
});
