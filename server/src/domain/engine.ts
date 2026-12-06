import { assertSafe, greenOf, isAllowedTransition, isGreen, isSignalState, isYellow, phaseOfSignal, yellowOf } from './signals';
import {
  canIssueGreen,
  decideFromGreen,
  hasActiveEmergency,
  pickEmergencyPhase,
  pickFromAllRed,
} from './scheduler';
import { applyTelemetry } from './telemetry';
import {
  DEFAULT_CONFIG,
  type Config,
  type ControllerReply,
  type DegradedReason,
  type Direction,
  type Effect,
  type EngineInput,
  type EngineResult,
  type JunctionState,
  type OperatorCommand,
  type Outcome,
  type OutcomeCode,
  type Phase,
  copyVehicles,
  newVehicleMap,
  type SignalState,
  type CommandPurpose,
  type TimerKind,
} from './types';

/** A brand-new junction: safe ALL_RED, AUTOMATIC, ONLINE. The all-red hold counts from creation. */
export function createJunctionState(id: string, name: string, nowMs: number): JunctionState {
  return {
    id,
    name,
    mode: 'AUTOMATIC',
    degradedReason: null,
    controllerStatus: 'ONLINE',
    desired: 'ALL_RED',
    actual: 'ALL_RED',
    actualSince: nowMs,
    targetPhase: null,
    epoch: 0,
    cmdSeq: 0,
    pending: null,
    stateSince: nowMs,
    greenStartedAt: null,
    redSince: { NS: nowMs, EW: nowMs },
    allRedSince: nowMs,
    manual: null,
    recoveryCause: null,
    vehicles: newVehicleMap(),
    updatedAt: nowMs,
  };
}

interface Ctx {
  st: JunctionState; // mutable draft, never the caller's object
  now: number;
  cfg: Config;
  fx: Effect[];
}

const out = (code: OutcomeCode, detail?: string): Outcome => (detail ? { code, detail } : { code });

function audit(c: Ctx, eventType: string, direction: Direction | null, details: Record<string, unknown> = {}) {
  c.fx.push({ kind: 'AUDIT', eventType, direction, details });
}
function schedule(c: Ctx, timer: TimerKind, afterMs: number) {
  c.fx.push({ kind: 'SCHEDULE', timer, afterMs: Math.max(0, Math.ceil(afterMs)), epoch: c.st.epoch });
}

/** A real desired-state change: new epoch, old timers die, standing timers are re-armed. */
function bumpEpoch(c: Ctx) {
  c.st.epoch += 1;
  c.fx.push({ kind: 'CANCEL_TIMERS' });
  if (c.st.manual) schedule(c, 'LEASE_EXPIRED', c.st.manual.expiresAt - c.now);
}

/** Set desired, store the pending command, emit SEND and the ACK watchdog. */
function issue(c: Ctx, state: SignalState, purpose: CommandPurpose, newEpoch: boolean) {
  const st = c.st;
  if (purpose === 'TRANSITION' && !isAllowedTransition(st.desired, state)) {
    throw new Error(`UNSAFE: illegal transition ${st.desired} -> ${state}`);
  }
  if (newEpoch) bumpEpoch(c);
  if (st.desired !== state || newEpoch) st.stateSince = c.now;
  st.desired = state;
  st.cmdSeq += 1;
  const commandId = `${st.id}-${st.epoch}-${st.cmdSeq}`;
  st.pending = { commandId, state, sentAt: c.now, purpose };
  c.fx.push({ kind: 'SEND', commandId, state, purpose });
  schedule(c, 'ACK_TIMEOUT', c.cfg.ACK_TIMEOUT_MS);
  audit(c, 'COMMAND_SENT', null, { commandId, state, purpose, epoch: st.epoch });
}

