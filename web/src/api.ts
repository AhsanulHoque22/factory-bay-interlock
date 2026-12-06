// Typed client for the frozen API contract (docs/API_CONTRACT.md).
import { getToken, reportStatus } from './auth';

const BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type LampColor = 'RED' | 'YELLOW' | 'GREEN';
export type SignalState = 'ALL_RED' | 'NS_GREEN' | 'NS_YELLOW' | 'EW_GREEN' | 'EW_YELLOW';
export type Signals = Record<Direction, LampColor>;
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type ModeReason = 'RECOVERY' | 'NACK' | 'OFFLINE' | 'ACK_TIMEOUT' | 'DIVERGENCE';
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'DEGRADED';
export type Phase = 'NS' | 'EW';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type ControllerBehavior = 'AUTO_ACK' | 'MANUAL_ACK' | 'ALWAYS_NACK' | 'OFFLINE' | 'SLOW_ACK';
export type AckResult = 'ACK' | 'NACK' | 'OFFLINE';

export interface ActiveVehicle {
  vehicleId: string;
  direction: Direction;
  vehicleType: VehicleType;
  arrivedAt: number;
  waitSec: number;
}
export interface Score {
  score: number;
  maxWaitSec: number;
}
export interface ManualLease {
  phase: Phase;
  operatorId: string | null;
  expiresAt: number;
}
export type CommandPurpose = 'TRANSITION' | 'FAILSAFE' | 'RECOVERY';
export interface PendingCommand {
  commandId: string;
  state: SignalState;
  purpose: CommandPurpose;
}
export interface Snapshot {
  id: string;
  name: string;
  mode: Mode;
  modeReason: ModeReason | null;
  controllerStatus: ControllerStatus;
  desiredState: SignalState;
  actualState: SignalState;
  desiredSignals: Signals;
  actualSignals: Signals;
  queues: Record<Direction, number>;
  activeVehicles: ActiveVehicle[];
  scores: Record<Phase, Score>;
  manual: ManualLease | null;
  pendingCommand: PendingCommand | null;
  controller: { behavior: ControllerBehavior; delayMs: number };
  serverTime: number;
  updatedAt: number;
}

export const EVENT_TYPES = [
  'VEHICLE_ARRIVED', 'VEHICLE_CLEARED', 'DUPLICATE_IGNORED', 'IDEMPOTENCY_MISMATCH',
  'STALE_OUT_OF_ORDER_IGNORED', 'CLEARED_BEFORE_ARRIVED_TOMBSTONED',
  'COMMAND_SENT', 'ACK_APPLIED', 'ACK_IGNORED', 'STATE_CHANGED', 'ACK_TIMEOUT', 'NACK', 'CONTROLLER_OFFLINE',
  'MANUAL_GRANTED', 'MANUAL_REJECTED', 'MANUAL_EXPIRED', 'MANUAL_PREEMPTED_BY_EMERGENCY',
  'RETURN_TO_AUTOMATIC', 'EMERGENCY_PREEMPTION',
  'JUNCTION_CREATED', 'CRASH_RECOVERY_STARTED', 'CRASH_RECOVERY_COMPLETE', 'DEGRADED_ENTERED', 'DEGRADED_CLEARED',
] as const;
export const MODES: Mode[] = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

export interface HistoryItem {
  id: number;
  junctionId: string;
  eventType: string;
  direction: Direction | null;
  mode: Mode;
  desiredState: SignalState;
  actualState: SignalState;
  details: Record<string, unknown>;
  createdAt: number;
}
export interface HistoryPage {
  items: HistoryItem[];
  nextBeforeId: number | null;
}
export interface HistoryQuery {
  event_type?: string;
  direction?: string;
  mode?: string;
  limit?: number;
  before_id?: number;
}

export interface TelemetryEvent {
  event_id: string;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  sequence_no: number;
  timestamp: string;
  junction_id: string;
  direction?: Direction;
}
export type TelemetryStatus =
  | 'ENQUEUED' | 'DEQUEUED' | 'DUPLICATE_IGNORED'
  | 'STALE_OUT_OF_ORDER_IGNORED' | 'CLEARED_BEFORE_ARRIVED_TOMBSTONED';
export interface TelemetryResult {
  status: TelemetryStatus;
  junction_id: string;
}
export interface JunctionCommand {
  command: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC';
  direction?: Direction;
  phase?: Phase;
  operator_id?: string;
  ttl_seconds?: number;
}
export interface CommandResult {
  accepted: boolean;
  mode: Mode;
}
export interface AckBody {
  junction_id: string;
  command_id: string;
  result: AckResult;
  reported_state?: SignalState;
  delay_ms?: number;
}
export interface AckResponse {
  applied: boolean;
  outcome: 'ACK_APPLIED' | 'ACK_IGNORED_UNKNOWN_COMMAND' | 'ACK_IGNORED_STALE' | 'DELIVERY_SCHEDULED';
}

