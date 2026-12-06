import { describe, expect, it } from 'vitest';
import { QueueFullError } from '../../src/application/coordinator';
import type { Coordinator } from '../../src/application/coordinator';
import { arrive, makeCoord } from '../helpers/coord';

const settle = () => new Promise((r) => setImmediate(r));
type T = Awaited<ReturnType<typeof makeCoord>>;
const timersFor = (c: Coordinator, id: string): number => (c as any).timers.byKey.get(id)?.size ?? 0;
const failCommits = (t: T, n: { left: number }) => {
  const ex = t.db.exec.bind(t.db);
  (t.db as any).exec = (sql: string) => {
    if (n.left > 0 && sql === 'COMMIT') {
      n.left--;
      try { ex('ROLLBACK'); } catch { /* already rolled back */ }
      throw new Error('SQLITE_IOERR');
    }
    return ex(sql);
  };
};

describe('finding 1: control inputs are never dropped', () => {
  it('an ACK_TIMEOUT that fires while the junction queue is full still runs and degrades the junction', async () => {
    let hold: Promise<void> | null = null;
    const t = await makeCoord({ junctions: ['A'], deps: { limits: { maxQueuePerJunction: 4 }, yieldInLock: () => hold ?? Promise.resolve() } });
    await t.clock.advance(3000);
    t.controller.setBehavior('A', { behavior: 'OFFLINE' });
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' });
    expect(t.coord.get('A').pendingCommand).not.toBeNull();
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const flood = Array.from({ length: 8 }, () => t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' }).catch((e) => e));
    await settle();
    await t.clock.advance(5000); // the ACK_TIMEOUT fires into a full queue
    hold = null;
    release();
    const res = await Promise.all(flood);
    expect(res.some((r) => r instanceof QueueFullError)).toBe(true);
    await t.clock.advance(100);
    expect(t.coord.get('A').mode).toBe('DEGRADED');
  });

  it('a timer-driven step whose COMMIT fails is retried: the junction still degrades', async () => {
    const t = await makeCoord({ file: true, junctions: ['A'] });
    await t.clock.advance(3000);
    t.controller.setBehavior('A', { behavior: 'OFFLINE' });
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' });
    failCommits(t, { left: 1 });
    await t.clock.advance(4000);
    await t.clock.advance(30_000);
    const s = t.coord.get('A');
    expect(s.mode).toBe('DEGRADED');
    expect(s.pendingCommand === null || timersFor(t.coord, 'A') > 0).toBe(true);
  });

  it('traffic classes: ordinary telemetry is limited to the fraction, while EMERGENCY, RETURN_TO_AUTOMATIC and an ACK get through a full queue', async () => {
    let hold: Promise<void> | null = null;
    const t = await makeCoord({ junctions: ['A'], deps: { limits: { maxQueuePerJunction: 10, telemetryQueueFraction: 0.5 }, yieldInLock: () => hold ?? Promise.resolve() } });
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const flood = Array.from({ length: 12 }, () => t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' }).catch((e) => e));
    await settle();
    const extra = await t.coord.ingestTelemetry({ ...arrive(), junctionId: 'A' }).catch((e) => e);
    expect(extra).toBeInstanceOf(QueueFullError);
    expect((extra as QueueFullError).limit).toBe(5);
    const emergency = t.coord.ingestTelemetry({ ...arrive({ vehicleType: 'EMERGENCY', direction: 'WEST' }), junctionId: 'A' });
    const operator = t.coord.operate('A', { command: 'RETURN_TO_AUTOMATIC' });
    const ack = t.coord.handleReply('A', { commandId: 'nope', result: 'ACK', reportedState: 'ALL_RED' });
    hold = null;
    release();
    expect((await emergency).status).toBe('ENQUEUED');
    expect((await operator).accepted).toBe(true);
    expect((await ack).code).toBeDefined();
    const res = await Promise.all(flood);
    expect(res.filter((r) => r instanceof QueueFullError).length).toBe(7);
  });
});

describe('finding 2: a synchronous flush inside stage()', () => {
  it('with maxBatch 1 and one failing COMMIT, memory equals disk afterwards and the request fails cleanly', async () => {
    const t = await makeCoord({ file: true, junctions: ['A'], store: { maxBatch: 1 } });
    await t.clock.advance(3000);
    failCommits(t, { left: 1 });
    const err = await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    const mem = t.coord.get('A');
    const disk = t.coord.view(t.store.loadJunction('A', { activeOnly: true })!);
    expect(mem.queues).toEqual(disk.queues);
    expect(mem.queues.NORTH).toBe(0);
    expect(mem.pendingCommand).toEqual(disk.pendingCommand);
    expect(mem.desiredState).toBe(disk.desiredState);
    expect((await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' })).status).toBe('ENQUEUED');
  });
});

describe('finding 3: no false writer conflict after a rolled-back stage', () => {
  it('appendAudit throwing once after saveJunction does not fence the store', async () => {
    const t = await makeCoord({ file: true, junctions: ['A'] });
    const real = t.store.appendAudit.bind(t.store);
    let armed = true;
    t.store.appendAudit = ((a: Parameters<typeof real>[0]) => {
      if (armed && a.eventType === 'VEHICLE_ARRIVED') { armed = false; throw new Error('SQLITE_FULL'); }
      return real(a);
    }) as typeof real;
    const first = await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' }).catch((e) => e);
    expect(first).toBeInstanceOf(Error);
    expect((first as any).code).not.toBe('WRITER_CONFLICT');
    expect((await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' })).status).toBe('ENQUEUED');
    expect(t.coord.stats().fenced).toBe(false);
    expect(t.store.isFenced).toBe(false);
  });
});

describe('finding 5: committed marker and no vanishing junctions', () => {
  it('the snapshot says committed:false while its write is staged and true after the COMMIT', async () => {
    const t = await makeCoord({ junctions: ['A'] });
    expect(t.coord.get('A').committed).toBe(true);
    const p = t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(t.coord.get('A').committed).toBe(false);
    await p;
    expect(t.coord.get('A').committed).toBe(true);
  });

  it('if the reload after a failed COMMIT also fails, the junction stays listed with its last committed state', async () => {
    const t = await makeCoord({ file: true, junctions: ['A'] });
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' });
    failCommits(t, { left: 1 });
    t.store.loadJunction = (() => { throw new Error('read failed'); }) as any;
    await t.coord.ingestTelemetry({ ...arrive({ direction: 'NORTH' }), junctionId: 'A' }).catch(() => undefined);
    expect(t.coord.list().map((s) => s.id)).toEqual(['A']);
    expect(t.coord.get('A').queues).toMatchObject({ EAST: 1, NORTH: 0 });
  });
});

describe('finding 6: maintenance covers quiet junctions', () => {
  it('the purge triggered by one busy junction also removes the old tombstones of a quiet one', async () => {
    const t = await makeCoord({ file: true, junctions: ['A', 'B'], deps: { maintenance: { tombstoneRetentionMs: 1000, eventRetentionMs: 1000, every: 5 } } });
    await t.coord.ingestTelemetry({ event: { eventId: 'q1', type: 'VEHICLE_CLEARED', vehicleId: 'old', vehicleType: 'TRUCK', sequenceNo: 2, timestamp: 't' }, payload: { q: 1 }, junctionId: 'B' });
    const count = () => (t.db.prepare("SELECT COUNT(*) AS n FROM junction_vehicles WHERE junction_id='B'").get() as { n: number }).n;
    expect(count()).toBe(1);
    t.clock.now += 5000;
    for (let i = 0; i < 6; i++) await t.coord.ingestTelemetry({ ...arrive({ direction: 'EAST' }), junctionId: 'A' });
    expect(count()).toBe(0);
  });
});

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

describe.each([1, 2, 3, 5, 8, 13, 21, 34])('property: no stranded junction after faults, seed %i', (seed) => {
  it('with random commit failures and queue-full rejections, after quiescence nothing is pending or mid-transition without a timer', async () => {
    const rnd = mulberry32(seed);
    const t = await makeCoord({
      file: true,
      junctions: ['A', 'B', 'C'],
      store: { maxBatch: 1 + Math.floor(rnd() * 4) },
      deps: { limits: { maxQueuePerJunction: 6 }, yieldInLock: async () => { if (rnd() < 0.5) await settle(); } },
    });
    const ex = t.db.exec.bind(t.db);
    let faults = true;
    (t.db as any).exec = (sql: string) => {
      if (faults && sql === 'COMMIT' && rnd() < 0.15) {
        try { ex('ROLLBACK'); } catch { /* ignore */ }
        throw new Error('SQLITE_IOERR');
      }
      return ex(sql);
    };
    const ids = ['A', 'B', 'C'];
    for (let round = 0; round < 25; round++) {
      const burst = Array.from({ length: 1 + Math.floor(rnd() * 14) }, () => {
        const dir = (['NORTH', 'SOUTH', 'EAST', 'WEST'] as const)[Math.floor(rnd() * 4)]!;
        const type = rnd() < 0.1 ? 'EMERGENCY' : 'TRUCK';
        return t.coord.ingestTelemetry({ ...arrive({ direction: dir, vehicleType: type }), junctionId: ids[Math.floor(rnd() * 3)]! }).catch(() => undefined);
      });
      if (rnd() < 0.3) t.controller.setBehavior(ids[Math.floor(rnd() * 3)]!, { behavior: (['AUTO_ACK', 'OFFLINE', 'ALWAYS_NACK', 'AUTO_ACK'] as const)[Math.floor(rnd() * 4)]! });
      await t.clock.advance(Math.floor(rnd() * 4000));
      await Promise.all(burst);
    }
    faults = false;
    for (const id of ids) t.controller.setBehavior(id, { behavior: 'AUTO_ACK' });
    await t.clock.advance(300_000);
    await t.clock.advance(300_000);
    for (const id of ids) {
      const s = t.coord.get(id);
      const st = (t.coord as any).states.get(id);
      const mustHaveTimer = s.pendingCommand !== null || st.desired !== st.actual || /YELLOW/.test(st.desired) || s.mode === 'DEGRADED' && s.modeReason === 'RECOVERY';
      expect(!mustHaveTimer || timersFor(t.coord, id) > 0, `${id} stranded: ${JSON.stringify({ mode: s.mode, pending: s.pendingCommand, desired: s.desiredState, actual: s.actualState })}`).toBe(true);
      // A latched DEGRADED (NACK / ACK_TIMEOUT) is a legitimate resting state, but it must be recoverable by the operator.
      if (s.mode === 'DEGRADED' && s.modeReason !== 'RECOVERY' && s.pendingCommand === null) await t.coord.operate(id, { command: 'RETURN_TO_AUTOMATIC' });
      await t.clock.advance(30_000);
      const after = t.coord.get(id);
      expect(after.mode, `${id} did not return to AUTOMATIC: ${JSON.stringify([after.mode, after.modeReason, after.pendingCommand])}`).toBe('AUTOMATIC');
      const stAfter = (t.coord as any).states.get(id);
      expect(after.pendingCommand === null || timersFor(t.coord, id) > 0 || stAfter.desired === stAfter.actual, `${id} stranded after recovery`).toBe(true);
    }
  }, 60_000);
});
