import { isGreen, isYellow, phaseOfSignal } from './signals';
import {
  OTHER_PHASE,
  PHASE_OF,
  type Config,
  type JunctionState,
  type Phase,
  type TimerKind,
  type VehicleRecord,
} from './types';

const PHASES: readonly Phase[] = ['NS', 'EW'];

/** Phase whose lamp is currently green on the real signals, or null. */
export function greenPhaseOf(state: Pick<JunctionState, 'actual'>): Phase | null {
  return isGreen(state.actual) ? phaseOfSignal(state.actual) : null;
}

export function activeIn(state: Pick<JunctionState, 'vehicles'>, phase: Phase): VehicleRecord[] {
  return Object.values(state.vehicles).filter((v) => v.status === 'ACTIVE' && v.direction && PHASE_OF[v.direction] === phase);
}
const scorable = (vs: VehicleRecord[]) => vs.filter((v) => v.vehicleType !== 'EMERGENCY');

/** True when the phase's lamps are not red, so its queue is not "waiting". */
function isMoving(state: Pick<JunctionState, 'actual'>, phase: Phase): boolean {
  return phaseOfSignal(state.actual) === phase && (isGreen(state.actual) || isYellow(state.actual));
}

/** Red-anchored wait: max(0, now - max(arrivedAt, redSince[phase])). Zero while the phase is not red. */
export function waitMs(state: JunctionState, v: VehicleRecord, phase: Phase, nowMs: number): number {
  if (isMoving(state, phase)) return 0;
  return Math.max(0, nowMs - Math.max(v.arrivedAt, state.redSince[phase]));
}

export function maxWaitMs(state: JunctionState, phase: Phase, nowMs: number): number {
  let m = 0;
  for (const v of scorable(activeIn(state, phase))) m = Math.max(m, waitMs(state, v, phase, nowMs));
  return m;
}

/** score(P) = sum over waiting vehicles of (W_COUNT + W_TYPE[type]) + W_WAIT_PER_SEC * maxWaitSec + HYSTERESIS if P is the current green. */
export function phaseScore(state: JunctionState, phase: Phase, nowMs: number, cfg: Config, withHysteresis = true): number {
  let s = 0;
  for (const v of scorable(activeIn(state, phase))) {
    const type = v.vehicleType as Exclude<typeof v.vehicleType, 'EMERGENCY'>;
    s += cfg.W_COUNT + cfg.W_TYPE[type];
  }
  s += cfg.W_WAIT_PER_SEC * (maxWaitMs(state, phase, nowMs) / 1000);
  if (withHysteresis && greenPhaseOf(state) === phase) s += cfg.HYSTERESIS;
  return s;
}

export function scoreBreakdown(state: JunctionState, nowMs: number, cfg: Config): Record<Phase, { score: number; maxWaitSec: number }> {
  const one = (p: Phase) => ({
    score: Math.round(phaseScore(state, p, nowMs, cfg) * 100) / 100,
    maxWaitSec: Math.floor(maxWaitMs(state, p, nowMs) / 1000),
  });
  return { NS: one('NS'), EW: one('EW') };
}

/** Phases that currently hold at least one ACTIVE emergency vehicle. */
export function emergencyPhases(state: Pick<JunctionState, 'vehicles'>): Phase[] {
  return PHASES.filter((p) => activeIn(state, p).some((v) => v.vehicleType === 'EMERGENCY'));
}
export const hasActiveEmergency = (state: Pick<JunctionState, 'vehicles'>) => emergencyPhases(state).length > 0;

/**
 * Emergency target: the phase holding the oldest active emergency; on a tie the phase already
 * green or yellow, then more emergency vehicles, then NS.
 */
export function pickEmergencyPhase(state: JunctionState): Phase | null {
  const ps = emergencyPhases(state);
  if (ps.length === 0) return null;
  if (ps.length === 1) return ps[0] as Phase;
  const cur = phaseOfSignal(state.actual);
  const info = (p: Phase) => {
    const es = activeIn(state, p).filter((v) => v.vehicleType === 'EMERGENCY');
    return { p, first: Math.min(...es.map((v) => v.arrivedAt)), n: es.length };
  };
  const [a, b] = ps.map(info) as [ReturnType<typeof info>, ReturnType<typeof info>];
  // Oldest emergency first, across both sides. A stream of newer emergencies on the green side
  // cannot hold it once the other side has an older one waiting (it would wait until the 120 s expiry).
  if (a.first !== b.first) return a.first < b.first ? a.p : b.p;
  if (cur && ps.includes(cur)) return cur; // same age: keep what is already green or yellow
  if (a.n !== b.n) return a.n > b.n ? a.p : b.p;
  return 'NS';
}

