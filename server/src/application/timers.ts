import type { Clock } from '../infrastructure/clock';

interface Armed {
  handle: unknown;
  due: number;
  dedupe?: string;
}

/** Per-junction timer registry on the injected Clock. Nothing here is persisted. */
export class TimerRegistry {
  private readonly byKey = new Map<string, Set<Armed>>();
  constructor(private readonly clock: Clock) {}

  /**
   * `dedupe` (e.g. `MIN_GREEN_EXPIRED:7`): at most one armed timer per (key, dedupe), the earliest due.
   * A later or equal request is dropped; an earlier one replaces the armed one. Safe for recheck timers
   * because firing re-evaluates and re-arms whatever is still needed.
   */
  arm(key: string, afterMs: number, fn: () => void, dedupe?: string): void {
    let set = this.byKey.get(key);
    if (!set) this.byKey.set(key, (set = new Set()));
    const due = this.clock.nowMs() + afterMs;
    if (dedupe !== undefined) {
      for (const t of set) {
        if (t.dedupe !== dedupe) continue;
        if (t.due <= due) return;
        this.clock.clearTimeout(t.handle);
        set.delete(t);
      }
    }
    const entry: Armed = { handle: undefined, due, ...(dedupe !== undefined ? { dedupe } : {}) };
    entry.handle = this.clock.setTimeout(() => {
      set.delete(entry);
      if (set.size === 0 && this.byKey.get(key) === set) this.byKey.delete(key);
      fn();
    }, afterMs);
    set.add(entry);
  }

  cancelAll(key: string): void {
    const set = this.byKey.get(key);
    if (!set) return;
    for (const t of set) this.clock.clearTimeout(t.handle);
    this.byKey.delete(key);
  }

  cancelEverything(): void {
    for (const key of [...this.byKey.keys()]) this.cancelAll(key);
  }

  /** Number of keys that still hold at least one timer (empty sets are deleted). */
  keyCount(): number {
    return this.byKey.size;
  }
}
