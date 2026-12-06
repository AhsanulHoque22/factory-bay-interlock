// Pure measurement functions behind the live evaluation matrix and the guided-demo result cards.
// Snapshots feed `feedSample`, audit rows feed `auditStats`, the console's own calls feed `Tally`.
import type { Direction, HistoryItem, Snapshot } from './api';
import { type ClearanceReport, clearanceReport, conflictingGreens, percentile, segmentsFromHistory } from './evals/pure';

export type Badge = 'PASS' | 'FAIL' | 'WAITING';
export interface Row {
  id: string;
  criterion: string;
  measured: string;
  target: string;
  status: Badge;
}

const DIRS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const NS = new Set<Direction>(['NORTH', 'SOUTH']);
/** Scheduler rule: a side that has waited longer than this wins the next switch. */
export const STARVATION_CAP_MS = 60_000;
/** Safety steps that must still happen before that switch (10 s minimum green, 5 s yellow, 2 s all red). */
export const STARVATION_GRACE_MS = 17_000;
export const EMERGENCY_TARGET_MS = 15_000;
export const P95_TARGET_MS = 250;

const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

// ---- snapshot samples ----
export interface Acc {
  /** Server time of the first sample after the last reset. */
  startedAt: number | null;
  checked: number;
  violDesired: number;
  violActual: number;
  minQueue: number | null;
  redSince: Partial<Record<Direction, number>>;
  maxRed: Record<Direction, number>;
  waitObserved: boolean;
  em: Record<string, { done: boolean; blocked?: number }>;
  /** Server time of the previous sample. */
  lastT?: number;
  emResponses: number[];
  degradedSamples: number;
  degradedBadDesired: number;
}

export const newAcc = (): Acc => ({
  startedAt: null, checked: 0, violDesired: 0, violActual: 0, minQueue: null, redSince: {},
  maxRed: { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 }, waitObserved: false, em: {}, emResponses: [], degradedSamples: 0, degradedBadDesired: 0,
});

export function feedSample(a: Acc, s: Snapshot): Acc {
  const t = s.serverTime;
  const redSince = { ...a.redSince };
  const maxRed = { ...a.maxRed };
  let waitObserved = a.waitObserved;
  for (const d of DIRS) {
    if (s.queues[d] > 0 && s.actualSignals[d] !== 'GREEN') {
      redSince[d] ??= t;
      maxRed[d] = Math.max(maxRed[d], t - (redSince[d] as number));
      waitObserved = true;
    } else delete redSince[d];
  }
  const em: Acc['em'] = {};
  const emResponses = a.emResponses.slice();
  for (const v of s.activeVehicles) {
    if (v.vehicleType !== 'EMERGENCY') continue;
    const was = a.em[v.vehicleId];
    const green = s.actualSignals[v.direction] === 'GREEN';
    // Waiting for an OLDER emergency on the other side to cross is correct behaviour, so that time is not held against the junction.
    const behindOlder = !green && s.activeVehicles.some((o) => o.vehicleType === 'EMERGENCY' && o.arrivedAt < v.arrivedAt && NS.has(o.direction) !== NS.has(v.direction) && s.actualSignals[o.direction] === 'GREEN');
    const blocked = (was?.blocked ?? 0) + (behindOlder && a.lastT !== undefined ? Math.max(0, t - a.lastT) : 0);
    if (was?.done) em[v.vehicleId] = was;
    else if (green && was === undefined) em[v.vehicleId] = { done: true }; // first seen already green: served before we looked, so no honest response time
    else if (green) {
      em[v.vehicleId] = { done: true };
      emResponses.push(Math.max(0, t - v.arrivedAt - (was?.blocked ?? 0)));
    } else em[v.vehicleId] = { done: false, blocked };
  }
  const degraded = s.mode === 'DEGRADED';
  return {
    ...a,
    startedAt: a.startedAt ?? t,
    checked: a.checked + 1,
    violDesired: a.violDesired + (conflictingGreens(s.desiredSignals) ? 1 : 0),
    violActual: a.violActual + (conflictingGreens(s.actualSignals) ? 1 : 0),
    minQueue: Math.min(a.minQueue ?? Infinity, ...DIRS.map((d) => s.queues[d])),
    redSince, maxRed, waitObserved, em, emResponses, lastT: t,
    degradedSamples: a.degradedSamples + (degraded ? 1 : 0),
    degradedBadDesired: a.degradedBadDesired + (degraded && s.desiredState !== 'ALL_RED' ? 1 : 0),
  };
}

// ---- audit history ----
export interface Audit {
  arrived: number;
  served: number;
  tombstones: number;
  dupIgnored: number;
  staleIgnored: number;
  clearance: ClearanceReport;
  degradedEntered: number;
  recoveriesMs: number[];
  stillDegraded: boolean;
}

