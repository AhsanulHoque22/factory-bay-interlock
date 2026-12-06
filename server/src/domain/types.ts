/**
 * Domain contract for the Factory Floor Traffic and Bay Interlock System.
 *
 * This file is the starting contract shared by the domain core, the
 * infrastructure layer, the application layer and the HTTP transport.
 * It has NO imports from Fastify, SQLite, timers or Date. Everything in
 * src/domain is pure: (state, input, nowMs, config) in, (state, effects) out.
 *
 * Rules for changing it: extend, do not break. Record every change in the
 * CHANGELOG block at the bottom so other layers can follow.
 */

export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type Phase = 'NS' | 'EW';
export const PHASE_OF: Readonly<Record<Direction, Phase>> = {
  NORTH: 'NS',
  SOUTH: 'NS',
  EAST: 'EW',
  WEST: 'EW',
};
export const OTHER_PHASE: Readonly<Record<Phase, Phase>> = { NS: 'EW', EW: 'NS' };

/** Closed set: two greens at once is unrepresentable in desired state. */
export type SignalState = 'ALL_RED' | 'NS_GREEN' | 'NS_YELLOW' | 'EW_GREEN' | 'EW_YELLOW';
export type LampColor = 'RED' | 'YELLOW' | 'GREEN';

export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
/** Why the junction is DEGRADED. RECOVERY auto-clears after a good ACK plus the 2 s hold. */
export type DegradedReason =
  | 'RECOVERY'
  | 'NACK'
  | 'OFFLINE'
  | 'ACK_TIMEOUT'
  | 'DIVERGENCE';
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'DEGRADED';

export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type TelemetryType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

export interface Config {
  MIN_GREEN_MS: number; // 10_000
  YELLOW_MS: number; // 5_000
  ALL_RED_MS: number; // 2_000
  ACK_TIMEOUT_MS: number; // 3_000
  MAX_RED_WAIT_MS: number; // 60_000: a side whose longest red-anchored wait exceeds this wins the next switch
  W_COUNT: number; // 2.0 per waiting vehicle
  W_TYPE: Readonly<Record<Exclude<VehicleType, 'EMERGENCY'>, number>>; // TRUCK 12, FORKLIFT 6, EMPLOYEE_VEHICLE 2
  W_WAIT_PER_SEC: number; // 0.25
  HYSTERESIS: number; // 10 added to the currently green phase
  MANUAL_TTL_DEFAULT_MS: number; // 120_000
  MANUAL_TTL_MAX_MS: number; // 300_000
  FAILSAFE_RETRY_MS: number; // 3_000 fixed retry of ALL_RED while DEGRADED
  MAX_EMERGENCY_MS: number; // 120_000: an ACTIVE emergency older than this stops counting (a lost CLEARED must not hold a side)
}

export const DEFAULT_CONFIG: Config = {
  MIN_GREEN_MS: 10_000,
  YELLOW_MS: 5_000,
  ALL_RED_MS: 2_000,
  ACK_TIMEOUT_MS: 3_000,
  MAX_RED_WAIT_MS: 60_000,
  W_COUNT: 2,
  W_TYPE: { TRUCK: 12, FORKLIFT: 6, EMPLOYEE_VEHICLE: 2 },
  W_WAIT_PER_SEC: 0.25,
  HYSTERESIS: 10,
  MANUAL_TTL_DEFAULT_MS: 120_000,
  MANUAL_TTL_MAX_MS: 300_000,
  FAILSAFE_RETRY_MS: 3_000,
  MAX_EMERGENCY_MS: 120_000,
};

export interface VehicleRecord {
  vehicleId: string;
  /** Null only for a CLEARED tombstone created before any ARRIVED was seen. */
  direction: Direction | null;
  vehicleType: VehicleType;
  status: 'ACTIVE' | 'CLEARED';
  lastSeq: number;
  /** Server receipt time (epoch ms), never the client timestamp. */
  arrivedAt: number;
}

export type CommandPurpose = 'TRANSITION' | 'FAILSAFE' | 'RECOVERY';
export interface PendingCommand {
  commandId: string;
  state: SignalState;
  sentAt: number;
  purpose: CommandPurpose;
}

export interface ManualLease {
  phase: Phase;
  operatorId: string | null;
  expiresAt: number;
}

