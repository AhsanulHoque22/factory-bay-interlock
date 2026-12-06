import { copyVehicles, type Direction, OutcomeCode, TelemetryEvent, VehicleRecord } from './types';

export interface TelemetryAudit {
  eventType:
    | 'VEHICLE_ARRIVED'
    | 'VEHICLE_CLEARED'
    | 'STALE_OUT_OF_ORDER_IGNORED'
    | 'CLEARED_BEFORE_ARRIVED_TOMBSTONED';
  direction: Direction | null;
  details: Record<string, unknown>;
}

export interface TelemetryResult {
  vehicles: Record<string, VehicleRecord>;
  outcome: OutcomeCode;
  audit: TelemetryAudit | null;
  /** True when the vehicle map changed. */
  changed: boolean;
}

/** Active vehicles per direction, derived from records so it can never go below 0. */
export function queuesOf(vehicles: Readonly<Record<string, VehicleRecord>>): Record<Direction, number> {
  const q: Record<Direction, number> = { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 };
  for (const v of Object.values(vehicles)) {
    if (v.status === 'ACTIVE' && v.direction) q[v.direction] += 1;
  }
  return q;
}

/**
 * Per-vehicle sequence tracker. An event is stale if seq < lastSeq, or if
 * seq == lastSeq unless it is a CLEARED hitting an ACTIVE record (at equal
 * seq CLEARED beats ARRIVED, never the reverse). Pure: returns a new map.
 */
export function applyTelemetry(
  vehicles: Readonly<Record<string, VehicleRecord>>,
  e: TelemetryEvent,
  nowMs: number,
): TelemetryResult {
  const rec = Object.hasOwn(vehicles, e.vehicleId) ? vehicles[e.vehicleId] : undefined;
  const isArrive = e.type === 'VEHICLE_ARRIVED';
  const put = (r: VehicleRecord) => {
    const m = copyVehicles(vehicles);
    m[e.vehicleId] = r;
    return m;
  };

  if (isArrive && !e.direction) {
    return { vehicles: copyVehicles(vehicles), outcome: 'INVALID', audit: null, changed: false };
  }

  if (!rec) {
    if (isArrive) {
      const direction = e.direction as Direction;
      return {
        vehicles: put({
          vehicleId: e.vehicleId,
          direction,
          vehicleType: e.vehicleType,
          status: 'ACTIVE',
          lastSeq: e.sequenceNo,
          arrivedAt: nowMs,
        }),
        outcome: 'ENQUEUED',
        audit: { eventType: 'VEHICLE_ARRIVED', direction, details: auditBase(e) },
        changed: true,
      };
    }
    return {
      vehicles: put({
        vehicleId: e.vehicleId,
        direction: null,
        vehicleType: e.vehicleType,
        status: 'CLEARED',
        lastSeq: e.sequenceNo,
        arrivedAt: nowMs,
      }),
      outcome: 'CLEARED_BEFORE_ARRIVED_TOMBSTONED',
      audit: { eventType: 'CLEARED_BEFORE_ARRIVED_TOMBSTONED', direction: null, details: auditBase(e) },
      changed: true,
    };
  }

  const clearedHitsActive = !isArrive && rec.status === 'ACTIVE';
  const stale = e.sequenceNo < rec.lastSeq || (e.sequenceNo === rec.lastSeq && !clearedHitsActive);
  if (stale) {
    return {
      vehicles: copyVehicles(vehicles),
      outcome: 'STALE_OUT_OF_ORDER_IGNORED',
      audit: {
        eventType: 'STALE_OUT_OF_ORDER_IGNORED',
        direction: rec.direction,
        details: { ...auditBase(e), lastSeq: rec.lastSeq },
      },
      changed: false,
    };
  }

  if (isArrive) {
    const direction = e.direction as Direction;
    if (rec.status === 'ACTIVE') {
      // Refresh: higher seq on a vehicle we already count. No double count.
      return {
        vehicles: put({ ...rec, lastSeq: e.sequenceNo }),
        outcome: 'ENQUEUED',
        audit: { eventType: 'VEHICLE_ARRIVED', direction: rec.direction, details: { ...auditBase(e), refresh: true } },
        changed: true,
      };
    }
    // Re-entry after a clear (or tombstone).
    return {
      vehicles: put({
        vehicleId: e.vehicleId,
        direction,
        vehicleType: e.vehicleType,
        status: 'ACTIVE',
        lastSeq: e.sequenceNo,
        arrivedAt: nowMs,
      }),
      outcome: 'ENQUEUED',
      audit: { eventType: 'VEHICLE_ARRIVED', direction, details: { ...auditBase(e), reentry: true } },
      changed: true,
    };
  }

  // CLEARED with a seq that is not stale.
  return {
    vehicles: put({ ...rec, status: 'CLEARED', lastSeq: e.sequenceNo }),
    outcome: 'DEQUEUED',
    audit: {
      eventType: 'VEHICLE_CLEARED',
      direction: rec.direction,
      details: { ...auditBase(e), ...(rec.status === 'CLEARED' ? { alreadyCleared: true } : {}) },
    },
    changed: true,
  };
}

function auditBase(e: TelemetryEvent): Record<string, unknown> {
  return {
    eventId: e.eventId,
    vehicleId: e.vehicleId,
    vehicleType: e.vehicleType,
    sequenceNo: e.sequenceNo,
  };
}