/** Record what the controller really shows, keeping the red/green anchors consistent. */
function setActual(c: Ctx, s: SignalState) {
  const st = c.st;
  const prev = st.actual;
  if (prev === s) {
    st.actualSince = c.now;
    if (s === 'ALL_RED') st.allRedSince = c.now; // a fresh ACK restarts the hold
    return;
  }
  st.actual = s;
  st.actualSince = c.now;
  if (s === 'ALL_RED') {
    const p = phaseOfSignal(prev);
    if (p) st.redSince = { ...st.redSince, [p]: c.now };
    st.allRedSince = c.now;
    st.greenStartedAt = null;
  } else {
    st.allRedSince = null;
    st.greenStartedAt = isGreen(s) ? c.now : null;
  }
  audit(c, 'STATE_CHANGED', null, { from: prev, to: s });
}

function enterDegraded(c: Ctx, reason: DegradedReason, details: Record<string, unknown> = {}) {
  const st = c.st;
  const was = st.mode === 'DEGRADED';
  if (st.manual) {
    audit(c, 'MANUAL_EXPIRED', null, { reason: 'DEGRADED', operatorId: st.manual.operatorId, phase: st.manual.phase });
    st.manual = null;
  }
  st.mode = 'DEGRADED';
  st.degradedReason = reason;
  st.recoveryCause = null;
  st.targetPhase = null;
  st.controllerStatus = reason === 'OFFLINE' || reason === 'ACK_TIMEOUT' ? 'OFFLINE' : 'DEGRADED';
  audit(c, 'DEGRADED_ENTERED', null, { reason, alreadyDegraded: was, ...details });
  issue(c, 'ALL_RED', 'FAILSAFE', true);
  schedule(c, 'FAILSAFE_RETRY', c.cfg.FAILSAFE_RETRY_MS);
}

// Scheduler glue: runs only from a stable GREEN or ALL_RED with no pending ACK.

function syncEmergency(c: Ctx) {
  const st = c.st;
  const em = hasActiveEmergency(st);
  if (em && st.mode !== 'EMERGENCY') {
    if (st.manual) {
      audit(c, 'MANUAL_PREEMPTED_BY_EMERGENCY', null, { operatorId: st.manual.operatorId, phase: st.manual.phase });
      st.manual = null;
    }
    st.mode = 'EMERGENCY';
    const phase = pickEmergencyPhase(st);
    const dir = Object.values(st.vehicles).find((v) => v.status === 'ACTIVE' && v.vehicleType === 'EMERGENCY')?.direction ?? null;
    audit(c, 'EMERGENCY_PREEMPTION', dir, { phase });
  } else if (!em && st.mode === 'EMERGENCY') {
    st.mode = 'AUTOMATIC';
    audit(c, 'RETURN_TO_AUTOMATIC', null, { reason: 'EMERGENCY_CLEARED' });
  }
}

/** While a clearance is running, an emergency or manual lease may still retarget until ALL_RED begins. */
function retarget(c: Ctx) {
  const st = c.st;
  if (!isYellow(st.desired)) return; // target is frozen once ALL_RED begins
  let want: Phase | null = null;
  if (st.mode === 'EMERGENCY') want = pickEmergencyPhase(st);
  else if (st.mode === 'MANUAL' && st.manual) want = st.manual.phase;
  if (want && st.targetPhase !== want) st.targetPhase = want;
}

/**
 * ACTIVE emergencies older than MAX_EMERGENCY_MS stop counting: the vehicle stays as a normal TRUCK-weight
 * vehicle, so a lost CLEARED cannot hold a side forever.
 */
function expireEmergencies(c: Ctx) {
  const st = c.st;
  let copied = false;
  for (const v of Object.values(st.vehicles)) {
    if (v.status !== 'ACTIVE' || v.vehicleType !== 'EMERGENCY' || c.now - v.arrivedAt < c.cfg.MAX_EMERGENCY_MS) continue;
    if (!copied) {
      st.vehicles = copyVehicles(st.vehicles);
      copied = true;
    }
    st.vehicles[v.vehicleId] = { ...v, vehicleType: 'TRUCK' };
    audit(c, 'EMERGENCY_EXPIRED', v.direction, { vehicleId: v.vehicleId, afterMs: c.now - v.arrivedAt });
  }
}