export interface JunctionState {
  id: string;
  name: string;
  mode: Mode;
  degradedReason: DegradedReason | null;
  controllerStatus: ControllerStatus;
  desired: SignalState;
  actual: SignalState;
  /** The phase that should be green next while a clearance sequence is running. */
  targetPhase: Phase | null;
  /** Bumped on every real state transition. Retargeting does NOT bump it. */
  epoch: number;
  /** Monotonic per-junction counter used to build deterministic command ids. */
  cmdSeq: number;
  pending: PendingCommand | null;
  /** Epoch ms when `desired` last changed. */
  stateSince: number;
  /** Epoch ms when the current actual green started (null if not green). */
  greenStartedAt: number | null;
  /** Epoch ms when each phase most recently turned red. Wait is anchored to this. */
  redSince: Record<Phase, number>;
  /** Epoch ms when ALL_RED was confirmed (null if not in ALL_RED). Used for the 2 s hold. */
  allRedSince: number | null;
  manual: ManualLease | null;
  /**
   * Why the current RECOVERY started (CHANGELOG 2026-12-06 engine). Optional so
   * older persisted rows still parse; absent or null means none or BOOT.
   */
  recoveryCause?: 'BOOT' | 'OPERATOR' | null;
  /** Epoch ms when `actual` last changed (a validated ACK). Lets YELLOW_DONE refuse to truncate a yellow. Optional for old rows. */
  actualSince?: number;
  vehicles: Record<string, VehicleRecord>;
  updatedAt: number;
}

/**
 * Vehicle ids come from the network ('__proto__', 'constructor'...), so the map has no prototype.
 * Copy it ONLY with copyVehicles (a spread yields a normal-prototype object). Look up with Object.hasOwn.
 */
export const newVehicleMap = (): Record<string, VehicleRecord> => Object.create(null) as Record<string, VehicleRecord>;
export const copyVehicles = (v: Readonly<Record<string, VehicleRecord>>): Record<string, VehicleRecord> => Object.assign(newVehicleMap(), v);

export interface TelemetryEvent {
  eventId: string;
  type: TelemetryType;
  vehicleId: string;
  vehicleType: VehicleType;
  sequenceNo: number;
  /** Client timestamp. Informational only. */
  timestamp: string | number;
  /** Required on ARRIVED, ignored on CLEARED (read from the stored record). */
  direction?: Direction;
}

export type OperatorCommand =
  | { command: 'MANUAL_GREEN_REQUEST'; phase: Phase; operatorId?: string; ttlMs?: number }
  | { command: 'RETURN_TO_AUTOMATIC'; operatorId?: string };

export type ControllerResult = 'ACK' | 'NACK' | 'OFFLINE';
export interface ControllerReply {
  commandId: string;
  result: ControllerResult;
  /** What the controller says it is actually showing. Required for ACK. */
  reportedState?: SignalState;
}

export type TimerKind =
  | 'MIN_GREEN_EXPIRED'
  | 'YELLOW_DONE'
  | 'ALL_RED_DONE'
  | 'ACK_TIMEOUT'
  | 'STARVATION_CHECK'
  | 'LEASE_EXPIRED'
  | 'FAILSAFE_RETRY';

export type EngineInput =
  | { kind: 'TELEMETRY'; event: TelemetryEvent }
  | { kind: 'OPERATOR'; command: OperatorCommand }
  | { kind: 'ACK'; reply: ControllerReply }
  | { kind: 'TIMER'; timer: TimerKind; epoch: number }
  | { kind: 'BOOT' };

export type Effect =
  | { kind: 'SEND'; commandId: string; state: SignalState; purpose: CommandPurpose }
  | { kind: 'SCHEDULE'; timer: TimerKind; afterMs: number; epoch: number }
  | { kind: 'CANCEL_TIMERS' }
  | { kind: 'AUDIT'; eventType: string; direction: Direction | null; details: Record<string, unknown> };

/** Result code the transport maps to HTTP. The domain never mentions HTTP. */
export type OutcomeCode =
  | 'ENQUEUED'
  | 'DEQUEUED'
  | 'STALE_OUT_OF_ORDER_IGNORED'
  | 'CLEARED_BEFORE_ARRIVED_TOMBSTONED'
  | 'ACCEPTED'
  | 'REJECTED_LEASE_HELD'
  | 'REJECTED_EMERGENCY_ACTIVE'
  | 'REJECTED_DEGRADED'
  | 'REJECTED_CONTROLLER_FAULT'
  | 'INVALID'
  | 'ACK_APPLIED'
  | 'ACK_IGNORED_UNKNOWN_COMMAND'
  | 'ACK_IGNORED_STALE'
  | 'TIMER_IGNORED_STALE_EPOCH'
  | 'NOOP';

export interface Outcome {
  code: OutcomeCode;
  detail?: string;
}

export interface EngineResult {
  state: JunctionState;
  effects: Effect[];
  outcome: Outcome;
}

/** The single domain entry point. Pure. Implemented in src/domain/engine.ts. */
export type ApplyFn = (
  state: JunctionState,
  input: EngineInput,
  nowMs: number,
  config?: Config,
) => EngineResult;

/**
 * CHANGELOG (append below; newest last)
 * - 2026-12-06 initial contract
 * - 2026-12-06 engine: added optional JunctionState.recoveryCause ('BOOT' | 'OPERATOR' | null). Persist it
 *   with the state. Used only to choose the CRASH_RECOVERY_COMPLETE audit row.
 * - 2026-12-07 hardening: Config.MAX_EMERGENCY_MS; newVehicleMap/copyVehicles (vehicles map has no prototype).
 * - 2026-12-06 engine: added optional JunctionState.actualSince (number). Persist it with the state. Guards against an early YELLOW_DONE.
 */
