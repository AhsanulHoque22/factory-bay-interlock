// Child process for crash.test.ts: boots the real app on DB_PATH and hammers telemetry until it is killed.
// Prints "READY" once the junction exists and "ACK <eventId>" for every acknowledged (HTTP 200) event.
import { buildApp } from '../../src/app';
import { SystemClock } from '../../src/infrastructure/clock';
import { openDb } from '../../src/infrastructure/db';

const { app } = await buildApp({ clock: SystemClock, db: openDb(process.env.DB_PATH!) });
if ((await app.inject({ method: 'GET', url: '/api/junctions/A' })).statusCode === 404) {
  await app.inject({ method: 'POST', url: '/api/junctions', payload: { id: 'A', name: 'A' } });
}
console.log('READY');
let n = 0;
const worker = async (w: number) => {
  for (;;) {
    const i = n++;
    const id = `crash-${w}-${i}`;
    const r = await app.inject({
      method: 'POST',
      url: '/api/telemetry/events',
      payload: { event_id: id, event_type: 'VEHICLE_ARRIVED', vehicle_id: id, vehicle_type: 'TRUCK', sequence_no: 1, timestamp: new Date().toISOString(), junction_id: 'A', direction: ['NORTH', 'EAST'][i % 2] },
    });
    if (r.statusCode === 200) console.log(`ACK ${id}`);
  }
};
await Promise.all(Array.from({ length: 20 }, (_, w) => worker(w)));
