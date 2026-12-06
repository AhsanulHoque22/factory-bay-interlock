import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { openDb } from '../../src/infrastructure/db';
import { ev, history } from '../helpers/app';
import { FakeClock } from '../helpers/fakeClock';

async function mk() {
  const clock = new FakeClock();
  const built = await buildApp({ clock, db: openDb(':memory:'), maintenance: { tombstoneRetentionMs: 60_000, eventRetentionMs: 120_000, every: 1 } });
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await built.app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.json() };
  };
  return { clock, call, built };
}

describe('maintenance: tombstone purge and processed_events pruning', () => {
  it('purges CLEARED records older than the window; a replay older than the window is then accepted', async () => {
    const { clock, call } = await mk();
    await call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await call('POST', '/api/telemetry/events', ev({ vehicle_id: 'old', event_type: 'VEHICLE_CLEARED', sequence_no: 5, event_id: 'c-old' }));
    await call('POST', '/api/telemetry/events', ev({ vehicle_id: 'act', direction: 'EAST', event_id: 'a1' }));
    // inside the window: tombstone still protects against the stale ARRIVED
    expect((await call('POST', '/api/telemetry/events', ev({ vehicle_id: 'old', sequence_no: 3, event_id: 'r1' }))).body.status).toBe('STALE_OUT_OF_ORDER_IGNORED');
    await clock.advance(61_000);
    await call('POST', '/api/telemetry/events', ev({ vehicle_id: 'poke', direction: 'EAST', event_id: 'poke1' })); // triggers maintenance
    const r = await call('POST', '/api/telemetry/events', ev({ vehicle_id: 'old', sequence_no: 3, event_id: 'r2', direction: 'NORTH' }));
    expect(r.body.status).toBe('ENQUEUED'); // documented tradeoff
    const s = (await call('GET', '/api/junctions/A')).body;
    expect(s.activeVehicles.map((v: any) => v.vehicleId).sort()).toEqual(['act', 'old', 'poke']); // ACTIVE records are never purged
  });

  it('prunes processed_events older than the retention window', async () => {
    const { clock, call, built } = await mk();
    await call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const e = ev({ vehicle_id: 'x', direction: 'EAST', event_id: 'dedupe-me' });
    expect((await call('POST', '/api/telemetry/events', e)).body.status).toBe('ENQUEUED');
    expect((await call('POST', '/api/telemetry/events', e)).body.status).toBe('DUPLICATE_IGNORED');
    await clock.advance(121_000);
    await call('POST', '/api/telemetry/events', ev({ vehicle_id: 'poke', direction: 'EAST', event_id: 'poke2' }));
    const n = (built.store as any).db.prepare('SELECT COUNT(*) c FROM processed_events WHERE event_id = ?').get('dedupe-me').c;
    expect(n).toBe(0);
  });
});
