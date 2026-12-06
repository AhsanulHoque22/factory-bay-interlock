/** Dev-only render counters, read from the browser console as window.__renders to check for wasted renders. */
export function countRender(name: string): void {
  if (!import.meta.env.DEV) return;
  const w = window as unknown as { __renders?: Record<string, number> };
  const counts = (w.__renders ??= {});
  counts[name] = (counts[name] ?? 0) + 1;
}