/** status 0 means the request never reached the server. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
  /** Network failure or 5xx: the backend itself is unhealthy, not a normal rejection. */
  get isOutage(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError(0, 'NETWORK', e instanceof Error ? e.message : 'Request failed');
}

export interface RawResponse {
  status: number;
  body: unknown;
}

/** Observers of every request the console makes (used by the live evaluation matrix). */
export const callListeners = new Set<(c: { method: string; path: string; status: number; ms: number }) => void>();
const notify = (method: string, path: string, status: number, started: number) => {
  const ms = performance.now() - started;
  callListeners.forEach((l) => l({ method, path, status, ms }));
};

export async function send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<RawResponse> {
  let res: Response;
  const started = performance.now();
  try {
    const token = getToken();
    res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (!(e instanceof DOMException && e.name === 'AbortError')) notify(method, path, 0, started);
    throw new ApiError(0, 'NETWORK', e instanceof Error ? e.message : 'Cannot reach the backend');
  }
  notify(method, path, res.status, started);
  reportStatus(method, res.status);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

export function errorOf(r: RawResponse): ApiError {
  const e = (r.body as { error?: { code?: string; message?: string } } | null)?.error;
  return new ApiError(r.status, e?.code ?? `HTTP_${r.status}`, e?.message ?? `Request failed with status ${r.status}`);
}

/** Short result code for any response: the error code, or the success status/outcome. */
export function codeOf(r: RawResponse): string {
  if (r.status < 200 || r.status >= 300) return errorOf(r).code;
  const b = r.body as { status?: string; accepted?: boolean; mode?: string; outcome?: string } | null;
  return b?.status ?? b?.outcome ?? (b?.accepted ? `ACCEPTED (${b.mode})` : 'OK');
}

function unwrap<T>(r: RawResponse): T {
  if (r.status < 200 || r.status >= 300) throw errorOf(r);
  return r.body as T;
}

const enc = encodeURIComponent;

export const listJunctions = async (signal?: AbortSignal): Promise<Snapshot[]> => {
  const list = unwrap<Snapshot[]>(await send('GET', '/junctions', undefined, signal));
  // A proxy or login page can answer 200 with something that is not our JSON.
  if (!Array.isArray(list)) throw new ApiError(0, 'BAD_RESPONSE', 'The server did not answer with a junction list.');
  return list;
};
export const getJunction = async (id: string, signal?: AbortSignal) =>
  unwrap<Snapshot>(await send('GET', `/junctions/${enc(id)}`, undefined, signal));
export const createJunction = async (body: { id?: string; name: string }) =>
  unwrap<Snapshot>(await send('POST', '/junctions', body));
export const closeJunction = async (id: string) =>
  unwrap<{ closed: true; id: string }>(await send('DELETE', `/junctions/${enc(id)}`));
/** Scratch junctions are the ones the evaluation suite and demos create: QA1, QA2, ... */
export const isScratch = (id: string) => /^QA\d+$/.test(id);
/** Close scratch junctions (all of them, or only those not in `keep`). Returns how many were closed; failures are skipped. */
export async function closeScratch(keep: ReadonlySet<string> = new Set()): Promise<number> {
  let n = 0;
  for (const j of await listJunctions()) {
    if (!isScratch(j.id) || keep.has(j.id)) continue;
    try { await closeJunction(j.id); n++; } catch { /* needs an admin token, or already gone */ }
  }
  return n;
}
export const sendEvent = (event: TelemetryEvent) => send('POST', '/telemetry/events', event);
export const sendCommand = (junctionId: string, command: JunctionCommand) =>
  send('POST', `/junctions/${enc(junctionId)}/commands`, command);
export const postEvent = async (event: TelemetryEvent) => unwrap<TelemetryResult>(await sendEvent(event));
export const postCommand = async (junctionId: string, command: JunctionCommand) =>
  unwrap<CommandResult>(await sendCommand(junctionId, command));
export const postAck = async (body: AckBody) => unwrap<AckResponse>(await send('POST', '/controller/ack', body));
export const putController = async (junctionId: string, behavior: ControllerBehavior, delayMs?: number) =>
  unwrap<Snapshot>(
    await send('PUT', `/junctions/${enc(junctionId)}/controller`, {
      behavior,
      ...(delayMs === undefined ? {} : { delay_ms: delayMs }),
    }),
  );

export async function getHistory(junctionId: string, q: HistoryQuery, signal?: AbortSignal): Promise<HistoryPage> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') params.set(k, String(v));
  return unwrap<HistoryPage>(await send('GET', `/junctions/${enc(junctionId)}/history?${params}`, undefined, signal));
}
