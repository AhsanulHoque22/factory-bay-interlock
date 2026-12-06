// Pure helpers for the evaluation suite: no network, no DOM, so they are unit tested.
import type { HistoryItem, Snapshot } from '../api';

export type Status = 'PASS' | 'FAIL' | 'SKIP' | 'NEEDS_TOKEN' | 'INFO';
export interface Check {
  label: string;
  ok: boolean;
  /** A step that could not run (for example one operator token). Never counts as a failure. */
  skipped?: boolean;
  detail?: string;
}

/** FAIL if any real check failed, PASS if at least one passed, SKIP if every step was skipped. */
export function verdict(checks: Check[]): Status {
  const real = checks.filter((c) => !c.skipped);
  if (real.some((c) => !c.ok)) return 'FAIL';
  return real.length > 0 ? 'PASS' : 'SKIP';
}

/** Nearest-rank percentile (p in 0..100) of a list of numbers. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const isGreen = (c: string) => c === 'GREEN';
/** True when both the North/South axis and the East/West axis show GREEN in the same signal set. */
export const conflictingGreens = (sig: Snapshot['desiredSignals']): boolean =>
  (isGreen(sig.NORTH) || isGreen(sig.SOUTH)) && (isGreen(sig.EAST) || isGreen(sig.WEST));

export interface Segment {
  state: string;
  startAt: number;
  /** ms until the next different state began; null for the last (still running) segment. */
  durationMs: number | null;
}

/** Collapse audit rows (any order) into the sequence of actual states with how long each lasted. */
export function segmentsFromHistory(items: HistoryItem[]): Segment[] {
  const asc = items.slice().sort((a, b) => a.id - b.id);
  const out: Segment[] = [];
  for (const i of asc) {
    if (i.eventType !== 'STATE_CHANGED') continue;
    if (out.length > 0 && out[out.length - 1].state === i.actualState) continue;
    out.push({ state: i.actualState, startAt: i.createdAt, durationMs: null });
  }
  for (let k = 0; k + 1 < out.length; k++) out[k].durationMs = out[k + 1].startAt - out[k].startAt;
  return out;
}

export interface ClearanceReport {
  /** Each completed clearance found: a yellow, then all red, then the other axis green. */
  clearances: { yellowMs: number; allRedMs: number; from: string; to: string }[];
  /** Pairs of neighbouring states that jump from one green to the other axis without yellow and all red. */
  directGreenToGreen: number;
  /** A green that went straight to all red, skipping yellow. */
  greenSkippedYellow: number;
}

export function clearanceReport(segs: Segment[]): ClearanceReport {
  const r: ClearanceReport = { clearances: [], directGreenToGreen: 0, greenSkippedYellow: 0 };
  const green = (s: string) => s === 'NS_GREEN' || s === 'EW_GREEN';
  for (let k = 0; k + 1 < segs.length; k++) {
    const a = segs[k], b = segs[k + 1];
    if (green(a.state) && green(b.state) && a.state !== b.state) r.directGreenToGreen++;
    if (green(a.state) && b.state === 'ALL_RED') r.greenSkippedYellow++;
    const c = segs[k + 2];
    if (a.state.endsWith('_YELLOW') && b.state === 'ALL_RED' && c && green(c.state) && a.durationMs !== null && b.durationMs !== null) {
      r.clearances.push({ yellowMs: a.durationMs, allRedMs: b.durationMs, from: a.state, to: c.state });
    }
  }
  return r;
}

/** Rows that violate a filter, so a filter test can say how many rows leaked through. */
export const leaked = <T>(rows: T[], keep: (r: T) => boolean): number => rows.filter((r) => !keep(r)).length;

/** Pagination check: ids strictly descending, no repeats, and identical to the one-shot list. */
export function pagesMatch(whole: number[], pages: number[][]): { ok: boolean; reason: string } {
  const flat = pages.flat();
  if (new Set(flat).size !== flat.length) return { ok: false, reason: 'a row appeared on two pages' };
  for (let k = 1; k < flat.length; k++) if (flat[k] >= flat[k - 1]) return { ok: false, reason: 'rows are not newest first' };
  const n = Math.min(whole.length, flat.length);
  for (let k = 0; k < n; k++) if (whole[k] !== flat[k]) return { ok: false, reason: `row ${k + 1} differs from the one-shot list` };
  return { ok: flat.length >= whole.length, reason: flat.length >= whole.length ? 'identical' : 'pages ended early (gap)' };
}

export interface Summary {
  passed: number;
  failed: number;
  skipped: number;
  needsToken: number;
  scored: number;
  totalMs: number;
}
export function summarize(results: { status: Status; ms: number }[]): Summary {
  const count = (s: Status) => results.filter((r) => r.status === s).length;
  const info = count('INFO');
  return {
    passed: count('PASS'),
    failed: count('FAIL'),
    skipped: count('SKIP'),
    needsToken: count('NEEDS_TOKEN'),
    scored: results.length - info,
    totalMs: results.reduce((s, r) => s + r.ms, 0),
  };
}
