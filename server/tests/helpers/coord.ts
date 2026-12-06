import type { Database } from 'better-sqlite3';
import { Coordinator, type CoordinatorDeps } from '../../src/application/coordinator';
import { SimulatedController } from '../../src/infrastructure/controller';
import { openDb } from '../../src/infrastructure/db';
import { Store, type StoreOptions } from '../../src/infrastructure/store';
import { FakeClock } from './fakeClock';
import { tmpDbFile } from './app';

/** A Coordinator without HTTP: for tests of queueing, timeouts, commit failure and interleavings. */
export async function makeCoord(
  opts: { file?: boolean | string; deps?: Partial<CoordinatorDeps>; store?: StoreOptions; junctions?: string[]; clock?: FakeClock; boot?: boolean } = {},
) {
  const clock = opts.clock ?? new FakeClock();
  const path = typeof opts.file === 'string' ? opts.file : opts.file ? tmpDbFile() : ':memory:';
  const db: Database = openDb(path, { guard: false });
  const store = new Store(db, opts.store);
  const errors: Array<{ msg: string; err: unknown }> = [];
  const controller: SimulatedController = new SimulatedController({ clock, onReply: (id, r) => void coord.handleReply(id, r).catch(() => undefined) });
  const coord: Coordinator = new Coordinator({ store, clock, controller, onError: (msg, err) => errors.push({ msg, err }), ...opts.deps });
  if (opts.boot !== false) await coord.boot();
  for (const id of opts.junctions ?? []) await coord.createJunction(id, `J ${id}`);
  return { coord, store, db, clock, controller, errors, path };
}

let n = 0;
export const arrive = (over: Record<string, unknown> = {}) => {
  n++;
  return {
    event: { eventId: `ce${n}`, type: 'VEHICLE_ARRIVED' as const, vehicleId: `cv${n}`, vehicleType: 'TRUCK' as const, sequenceNo: 1, timestamp: '2026-12-07T09:00:00Z', direction: 'EAST' as const, ...over },
    payload: { id: `ce${n}`, n },
  };
};
