import { describe, expect, it } from 'vitest';
import { QueueFullError } from '../../src/application/coordinator';
import { getStats, resetStats } from '../../src/application/stats';
import { StoreConflictError } from '../../src/infrastructure/store';
import { arrive, makeCoord } from '../helpers/coord';

describe('bounded per-junction queue', () => {
  it('rejects the request past the limit with a typed 503 JUNCTION_BUSY, and the others complete untouched', async () => {
    resetStats();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = await makeCoord({ junctions: ['A', 'B'], deps: { limits: { maxQueuePerJunction: 3, telemetryQueueFraction: 1 }, yieldInLock: (id) => (id === 'A' ? gate : Promise.resolve()) } });
    const first = [1, 2, 3].map(() => t.coord.ingestTelemetry({ ...arrive(), junctionId: 'A' }));
    await new Promise((r) => setImmediate(r));
    const err = await t.coord.ingestTelemetry({ ...arrive(), junctionId: 'A' }).catch((e) => e);
    expect(err).toBeInstanceOf(QueueFullError);
    expect(err).toMatchObject({ status: 503, code: 'JUNCTION_BUSY', junctionId: 'A', limit: 3 });
    // another junction is unaffected
    expect((await t.coord.ingestTelemetry({ ...arrive(), junctionId: 'B' })).status).toBe('ENQUEUED');
    release();
    expect((await Promise.all(first)).map((r) => r.status)).toEqual(['ENQUEUED', 'ENQUEUED', 'ENQUEUED']);
    expect(t.coord.get('A').queues.EAST).toBe(3); // the rejected one left no trace
    expect(getStats().rejectedBusy).toBe(1);
    expect(getStats().queueDepthMax).toBe(3);
    expect(t.coord.stats().queues).toEqual({});
    // the slot is free again
    expect((await t.coord.ingestTelemetry({ ...arrive(), junctionId: 'A' })).status).toBe('ENQUEUED');
  });

  it('the transport mapping: the error is an AppError with status 503 (the existing handler returns it as-is)', async () => {
    const e = new QueueFullError('A', 5, 5);
    expect(e.status).toBe(503);
    expect(e.code).toBe('JUNCTION_BUSY');
  });
});

describe('mutex wait histogram', () => {
  it('requests queued behind a slow critical section record a non-trivial wait', async () => {
    resetStats();
    const t = await makeCoord({ junctions: ['A'], deps: { yieldInLock: () => new Promise((r) => setTimeout(r, 15)) } });
    resetStats();
    await Promise.all([1, 2, 3].map(() => t.coord.ingestTelemetry({ ...arrive(), junctionId: 'A' })));
    const h = getStats().mutexWaitMs;
    expect(h.count).toBe(3);
    expect(h.maxMs).toBeGreaterThanOrEqual(25); // the third waited for two 15 ms holders
    expect(Object.values(h.buckets).reduce((a, b) => a + b, 0)).toBe(3);
  });
});

describe('controller sends cannot hold the lock', () => {
  it('a hung (never-settling) send is abandoned after the timeout: audit row, counter, and the junction keeps serving', async () => {
    resetStats();
    const t = await makeCoord({ junctions: ['A'], deps: { limits: { controllerSendTimeoutMs: 500 } } });
    (t.controller as any).send = () => new Promise(() => undefined); // a PLC that never answers
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' });
    await t.clock.advance(2000); // the all-red hold ends: the engine SENDs NS_GREEN into the hung controller
    // while the send hangs, another request is served immediately: the lock is not held
    const t0 = Date.now();
    expect((await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' })).status).toBe('ENQUEUED');
    expect(Date.now() - t0).toBeLessThan(500);
    await t.clock.advance(600);
    const rows = t.store.queryAudit('A', { eventType: 'COMMAND_SEND_FAILED' }).items;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details.error).toMatch(/timed out after 500 ms/);
    expect(getStats().controllerSendTimeouts).toBe(1);
  });

  it('a rejected send promise is audited without waiting for the timeout', async () => {
    const t = await makeCoord({ junctions: ['A'] });
    (t.controller as any).send = () => Promise.reject(new Error('link down'));
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' });
    await t.clock.advance(2000);
    const rows = t.store.queryAudit('A', { eventType: 'COMMAND_SEND_FAILED' }).items;
    expect(rows.map((r) => r.details.error)).toEqual(['link down']);
  });

  it('a promise that settles in time cancels its timeout (no phantom failure)', async () => {
    const t = await makeCoord({ junctions: ['A'], deps: { limits: { controllerSendTimeoutMs: 500 } } });
    (t.controller as any).send = () => Promise.resolve();
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' });
    await t.clock.advance(2000);
    await t.clock.advance(600);
    expect(t.store.queryAudit('A', { eventType: 'COMMAND_SEND_FAILED' }).items).toHaveLength(0);
  });
});

describe('a failed COMMIT', () => {
  it('rejects the batch, runs none of its effects, reloads the committed state, and later requests succeed', async () => {
    const t = await makeCoord({ file: true, junctions: ['A'] });
    const sends: string[] = [];
    const realSend = t.controller.send.bind(t.controller);
    t.controller.send = (id, c, s) => (sends.push(s), realSend(id, c, s));
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' }); // committed
    const realExec = t.db.exec.bind(t.db);
    let armed = true;
    (t.db as any).exec = (sql: string) => {
      if (armed && sql === 'COMMIT') throw new Error('disk full');
      return realExec(sql);
    };
    const results = await Promise.allSettled([1, 2, 3].map(() => t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' })).flat());
    armed = false;
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(t.coord.get('A').queues).toMatchObject({ EAST: 1, NORTH: 0 }); // memory reloaded from the committed state
    expect(sends).toEqual([]); // nothing was sent for rolled-back work
    expect(t.store.queryAudit('A', { eventType: 'VEHICLE_ARRIVED' }).items).toHaveLength(1);
    expect((await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' })).status).toBe('ENQUEUED');
    expect(t.coord.get('A').queues.NORTH).toBe(1);
    expect(getStats().failedCommits).toBeGreaterThan(0);
  });
});

describe('a second writer', () => {
  it('fences this process: 503 WRITER_CONFLICT, onFatal called once, all later writes refused, reads still served', async () => {
    resetStats();
    const fatal: Error[] = [];
    const t = await makeCoord({ file: true, junctions: ['A'], deps: { onFatal: (e) => fatal.push(e) } });
    t.db.prepare('UPDATE junctions SET version = version + 7 WHERE id = ?').run('A'); // another process wrote
    const err = await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: 'WRITER_CONFLICT' });
    expect(fatal).toHaveLength(1);
    expect(fatal[0]).toBeInstanceOf(StoreConflictError);
    await expect(t.coord.ingestTelemetry({ ...arrive(), junctionId: 'A' })).rejects.toMatchObject({ code: 'WRITER_CONFLICT' });
    await expect(t.coord.createJunction('Z', 'Z')).rejects.toMatchObject({ code: 'WRITER_CONFLICT' });
    expect(t.coord.get('A').id).toBe('A');
    expect(t.coord.stats().fenced).toBe(true);
    expect(getStats().writerConflicts).toBe(1);
  });
});