/** Re-evaluate at the earliest expiry so it happens without another event (STARVATION_CHECK just re-runs settle). */
function armEmergencyExpiry(c: Ctx) {
  if (c.st.mode === 'DEGRADED') return; // settle does nothing while DEGRADED; the recovery settle expires them
  let first = Infinity;
  for (const v of Object.values(c.st.vehicles)) {
    if (v.status === 'ACTIVE' && v.vehicleType === 'EMERGENCY') first = Math.min(first, v.arrivedAt + c.cfg.MAX_EMERGENCY_MS);
  }
  if (first !== Infinity) schedule(c, 'STARVATION_CHECK', Math.max(1, first - c.now));
}

function settle(c: Ctx) {
  settleInner(c);
  armEmergencyExpiry(c);
}

function settleInner(c: Ctx) {
  const st = c.st;
  if (st.mode === 'DEGRADED') return;
  expireEmergencies(c);
  syncEmergency(c);
  const stable = st.pending === null && st.desired === st.actual && (isGreen(st.actual) || st.actual === 'ALL_RED');
  if (!stable) return retarget(c);
  if (st.actual === 'ALL_RED') settleAllRed(c);
  else settleGreen(c);
}

function settleGreen(c: Ctx) {
  const st = c.st;
  const g = phaseOfSignal(st.actual) as Phase;
  let want: Phase | null = null;
  if (st.mode === 'EMERGENCY') want = pickEmergencyPhase(st);
  else if (st.mode === 'MANUAL' && st.manual) want = st.manual.phase;
  else {
    const d = decideFromGreen(st, c.now, c.cfg);
    want = d.want;
    if (d.recheck) schedule(c, d.recheck.timer, d.recheck.afterMs);
  }
  if (want && want !== g) {
    issue(c, yellowOf(g), 'TRANSITION', true);
    st.targetPhase = want;
    st.greenStartedAt = null;
  }
}

function settleAllRed(c: Ctx) {
  const st = c.st;
  let want: Phase | null;
  let idlePick = false;
  if (st.mode === 'MANUAL' && st.manual) want = st.manual.phase;
  else if (st.mode === 'EMERGENCY') want = pickEmergencyPhase(st); // green is not issued yet, so an emergency may still retarget
  else if (st.targetPhase) want = st.targetPhase; // frozen once ALL_RED began
  else {
    want = pickFromAllRed(st, c.now, c.cfg);
    idlePick = true;
  }
  if (!want) {
    st.targetPhase = null;
    return;
  }
  // An idle pick is not frozen: until green is issued a heavier arrival may still win. Only a clearance target is sticky.
  st.targetPhase = idlePick ? null : want;
  if (st.allRedSince === null) st.allRedSince = c.now; // legacy row: be conservative
  if (!canIssueGreen(st, want, c.now, c.cfg)) {
    const remaining = c.cfg.ALL_RED_MS - (c.now - st.allRedSince);
    if (remaining > 0) schedule(c, 'ALL_RED_DONE', remaining);
    return;
  }
  issue(c, greenOf(want), 'TRANSITION', true);
}

// Inputs

function classifyIgnoredAck(st: JunctionState, commandId: string): OutcomeCode {
  const m = /^(.*)-(\d+)-(\d+)$/.exec(commandId);
  if (m && m[1] === st.id && Number(m[3]) <= st.cmdSeq) return 'ACK_IGNORED_STALE';
  return 'ACK_IGNORED_UNKNOWN_COMMAND';
}

/** Ignored replies (outcome code ACK_IGNORED_* or INVALID) must not change state; see IGNORED. */
const IGNORED: ReadonlySet<OutcomeCode> = new Set(['ACK_IGNORED_STALE', 'ACK_IGNORED_UNKNOWN_COMMAND', 'INVALID']);

