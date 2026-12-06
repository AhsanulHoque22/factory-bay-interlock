import { describe, expect, it } from 'vitest';
import { apply, createJunctionState, type Effect, type JunctionState, type TelemetryEvent } from '../../src/domain';
import { toSnapshot } from '../../src/application/snapshot';
import { makeCoord } from '../helpers/coord';

/** Seeded PRNG so any failing interleaving replays exactly. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hop = (rnd: () => number) =>
  new Promise<void>((res) => {
    const k = Math.floor(rnd() * 4);
    if (k === 0) queueMicrotask(res);
    else if (k === 1) setImmediate(res);
    else if (k === 2) setTimeout(res, 0);
    else Promise.resolve().then(() => Promise.resolve()).then(res);
  });

const JUNCTIONS = ['A', 'B', 'C'];
const DIRS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
const TYPES = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE', 'EMERGENCY'] as const;

/**
 * Serializability: whatever the interleaving, the final state and the audit stream of every junction equal the
 * sequential replay of the events in the order the store committed them (the order of the dedupe inserts, which happen
 * inside the critical section; the audit log ids confirm the same order). The replay uses the pure engine on a FULL
 * vehicle map (tombstones included), so it also proves the in-memory ACTIVE-only aggregate loses nothing.
 */
describe.each([1, 2, 3, 7, 11, 23, 42, 99, 1234, 2026])('serializability, seed %i', (seed) => {
  it('final state and audit stream equal the sequential replay of the commit order (3 junctions, random yields)', async () => {
    const rnd = mulberry32(seed);
    const t = await makeCoord({
      junctions: JUNCTIONS,
      deps: { yieldInLock: async () => { for (let i = Math.floor(rnd() * 3); i > 0; i--) await hop(rnd); } },
    });
    const clockNow = t.clock.nowMs();
    const order: Array<{ eventId: string; junctionId: string }> = [];
    const realRecord = t.store.recordEvent.bind(t.store);
    t.store.recordEvent = (eventId, junctionId, hash, now) => (order.push({ eventId, junctionId }), realRecord(eventId, junctionId, hash, now));

    const events = new Map<string, TelemetryEvent>();
    const ops: Array<() => Promise<unknown>> = [];
    let n = 0;
    for (let i = 0; i < 90; i++) {
      const j = JUNCTIONS[Math.floor(rnd() * 3)]!;
      const vid = `s${seed}-v${i}`;
      const dir = DIRS[Math.floor(rnd() * 4)]!;
      const type = TYPES[Math.floor(rnd() * TYPES.length)]!;
      const arr: TelemetryEvent = { eventId: `s${seed}-a${i}`, type: 'VEHICLE_ARRIVED', vehicleId: vid, vehicleType: type, sequenceNo: 1, timestamp: 't', direction: dir };
      const clr: TelemetryEvent = { eventId: `s${seed}-c${i}`, type: 'VEHICLE_CLEARED', vehicleId: vid, vehicleType: type, sequenceNo: 2, timestamp: 't' };
      const shape = rnd();
      const seq = shape < 0.15 ? [clr, arr] : shape < 0.4 ? [arr] : [arr, clr];
      if (rnd() < 0.25) seq.splice(1, 0, seq[0]!); // duplicate of the first
      for (const e of seq) events.set(e.eventId, e);
      const chain = async () => {
        for (const e of seq) {
          await hop(rnd);
          await t.coord.ingestTelemetry({ event: e, payload: { id: e.eventId, type: e.type, v: e.vehicleId, d: e.direction ?? null, s: e.sequenceNo }, junctionId: j });
          n++;
        }
      };
      ops.push(chain);
    }
    await Promise.all(ops.map((o) => o()));
    expect(n).toBeGreaterThan(90);

    for (const j of JUNCTIONS) {
      // ---- sequential replay of j's events in commit order ----
      let st: JunctionState = createJunctionState(j, `J ${j}`, clockNow);
      const seen = new Set<string>();
      const expectedAudit: string[] = ['JUNCTION_CREATED'];
      for (const o of order.filter((x) => x.junctionId === j)) {
        if (seen.has(o.eventId)) {
          expectedAudit.push('DUPLICATE_IGNORED');
          continue;
        }
        seen.add(o.eventId);
        const r = apply(st, { kind: 'TELEMETRY', event: events.get(o.eventId)! }, clockNow);
        st = r.state;
        expectedAudit.push(...r.effects.filter((e): e is Extract<Effect, { kind: 'AUDIT' }> => e.kind === 'AUDIT').map((e) => e.eventType));
      }
      // (The coordinator booted with no junctions, so these junctions were created, never BOOTed: no BOOT in the replay.)
      const real = t.store.queryAudit(j, { limit: 500 }).items.reverse();
      const realTypes = real.map((r) => r.eventType);
      const replayTypes = expectedAudit;
      expect(realTypes, `junction ${j} audit stream`).toEqual(replayTypes);
      expect(real.map((r) => r.id)).toEqual([...real.map((r) => r.id)].sort((a, b) => a - b)); // ids strictly follow commit order

      const live = t.coord.get(j);
      const replayed = toSnapshot(st, clockNow, t.controller.getBehavior(j));
      expect(live.queues, `junction ${j} queues`).toEqual(replayed.queues);
      expect(live.activeVehicles, `junction ${j} active vehicles`).toEqual(replayed.activeVehicles);
      expect(live.desiredState).toBe(replayed.desiredState);
      expect(live.mode).toBe(replayed.mode);
      // and the disk agrees with memory
      const disk = t.store.loadJunction(j, { activeOnly: true })!;
      expect(toSnapshot(disk, clockNow, t.controller.getBehavior(j)).activeVehicles).toEqual(live.activeVehicles);
    }
  });
});
