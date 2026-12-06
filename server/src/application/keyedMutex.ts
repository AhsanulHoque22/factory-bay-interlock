/** Per-key FIFO promise-chain mutex. Never hold it across timers. */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();

  get size(): number {
    return this.tails.size;
  }

  runExclusive<T>(key: string, task: () => T | Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}