function handleAck(c: Ctx, reply: ControllerReply): Outcome {
  const st = c.st;
  const pend = st.pending;
  if (!pend || reply.commandId !== pend.commandId) {
    const code = classifyIgnoredAck(st, reply.commandId);
    audit(c, 'ACK_IGNORED', null, { commandId: reply.commandId, result: reply.result, reason: code });
    return out(code);
  }
  const quiet = pend.purpose === 'FAILSAFE';
  if (reply.result !== 'ACK') {
    const reason: DegradedReason = reply.result === 'NACK' ? 'NACK' : 'OFFLINE';
    audit(c, reply.result === 'NACK' ? 'NACK' : 'CONTROLLER_OFFLINE', null, { commandId: pend.commandId, purpose: pend.purpose });
    if (quiet) {
      st.controllerStatus = reason === 'NACK' ? 'DEGRADED' : 'OFFLINE';
      return out('ACK_APPLIED', 'failsafe command refused, staying DEGRADED');
    }
    enterDegraded(c, reason, { commandId: pend.commandId });
    return out('ACK_APPLIED', `${reply.result} -> DEGRADED`);
  }
  const reported = reply.reportedState;
  if (reported === undefined || !isSignalState(reported)) {
    audit(c, 'ACK_IGNORED', null, { commandId: reply.commandId, result: reply.result, reason: 'MISSING_OR_INVALID_REPORTED_STATE' });
    return out('INVALID', 'ACK needs a valid reportedState');
  }
  if (reported !== pend.state) {
    setActual(c, reported); // record what the controller really shows
    if (quiet) {
      st.controllerStatus = 'DEGRADED';
      return out('ACK_APPLIED', 'failsafe reply diverges, staying DEGRADED');
    }
    enterDegraded(c, 'DIVERGENCE', { commandId: pend.commandId, commanded: pend.state, reported });
    return out('ACK_APPLIED', 'reported state diverges -> DEGRADED');
  }
  // Good ACK.
  audit(c, 'ACK_APPLIED', null, { commandId: pend.commandId, state: pend.state, purpose: pend.purpose });
  st.pending = null;
  st.controllerStatus = 'ONLINE';
  setActual(c, pend.state);
  if (pend.purpose === 'RECOVERY') {
    schedule(c, 'ALL_RED_DONE', c.cfg.ALL_RED_MS);
  } else if (pend.purpose === 'TRANSITION') {
    if (isYellow(pend.state)) schedule(c, 'YELLOW_DONE', c.cfg.YELLOW_MS);
    else if (isGreen(pend.state)) st.targetPhase = null;
  }
  settle(c);
  return out('ACK_APPLIED');
}

function handleOperator(c: Ctx, cmd: OperatorCommand): Outcome {
  const st = c.st;
  if (cmd.command === 'RETURN_TO_AUTOMATIC') {
    if (st.mode === 'DEGRADED') {
      if (st.degradedReason === 'RECOVERY') return out('NOOP', 'recovery already in progress');
      if (st.controllerStatus !== 'ONLINE') {
        audit(c, 'MANUAL_REJECTED', null, { command: cmd.command, reason: 'CONTROLLER_FAULT', degradedReason: st.degradedReason });
        return out('REJECTED_CONTROLLER_FAULT', `controller still faulty (${st.degradedReason})`);
      }
      st.degradedReason = 'RECOVERY';
      st.recoveryCause = 'OPERATOR';
      st.targetPhase = null;
      audit(c, 'RETURN_TO_AUTOMATIC', null, { from: 'DEGRADED', operatorId: cmd.operatorId ?? null });
      issue(c, 'ALL_RED', 'RECOVERY', true);
      return out('ACCEPTED', 'recovery started');
    }
    if (st.mode === 'MANUAL') {
      audit(c, 'RETURN_TO_AUTOMATIC', null, { from: 'MANUAL', operatorId: cmd.operatorId ?? null });
      st.manual = null;
      st.mode = 'AUTOMATIC';
      settle(c);
      return out('ACCEPTED');
    }
    return out('NOOP', 'already automatic');
  }

  // MANUAL_GREEN_REQUEST
  const op = cmd.operatorId ?? null;
  if (cmd.phase !== 'NS' && cmd.phase !== 'EW') return out('INVALID', 'phase must be NS or EW');
  const ttl = cmd.ttlMs ?? c.cfg.MANUAL_TTL_DEFAULT_MS;
  if (!Number.isFinite(ttl) || ttl <= 0) return out('INVALID', 'ttl must be positive');
  const reject = (code: OutcomeCode, reason: string): Outcome => {
    audit(c, 'MANUAL_REJECTED', null, { phase: cmd.phase, operatorId: op, reason });
    return out(code, reason);
  };
  if (st.mode === 'DEGRADED') return reject('REJECTED_DEGRADED', 'junction is DEGRADED');
  if (st.mode === 'EMERGENCY') return reject('REJECTED_EMERGENCY_ACTIVE', 'an emergency vehicle is active');
  if (st.manual && st.manual.expiresAt > c.now && st.manual.operatorId !== op) {
    return reject('REJECTED_LEASE_HELD', `lease held by ${st.manual.operatorId ?? 'anonymous'}`);
  }
  const ttlMs = Math.min(ttl, c.cfg.MANUAL_TTL_MAX_MS);
  const extended = st.manual !== null;
  st.manual = { phase: cmd.phase, operatorId: op, expiresAt: c.now + ttlMs };
  st.mode = 'MANUAL';
  audit(c, 'MANUAL_GRANTED', null, { phase: cmd.phase, operatorId: op, ttlMs, extended });
  const e0 = st.epoch;
  settle(c);
  if (st.epoch === e0) schedule(c, 'LEASE_EXPIRED', ttlMs); // a bump already re-armed it
  return out('ACCEPTED');
}