/** Statistics over the audit rows created at or after sinceMs (server time). */
export function auditStats(items: HistoryItem[], sinceMs: number): Audit {
  const rows = items.filter((i) => i.createdAt >= sinceMs).sort((a, b) => a.id - b.id);
  const count = (t: string) => rows.filter((r) => r.eventType === t).length;
  let enteredAt: number | null = null;
  let entered = 0;
  const recoveriesMs: number[] = [];
  for (const r of rows) {
    if (r.eventType === 'DEGRADED_ENTERED' && enteredAt === null) { enteredAt = r.createdAt; entered++; }
    else if (r.eventType === 'DEGRADED_CLEARED' && enteredAt !== null) { recoveriesMs.push(r.createdAt - enteredAt); enteredAt = null; }
  }
  return {
    arrived: count('VEHICLE_ARRIVED'), served: count('VEHICLE_CLEARED'), tombstones: count('CLEARED_BEFORE_ARRIVED_TOMBSTONED'),
    dupIgnored: count('DUPLICATE_IGNORED'), staleIgnored: count('STALE_OUT_OF_ORDER_IGNORED'),
    clearance: clearanceReport(segmentsFromHistory(rows)), degradedEntered: entered, recoveriesMs, stillDegraded: enteredAt !== null,
  };
}

// ---- the console's own calls ----
export interface Tally {
  dupSent: number;
  dupIgnored: number;
  staleSent: number;
  staleIgnored: number;
  latencies: number[];
  errors5xx: number;
}
export const newTally = (): Tally => ({ dupSent: 0, dupIgnored: 0, staleSent: 0, staleIgnored: 0, latencies: [], errors5xx: 0 });

export function tallyIdem(t: Tally, kind: 'duplicate' | 'stale', status: string): Tally {
  return kind === 'duplicate'
    ? { ...t, dupSent: t.dupSent + 1, dupIgnored: t.dupIgnored + (status === 'DUPLICATE_IGNORED' ? 1 : 0) }
    : { ...t, staleSent: t.staleSent + 1, staleIgnored: t.staleIgnored + (status === 'STALE_OUT_OF_ORDER_IGNORED' ? 1 : 0) };
}
/** status 0 means the request never reached the server, which counts as an error too. */
export function tallyCall(t: Tally, ms: number, status: number, max = 300): Tally {
  const latencies = t.latencies.length >= max ? [...t.latencies.slice(1), ms] : [...t.latencies, ms];
  return { ...t, latencies, errors5xx: t.errors5xx + (status >= 500 || status === 0 ? 1 : 0) };
}

// ---- rows ----
export interface RowInput {
  acc: Acc;
  audit: Audit | null;
  tally: Tally;
  /** Server ms since measuring started. */
  elapsedMs: number;
}

const badge = (waiting: boolean, ok: boolean): Badge => (waiting ? 'WAITING' : ok ? 'PASS' : 'FAIL');

