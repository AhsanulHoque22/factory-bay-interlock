import { describe, it, expect } from 'vitest';
import { applyTelemetry, queuesOf } from '../../src/domain/telemetry';
import type { Direction, TelemetryEvent, VehicleRecord, VehicleType } from '../../src/domain/types';

type Vehicles = Record<string, VehicleRecord>;

const A = (id: string, seq: number, dir: Direction | null = 'NORTH', vt: VehicleType = 'TRUCK'): TelemetryEvent => ({
  eventId: `${id}-A${seq}`,
  type: 'VEHICLE_ARRIVED',
  vehicleId: id,
  vehicleType: vt,
  sequenceNo: seq,
  timestamp: 'client-time',
  ...(dir ? { direction: dir } : {}),
});
const C = (id: string, seq: number, vt: VehicleType = 'TRUCK'): TelemetryEvent => ({
  eventId: `${id}-C${seq}`,
  type: 'VEHICLE_CLEARED',
  vehicleId: id,
  vehicleType: vt,
  sequenceNo: seq,
  timestamp: 'client-time',
});

function run(events: TelemetryEvent[], start: Vehicles = {}, t0 = 1000) {
  let vehicles = start;
  const outcomes: string[] = [];
  events.forEach((e, i) => {
    const r = applyTelemetry(vehicles, e, t0 + i);
    vehicles = r.vehicles;
    outcomes.push(r.outcome);
  });
  return { vehicles, outcomes, q: queuesOf(vehicles) };
}

describe('telemetry tracker', () => {
  it('counts an arrival and uses server receipt time, not the client timestamp', () => {
    const r = applyTelemetry({}, A('v1', 1, 'EAST'), 5000);
    expect(r.outcome).toBe('ENQUEUED');
    expect(r.vehicles.v1?.arrivedAt).toBe(5000);
    expect(queuesOf(r.vehicles)).toEqual({ NORTH: 0, SOUTH: 0, EAST: 1, WEST: 0 });
    expect(r.audit?.eventType).toBe('VEHICLE_ARRIVED');
  });

  it('does not mutate the input record map', () => {
    const start: Vehicles = {};
    applyTelemetry(start, A('v1', 1), 1);
    expect(start).toEqual({});
  });

  it('rejects ARRIVED without a direction as INVALID and changes nothing', () => {
    const r = applyTelemetry({}, A('v1', 1, null), 1);
    expect(r.outcome).toBe('INVALID');
    expect(r.vehicles).toEqual({});
  });

  it('treats a repeated ARRIVED with the same seq as stale (no double count)', () => {
    const { outcomes, q } = run([A('v1', 1), A('v1', 1)]);
    expect(outcomes).toEqual(['ENQUEUED', 'STALE_OUT_OF_ORDER_IGNORED']);
    expect(q.NORTH).toBe(1);
  });

  it('treats ARRIVED on an ACTIVE record with a higher seq as a refresh, not a second vehicle', () => {
    const { vehicles, q } = run([A('v1', 1), A('v1', 2)]);
    expect(q.NORTH).toBe(1);
    expect(vehicles.v1?.lastSeq).toBe(2);
    expect(vehicles.v1?.arrivedAt).toBe(1000);
  });

  it('CLEARED before ARRIVED creates a tombstone and the queue stays at 0', () => {
    const { outcomes, vehicles, q } = run([C('v1', 2)]);
    expect(outcomes).toEqual(['CLEARED_BEFORE_ARRIVED_TOMBSTONED']);
    expect(vehicles.v1?.status).toBe('CLEARED');
    expect(vehicles.v1?.direction).toBeNull();
    expect(q).toEqual({ NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 });
  });

  it('a late ARRIVED (seq 1) after a tombstone CLEARED (seq 2) is ignored', () => {
    const { outcomes, q } = run([C('v1', 2), A('v1', 1)]);
    expect(outcomes).toEqual(['CLEARED_BEFORE_ARRIVED_TOMBSTONED', 'STALE_OUT_OF_ORDER_IGNORED']);
    expect(q.NORTH).toBe(0);
  });

  it('A1 then C1 at equal seq: CLEARED beats ARRIVED', () => {
    const { outcomes, q } = run([A('v1', 1), C('v1', 1)]);
    expect(outcomes).toEqual(['ENQUEUED', 'DEQUEUED']);
    expect(q.NORTH).toBe(0);
  });

  it('C1 then A1 at equal seq: no phantom vehicle', () => {
    const { outcomes, q } = run([C('v1', 1), A('v1', 1)]);
    expect(outcomes).toEqual(['CLEARED_BEFORE_ARRIVED_TOMBSTONED', 'STALE_OUT_OF_ORDER_IGNORED']);
    expect(q.NORTH).toBe(0);
  });

  it('re-entry A1, C2, A3, C4 counts the vehicle exactly while present', () => {
    let v: Vehicles = {};
    const seen: number[] = [];
    for (const e of [A('v1', 1), C('v1', 2), A('v1', 3), C('v1', 4)]) {
      v = applyTelemetry(v, e, 10).vehicles;
      seen.push(queuesOf(v).NORTH);
    }
    expect(seen).toEqual([1, 0, 1, 0]);
  });

  it('a late A3 after C4 is stale', () => {
    const { outcomes, q } = run([A('v1', 1), C('v1', 2), C('v1', 4), A('v1', 3)]);
    expect(outcomes[3]).toBe('STALE_OUT_OF_ORDER_IGNORED');
    expect(q.NORTH).toBe(0);
  });

  it('a stray CLEARED for an unknown vehicle never makes the queue negative', () => {
    const { q } = run([C('ghost', 5), C('ghost2', 1), C('ghost', 6)]);
    expect(Object.values(q).every((n) => n >= 0)).toBe(true);
  });

  it('a second CLEARED with a higher seq is idempotent and keeps the queue at 0', () => {
    const { outcomes, q } = run([A('v1', 1), C('v1', 2), C('v1', 3)]);
    expect(outcomes[2]).toBe('DEQUEUED');
    expect(q.NORTH).toBe(0);
  });

  it('re-entry on a different direction moves the vehicle', () => {
    const { q } = run([A('v1', 1, 'NORTH'), C('v1', 2), A('v1', 3, 'EAST')]);
    expect(q).toEqual({ NORTH: 0, SOUTH: 0, EAST: 1, WEST: 0 });
  });

  it('audits every outcome with the documented event type names', () => {
    const types = [
      applyTelemetry({}, A('a', 1), 1).audit?.eventType,
      applyTelemetry({ a: { vehicleId: 'a', direction: 'NORTH', vehicleType: 'TRUCK', status: 'ACTIVE', lastSeq: 1, arrivedAt: 0 } }, C('a', 2), 1).audit?.eventType,
      applyTelemetry({ a: { vehicleId: 'a', direction: 'NORTH', vehicleType: 'TRUCK', status: 'ACTIVE', lastSeq: 5, arrivedAt: 0 } }, A('a', 2), 1).audit?.eventType,
      applyTelemetry({}, C('b', 1), 1).audit?.eventType,
    ];
    expect(types).toEqual(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED', 'STALE_OUT_OF_ORDER_IGNORED', 'CLEARED_BEFORE_ARRIVED_TOMBSTONED']);
  });
});