/** Returns false when the timer did nothing (state stays untouched). */
function handleTimer(c: Ctx, timer: TimerKind): boolean {
  const st = c.st;
  switch (timer) {
    case 'MIN_GREEN_EXPIRED':
    case 'STARVATION_CHECK':
      settle(c);
      return c.fx.length > 0;
    case 'YELLOW_DONE':
      if (
        st.mode !== 'DEGRADED' && st.pending === null && isYellow(st.actual) && st.desired === st.actual &&
        c.now - (st.actualSince ?? 0) >= c.cfg.YELLOW_MS // a spurious early timer never truncates the yellow
      ) {
        issue(c, 'ALL_RED', 'TRANSITION', true);
        return true;
      }
      // Fired early (timer jitter): stay a NOOP but re-arm for what is left of the yellow.
      if (st.mode !== 'DEGRADED' && st.pending === null && isYellow(st.actual) && st.desired === st.actual) {
        schedule(c, 'YELLOW_DONE', Math.max(1, c.cfg.YELLOW_MS - (c.now - (st.actualSince ?? 0))));
      }
      return false;
    case 'ALL_RED_DONE': {
      if (st.mode === 'DEGRADED') {
        const ready =
          st.degradedReason === 'RECOVERY' && st.pending === null && st.actual === 'ALL_RED' && st.desired === 'ALL_RED' &&
          st.allRedSince !== null && c.now - st.allRedSince >= c.cfg.ALL_RED_MS;
        if (!ready) return false;
        const cause = st.recoveryCause ?? 'BOOT';
        st.mode = 'AUTOMATIC';
        st.degradedReason = null;
        st.recoveryCause = null;
        audit(c, 'DEGRADED_CLEARED', null, { cause });
        if (cause === 'BOOT') audit(c, 'CRASH_RECOVERY_COMPLETE', null, {});
        settle(c);
        return true;
      }
      settle(c);
      return c.fx.length > 0;
    }
    case 'ACK_TIMEOUT': {
      const p = st.pending;
      if (!p) return false;
      if (c.now - p.sentAt < c.cfg.ACK_TIMEOUT_MS) {
        schedule(c, 'ACK_TIMEOUT', Math.max(1, c.cfg.ACK_TIMEOUT_MS - (c.now - p.sentAt))); // fired early: re-arm
        return false;
      }
      if (p.purpose === 'FAILSAFE') {
        st.controllerStatus = 'OFFLINE'; // quiet: the failsafe itself never re-trips the watchdog
        return true;
      }
      audit(c, 'ACK_TIMEOUT', null, { commandId: p.commandId, purpose: p.purpose });
      enterDegraded(c, 'ACK_TIMEOUT', { commandId: p.commandId });
      return true;
    }
    case 'LEASE_EXPIRED': {
      if (!st.manual || c.now < st.manual.expiresAt) return false;
      audit(c, 'MANUAL_EXPIRED', null, { operatorId: st.manual.operatorId, phase: st.manual.phase });
      st.manual = null;
      if (st.mode === 'MANUAL') st.mode = 'AUTOMATIC';
      settle(c);
      return true;
    }
    case 'FAILSAFE_RETRY': {
      if (st.mode !== 'DEGRADED' || st.pending?.purpose !== 'FAILSAFE') return false;
      // Re-send the SAME command id: a slow controller's ACK for any attempt still matches `pending`.
      c.fx.push({ kind: 'SEND', commandId: st.pending.commandId, state: 'ALL_RED', purpose: 'FAILSAFE' });
      schedule(c, 'ACK_TIMEOUT', c.cfg.ACK_TIMEOUT_MS);
      audit(c, 'COMMAND_SENT', null, { commandId: st.pending.commandId, state: 'ALL_RED', purpose: 'FAILSAFE', epoch: st.epoch, resend: true });
      schedule(c, 'FAILSAFE_RETRY', c.cfg.FAILSAFE_RETRY_MS);
      return true;
    }
  }
}

