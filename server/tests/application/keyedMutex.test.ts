import { describe, expect, it } from 'vitest';
import { KeyedMutex } from '../../src/application/keyedMutex';

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('KeyedMutex', () => {
  it('2000 jobs over 2 keys: exact counters, FIFO per key, errors isolated, map emptied', async () => {
    const m = new KeyedMutex();
    const counters: Record<string, number> = { a: 0, b: 0 };
    const order: Record<string, number[]> = { a: [], b: [] };
    const expected: Record<string, number> = { a: 0, b: 0 };
    const results: Promise<unknown>[] = [];
    let thrown = 0;
    let caught = 0;
    for (let i = 0; i < 2000; i++) {
      const key = i % 2 === 0 ? 'a' : 'b';
      const boom = i % 97 === 0;
      if (boom) thrown++;
      else expected[key]!++;
      results.push(
        m
          .runExclusive(key, async () => {
            const seen = counters[key]!;
            await tick();
            counters[key] = seen + 1; // lost update if two ran at once
            order[key]!.push(i);
            if (boom) {
              counters[key]!--;
              throw new Error('boom');
            }
          })
          .catch(() => {
            caught++;
          }),
      );
    }
    await Promise.all(results);
    expect(caught).toBe(thrown);
    expect(counters).toEqual(expected);
    for (const k of ['a', 'b']) expect(order[k]!).toEqual([...order[k]!].sort((x, y) => x - y));
    expect(m.size).toBe(0);
  });

  it('rejects only the failing caller and returns task values', async () => {
    const m = new KeyedMutex();
    const bad = m.runExclusive('k', () => Promise.reject(new Error('x')));
    const good = m.runExclusive('k', () => 42);
    await expect(bad).rejects.toThrow('x');
    await expect(good).resolves.toBe(42);
    expect(m.size).toBe(0);
  });

  it('different keys run in parallel', async () => {
    const m = new KeyedMutex();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let bStarted = false;
    const a = m.runExclusive('a', () => gate);
    const b = m.runExclusive('b', async () => {
      bStarted = true;
    });
    await b;
    expect(bStarted).toBe(true);
    release();
    await a;
  });
});