/** Choose a phase from ALL_RED in AUTOMATIC mode. No hysteresis: nothing is green. */
export function pickFromAllRed(state: JunctionState, nowMs: number, cfg: Config): Phase | null {
  const demand = PHASES.filter((p) => scorable(activeIn(state, p)).length > 0);
  if (demand.length === 0) return null;
  if (demand.length === 1) return demand[0] as Phase;
  const w = { NS: maxWaitMs(state, 'NS', nowMs), EW: maxWaitMs(state, 'EW', nowMs) };
  const sc = { NS: phaseScore(state, 'NS', nowMs, cfg, false), EW: phaseScore(state, 'EW', nowMs, cfg, false) };
  const over = PHASES.filter((p) => w[p] > cfg.MAX_RED_WAIT_MS);
  const pool = over.length > 0 ? over : PHASES;
  if (pool.length === 1) return pool[0] as Phase;
  if (over.length === 2 && w.NS !== w.EW) return w.NS > w.EW ? 'NS' : 'EW';
  if (sc.NS !== sc.EW) return sc.NS > sc.EW ? 'NS' : 'EW';
  return 'NS';
}

export interface AutoDecision {
  /** Phase that should be green next, or null to hold the current green. */
  want: Phase | null;
  /** When holding with demand blocked, when to look again. */
  recheck: { timer: TimerKind; afterMs: number } | null;
}

/**
 * AUTOMATIC decision from a stable GREEN. Every blocked switch returns a
 * recheck so liveness never depends on another telemetry event (F5).
 */
export function decideFromGreen(state: JunctionState, nowMs: number, cfg: Config): AutoDecision {
  const g = greenPhaseOf(state);
  if (!g) return { want: null, recheck: null };
  const o = OTHER_PHASE[g];
  const demandO = scorable(activeIn(state, o));
  if (demandO.length === 0) return { want: null, recheck: null };
  const demandG = scorable(activeIn(state, g));
  if (demandG.length === 0) return { want: o, recheck: null }; // empty green side: switch now
  const elapsed = state.greenStartedAt === null ? cfg.MIN_GREEN_MS : Math.max(0, nowMs - state.greenStartedAt);
  if (elapsed < cfg.MIN_GREEN_MS) {
    return { want: null, recheck: { timer: 'MIN_GREEN_EXPIRED', afterMs: cfg.MIN_GREEN_MS - elapsed } };
  }
  const waitO = maxWaitMs(state, o, nowMs);
  if (waitO > cfg.MAX_RED_WAIT_MS) return { want: o, recheck: null };
  const sO = phaseScore(state, o, nowMs, cfg, false);
  const sG = phaseScore(state, g, nowMs, cfg, true);
  if (sO > sG) return { want: o, recheck: null };
  let after = cfg.MAX_RED_WAIT_MS - waitO + 1;
  const ratePerMs = cfg.W_WAIT_PER_SEC / 1000; // only the longest wait scores, so the rate does not scale with the queue
  if (ratePerMs > 0) after = Math.min(after, Math.floor((sG - sO) / ratePerMs) + 1);
  return { want: null, recheck: { timer: 'STARVATION_CHECK', afterMs: Math.max(1, after) } };
}

/**
 * Guard for issuing GREEN: confirmed actual ALL_RED (desired agrees), the hold
 * has elapsed, no command in flight, and the mode allows this phase.
 */
export function canIssueGreen(state: JunctionState, phase: Phase, nowMs: number, cfg: Config): boolean {
  if (state.actual !== 'ALL_RED' || state.desired !== 'ALL_RED') return false;
  if (state.pending !== null) return false;
  if (state.allRedSince === null || nowMs - state.allRedSince < cfg.ALL_RED_MS) return false;
  if (state.mode === 'DEGRADED') return false;
  if (state.mode === 'MANUAL' && state.manual && state.manual.phase !== phase) return false;
  return true;
}
