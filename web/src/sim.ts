import type { ActiveVehicle, Direction, Snapshot, TelemetryEvent, VehicleType } from './api';

const DIRS: readonly Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST']; // not imported from api.ts: that file needs Vite, this one must run under node:test

const PREFIX: Record<VehicleType, string> = { EMERGENCY: 'EM', TRUCK: 'T', FORKLIFT: 'F', EMPLOYEE_VEHICLE: 'E' };
const seqs = new Map<string, number>();
let counter = 0;

export const newEventId = () => `ui-${Date.now().toString(36)}-${(++counter).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
export const newVehicleId = (type: VehicleType) => `${PREFIX[type]}${Math.random().toString(36).slice(2, 5)}${++counter}`;

/** Per-vehicle increasing sequence number. Unknown vehicles (made elsewhere) start high so a clear is never stale. */
export function nextSeq(vehicleId: string, unknownBase = 0): number {
  const n = (seqs.get(vehicleId) ?? unknownBase) + 1;
  seqs.set(vehicleId, n);
  return n;
}

export function arrivalEvent(junctionId: string, vehicleType: VehicleType, direction: Direction, vehicleId = newVehicleId(vehicleType)): TelemetryEvent {
  return {
    event_id: newEventId(),
    event_type: 'VEHICLE_ARRIVED',
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: nextSeq(vehicleId),
    timestamp: new Date().toISOString(),
    junction_id: junctionId,
    direction,
  };
}

export function clearedEvent(junctionId: string, vehicleId: string, vehicleType: VehicleType): TelemetryEvent {
  return {
    event_id: newEventId(),
    event_type: 'VEHICLE_CLEARED',
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: nextSeq(vehicleId, 999),
    timestamp: new Date().toISOString(),
    junction_id: junctionId,
  };
}

/** The same event again, byte for byte: the server must answer DUPLICATE_IGNORED. */
export const duplicateOf = (e: TelemetryEvent): TelemetryEvent => ({ ...e });

/** A fresh event id for a vehicle the server has already seen, with an older sequence number: STALE_OUT_OF_ORDER_IGNORED. */
export const staleOf = (e: TelemetryEvent): TelemetryEvent => ({ ...e, event_id: newEventId(), sequence_no: 0, timestamp: new Date().toISOString() });

/**
 * Which vehicles may drive through right now. A vehicle leaves only when the REAL lamp (actualSignals) for its approach is
 * GREEN, one per approach per `headwayMs`, emergencies first, then the one that has waited longest. The backend stays the
 * authority: this only decides when the "sensor" reports VEHICLE_CLEARED. Nothing leaves while the junction is DEGRADED.
 */
export function pickDepartures(
  snap: Snapshot,
  lastDepartAt: Partial<Record<Direction, number>>,
  now: number,
  headwayMs: number,
  inFlight: ReadonlySet<string>,
): ActiveVehicle[] {
  if (snap.mode === 'DEGRADED') return [];
  const out: ActiveVehicle[] = [];
  for (const dir of DIRS) {
    // Both lamps must be green: when the server has already asked for yellow, nobody leaves even if the old lamp is still lit.
    if (snap.actualSignals[dir] !== 'GREEN' || snap.desiredSignals?.[dir] !== 'GREEN' || snap.pendingCommand) continue;
    if (now - (lastDepartAt[dir] ?? -Infinity) < headwayMs) continue;
    const next = snap.activeVehicles
      .filter((v) => v.direction === dir && !inFlight.has(v.vehicleId))
      .sort((a, b) => Number(b.vehicleType === 'EMERGENCY') - Number(a.vehicleType === 'EMERGENCY') || a.arrivedAt - b.arrivedAt)[0];
    if (next) out.push(next);
  }
  return out;
}
