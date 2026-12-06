import { describe, expect, it } from 'vitest';
import { FakeClock } from '../helpers/fakeClock';

describe('FakeClock', () => {
  it('runs due timers in order, including ones scheduled by callbacks, flushing promises', async () => {
    const c = new FakeClock(0);
    const log: string[] = [];
    c.setTimeout(() => log.push('b@200'), 200);
    c.setTimeout(() => {
      log.push('a@100');
      c.setTimeout(() => log.push('c@150'), 50);
      void Promise.resolve().then(() => log.push('a-micro'));
    }, 100);
    c.setTimeout(() => log.push('late@1000'), 1000);
    await c.advance(300);
    expect(log).toEqual(['a@100', 'a-micro', 'c@150', 'b@200']);
    expect(c.nowMs()).toBe(300);
    await c.advance(700);
    expect(log.at(-1)).toBe('late@1000');
  });

  it('clearTimeout cancels and now is settable', async () => {
    const c = new FakeClock(5);
    let hit = false;
    const h = c.setTimeout(() => (hit = true), 10);
    c.clearTimeout(h);
    await c.advance(20);
    expect(hit).toBe(false);
    c.now = 99;
    expect(c.nowMs()).toBe(99);
  });
});