/**
 * The single domain entry point. Pure and deterministic: no Date, timers or
 * I/O, and the input state is never mutated. Ignored inputs return the same
 * state object they were given.
 */
export function apply(
  state: JunctionState,
  input: EngineInput,
  nowMs: number,
  config: Config = DEFAULT_CONFIG,
): EngineResult {
  const c: Ctx = { st: { ...state, redSince: { ...state.redSince } }, now: nowMs, cfg: config, fx: [] };
  const st = c.st;
  let outcome: Outcome;
  let acted = true;

  switch (input.kind) {
    case 'TELEMETRY': {
      const r = applyTelemetry(st.vehicles, input.event, nowMs);
      if (r.audit) audit(c, r.audit.eventType, r.audit.direction, r.audit.details);
      outcome = out(r.outcome);
      if (!r.changed) acted = false;
      else {
        st.vehicles = r.vehicles;
        settle(c);
      }
      break;
    }
    case 'OPERATOR': {
      outcome = handleOperator(c, input.command);
      acted = outcome.code === 'ACCEPTED';
      break;
    }
    case 'ACK': {
      outcome = handleAck(c, input.reply);
      acted = !IGNORED.has(outcome.code);
      break;
    }
    case 'TIMER': {
      if (input.epoch !== st.epoch) {
        return { state, effects: [], outcome: out('TIMER_IGNORED_STALE_EPOCH', `timer epoch ${input.epoch}, state epoch ${st.epoch}`) };
      }
      acted = handleTimer(c, input.timer);
      outcome = acted ? out('ACCEPTED') : out('NOOP');
      break;
    }
    case 'BOOT': {
      st.manual = null;
      st.mode = 'DEGRADED';
      st.degradedReason = 'RECOVERY';
      st.recoveryCause = 'BOOT';
      st.targetPhase = null;
      st.allRedSince = null;
      st.greenStartedAt = null;
      audit(c, 'CRASH_RECOVERY_STARTED', null, { previousMode: state.mode, desired: state.desired, actual: state.actual });
      issue(c, 'ALL_RED', 'RECOVERY', true);
      outcome = out('ACCEPTED', 'recovery started');
      break;
    }
  }

  if (!acted) {
    // Nothing changed: hand back the original state, keep only the audit rows.
    return { state, effects: c.fx.filter((e) => e.kind === 'AUDIT' || e.kind === 'SCHEDULE'), outcome };
  }
  st.updatedAt = nowMs;
  assertSafe(st);
  return { state: st, effects: c.fx, outcome };
}

export { canIssueGreen, scoreBreakdown } from './scheduler';
