import type { Direction, TelemetryEvent, VehicleType } from './api';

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
