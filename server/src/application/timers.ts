import type { Clock } from '../infrastructure/clock';

/** Per-junction timer registry on the injected Clock. Nothing here is persisted. */
export class TimerRegistry {
  private readonly byKey = new Map<string, Set<unknown>>();
  constructor(private readonly clock: Clock) {}

  arm(key: string, afterMs: number, fn: () => void): void {
    let set = this.byKey.get(key);
    if (!set) this.byKey.set(key, (set = new Set()));
    const handle: unknown = this.clock.setTimeout(() => {
      set.delete(handle);
      fn();
    }, afterMs);
    set.add(handle);
  }

  cancelAll(key: string): void {
    const set = this.byKey.get(key);
    if (!set) return;
    for (const h of set) this.clock.clearTimeout(h);
    set.clear();
  }

  cancelEverything(): void {
    for (const key of this.byKey.keys()) this.cancelAll(key);
    this.byKey.clear();
  }

  count(key: string): number {
    return this.byKey.get(key)?.size ?? 0;
  }
}