export function matrixRows({ acc, audit, tally, elapsedMs }: RowInput): Row[] {
  const rows: Row[] = [];
  const viol = acc.violDesired + acc.violActual;
  rows.push({
    id: 'conflict', criterion: 'No conflicting greens',
    measured: `${acc.checked} samples checked, ${acc.violDesired} desired and ${acc.violActual} actual violations`,
    target: '0 violations', status: badge(acc.checked === 0, viol === 0),
  });

  const c = audit?.clearance;
  const y = c?.clearances.map((x) => x.yellowMs) ?? [];
  const r = c?.clearances.map((x) => x.allRedMs) ?? [];
  const seqBad = c ? (y.length > 0 && Math.min(...y) < 5000) || (r.length > 0 && Math.min(...r) < 2000) || c.directGreenToGreen > 0 || c.greenSkippedYellow > 0 : false;
  rows.push({
    id: 'sequence', criterion: 'Clearance sequence (green, yellow, all red)',
    measured: c && y.length > 0 ? `shortest yellow ${sec(Math.min(...y))}, shortest all red ${sec(Math.min(...r))}, ${c.directGreenToGreen} direct green to green` : 'no light change seen yet',
    target: 'yellow 5 s or more, all red 2 s or more, 0 direct green to green', status: badge(!c || (y.length === 0 && !seqBad), !seqBad),
  });

  rows.push({
    id: 'queue', criterion: 'Queue integrity',
    measured: acc.minQueue === null ? 'no data yet' : `lowest queue ${acc.minQueue}, ${audit?.tombstones ?? 0} tombstoned clears`,
    target: 'never below 0', status: badge(acc.minQueue === null, (acc.minQueue ?? 0) >= 0),
  });

  const sent = tally.dupSent + tally.staleSent;
  rows.push({
    id: 'idempotency', criterion: 'Idempotency (retries and late messages)',
    measured: sent === 0 ? 'use the duplicate and stale buttons in section 3' : `duplicates ${tally.dupIgnored} of ${tally.dupSent} ignored, stale ${tally.staleIgnored} of ${tally.staleSent} ignored`,
    target: 'every one ignored', status: badge(sent === 0, tally.dupIgnored === tally.dupSent && tally.staleIgnored === tally.staleSent),
  });

  const worst = Math.max(...DIRS.map((d) => acc.maxRed[d]));
  rows.push({
    id: 'fairness', criterion: 'Fairness (no approach starves)',
    measured: acc.waitObserved ? `longest time not green with vehicles waiting: ${DIRS.map((d) => `${d[0]} ${Math.round(acc.maxRed[d] / 1000)} s`).join(', ')}` : 'no waiting vehicles seen yet',
    target: `60 s cap plus 17 s of safety steps (${sec(STARVATION_CAP_MS + STARVATION_GRACE_MS)})`, status: badge(!acc.waitObserved, worst <= STARVATION_CAP_MS + STARVATION_GRACE_MS),
  });

  const served = audit?.served ?? 0;
  const arrived = audit?.arrived ?? 0;
  rows.push({
    id: 'throughput', criterion: 'Throughput',
    measured: arrived + served === 0 ? 'no vehicles yet' : `${arrived} arrived, ${served} served${elapsedMs >= 10_000 ? `, ${(served / (elapsedMs / 60_000)).toFixed(1)} per minute` : ''}`,
    target: 'vehicles are served while their light is green', status: served > 0 ? 'PASS' : 'WAITING',
  });

  const em = acc.emResponses;
  rows.push({
    id: 'emergency', criterion: 'Emergency response',
    measured: em.length === 0 ? 'no emergency seen yet' : `${em.length} served, slowest ${sec(Math.max(...em))} (about 1 s resolution; time behind an older emergency on the other side is not counted)`,
    target: `green within ${sec(EMERGENCY_TARGET_MS)}`, status: badge(em.length === 0, em.every((x) => x <= EMERGENCY_TARGET_MS)),
  });

  const entered = audit?.degradedEntered ?? 0;
  const rec = audit?.recoveriesMs ?? [];
  rows.push({
    id: 'failsafe', criterion: 'Fail-safe on controller fault',
    measured: entered === 0 ? 'no fault seen yet' : `DEGRADED entered ${entered} time${entered === 1 ? '' : 's'}, desired ALL_RED in ${acc.degradedSamples - acc.degradedBadDesired} of ${acc.degradedSamples} samples, ${rec.length > 0 ? `recovered in ${sec(rec[rec.length - 1])}` : audit?.stillDegraded ? 'not recovered yet' : 'no recovery seen'}`,
    target: 'desired goes ALL_RED, then recovers once fixed', status: badge(entered === 0 && acc.degradedSamples === 0, acc.degradedBadDesired === 0),
  });

  const lat = tally.latencies;
  rows.push({
    id: 'latency', criterion: 'Responsiveness (this console\'s requests)',
    measured: lat.length < 5 ? 'collecting' : `p50 ${percentile(lat, 50).toFixed(0)} ms, p95 ${percentile(lat, 95).toFixed(0)} ms, ${tally.errors5xx} server errors`,
    target: `p95 under ${P95_TARGET_MS} ms, 0 server errors`, status: badge(lat.length < 5, percentile(lat, 95) < P95_TARGET_MS && tally.errors5xx === 0),
  });
  return rows;
}

export const pick = (rows: Row[], ids: string[]): Row[] => ids.map((id) => rows.find((r) => r.id === id)).filter((r): r is Row => !!r);

// ---- stress test ----
export interface StressOutcome {
  name: string;
  status: number;
  code: string;
  eventId?: string;
}
/** Rows for the stress demo: no 5xx, exactly one first-time outcome per event id. */
export function stressRows(results: StressOutcome[]): Row[] {
  const five = results.filter((r) => r.status >= 500 || r.status === 0).length;
  const byId = new Map<string, string[]>();
  for (const r of results) if (r.eventId) byId.set(r.eventId, [...(byId.get(r.eventId) ?? []), r.code]);
  const bad = [...byId.values()].filter((codes) => codes.filter((c) => c !== 'DUPLICATE_IGNORED').length !== 1).length;
  return [
    { id: 'no5xx', criterion: 'No server errors', measured: `${results.length} requests, ${five} server errors`, target: '0', status: results.length === 0 ? 'WAITING' : five === 0 ? 'PASS' : 'FAIL' },
    { id: 'once', criterion: 'One first-time outcome per event id', measured: `${byId.size} event ids, ${bad} with the wrong count`, target: 'exactly 1 each', status: byId.size === 0 ? 'WAITING' : bad === 0 ? 'PASS' : 'FAIL' },
  ];
}
