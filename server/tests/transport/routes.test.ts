import { describe, expect, it } from 'vitest';
import { ev, history, makeApp } from '../helpers/app';

describe('junction CRUD', () => {
  it('creates, auto-assigns ids, rejects duplicates, 404s, matches the snapshot contract', async () => {
    const t = await makeApp();
    const a = await t.call('POST', '/api/junctions', { name: 'First' });
    expect(a.status).toBe(201);
    expect(a.body.id).toBe('A');
    expect((await t.call('POST', '/api/junctions', { name: 'Second' })).body.id).toBe('B');
    const dup = await t.call('POST', '/api/junctions', { id: 'A', name: 'x' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('JUNCTION_EXISTS');
    expect((await t.call('GET', '/api/junctions')).body).toHaveLength(2);
    const nf = await t.call('GET', '/api/junctions/NOPE');
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe('JUNCTION_NOT_FOUND');
    expect(Object.keys(a.body).sort()).toEqual(
      ['actualSignals', 'actualState', 'activeVehicles', 'committed', 'controller', 'controllerStatus', 'desiredSignals', 'desiredState', 'id', 'manual', 'mode', 'modeReason', 'name', 'pendingCommand', 'queues', 'scores', 'serverTime', 'updatedAt'].sort(),
    );
    expect(a.body).toMatchObject({
      mode: 'AUTOMATIC',
      modeReason: null,
      controllerStatus: 'ONLINE',
      desiredState: 'ALL_RED',
      actualState: 'ALL_RED',
      desiredSignals: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
      queues: { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 },
      activeVehicles: [],
      scores: { NS: { score: 0, maxWaitSec: 0 }, EW: { score: 0, maxWaitSec: 0 } },
      manual: null,
      pendingCommand: null,
      controller: { behavior: 'AUTO_ACK', delayMs: 200 },
      serverTime: t.clock.nowMs(),
    });
  });

  it('active vehicle entries carry direction, type, arrivedAt and waitSec', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    await t.call('PUT', '/api/junctions/A/controller', { behavior: 'MANUAL_ACK' });
    await t.call('POST', '/api/telemetry/events', ev({ vehicle_id: 'F2', vehicle_type: 'FORKLIFT', direction: 'EAST' }));
    const arrived = t.clock.nowMs();
    await t.clock.advance(1500);
    const s = (await t.call('GET', '/api/junctions/A')).body;
    expect(s.activeVehicles).toEqual([{ vehicleId: 'F2', direction: 'EAST', vehicleType: 'FORKLIFT', arrivedAt: arrived, waitSec: 1 }]);
    expect(s.queues.EAST).toBe(1);
    expect(s.scores.EW.score).toBeGreaterThan(0);
  });

  it('invalid junction bodies are 400 INVALID_PAYLOAD', async () => {
    const t = await makeApp();
    for (const body of [{}, { name: '' }, { name: 'x'.repeat(41) }, { id: 'bad id!', name: 'x' }, { id: 'A'.repeat(13), name: 'x' }]) {
      const r = await t.call('POST', '/api/junctions', body);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('INVALID_PAYLOAD');
    }
  });
});

describe('validation and errors', () => {
  it('telemetry 400s', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const { direction: _d, ...noDir } = ev();
    const bad = [
      noDir,
      ev({ sequence_no: -1 }),
      ev({ sequence_no: 1.5 }),
      ev({ vehicle_type: 'BIKE' }),
      ev({ event_type: 'NOPE' }),
      ev({ event_id: '' }),
      ev({ direction: 'UP' }),
      { nonsense: true },
    ];
    for (const b of bad) {
      const r = await t.call('POST', '/api/telemetry/events', b);
      expect(r.status, JSON.stringify(b)).toBe(400);
      expect(r.body.error.code).toBe('INVALID_PAYLOAD');
    }
  });

  it('malformed JSON is 400 with the error body shape; unknown route is 404', async () => {
    const t = await makeApp();
    const r = await t.app.inject({ method: 'POST', url: '/api/telemetry/events', payload: '{bad', headers: { 'content-type': 'application/json' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('INVALID_PAYLOAD');
    const nf = await t.app.inject({ method: 'GET', url: '/api/nothing' });
    expect(nf.statusCode).toBe(404);
    expect(nf.json().error.code).toBeTypeOf('string');
  });

  it('raw state writes are rejected', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (const k of ['state', 'signals', 'desired_state', 'actual_state']) {
      const r = await t.call('POST', '/api/junctions/A/commands', { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', [k]: 'NS_GREEN' });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('RAW_STATE_WRITE_REJECTED');
    }
    expect((await t.call('GET', '/api/junctions/A')).body.desiredState).toBe('ALL_RED');
  });

  it('command validation and 404s', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (const b of [{}, { command: 'EXPLODE' }, { command: 'MANUAL_GREEN_REQUEST' }, { command: 'MANUAL_GREEN_REQUEST', phase: 'XX' }, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', ttl_seconds: -5 }, { command: 'MANUAL_GREEN_REQUEST', phase: 'NS', direction: 'EAST' }]) {
      const r = await t.call('POST', '/api/junctions/A/commands', b);
      expect(r.status, JSON.stringify(b)).toBe(400);
      expect(r.body.error.code).toBe('INVALID_PAYLOAD');
    }
    expect((await t.call('POST', '/api/junctions/Q/commands', { command: 'RETURN_TO_AUTOMATIC' })).status).toBe(404);
    expect((await t.call('PUT', '/api/junctions/Q/controller', { behavior: 'OFFLINE' })).status).toBe(404);
    expect((await t.call('PUT', '/api/junctions/A/controller', { behavior: 'WAT' })).status).toBe(400);
    expect((await t.call('GET', '/api/junctions/Q/history')).status).toBe(404);
    expect((await t.call('POST', '/api/controller/ack', { junction_id: 'A', command_id: 'x', result: 'ACK' })).status).toBe(400);
  });

  it('controller PUT returns the snapshot with the behaviour and delay', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    const r = await t.call('PUT', '/api/junctions/A/controller', { behavior: 'SLOW_ACK' });
    expect(r.body.controller).toEqual({ behavior: 'SLOW_ACK', delayMs: 4000 });
    const r2 = await t.call('PUT', '/api/junctions/A/controller', { behavior: 'AUTO_ACK', delay_ms: 50 });
    expect(r2.body.controller).toEqual({ behavior: 'AUTO_ACK', delayMs: 50 });
  });
});

describe('history and health', () => {
  it('filters, newest first, before_id pagination', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    for (let i = 0; i < 5; i++) await t.call('POST', '/api/telemetry/events', ev({ direction: 'EAST' }));
    await t.call('POST', '/api/telemetry/events', ev({ direction: 'WEST' }));
    const east = (await t.call('GET', '/api/junctions/A/history?event_type=VEHICLE_ARRIVED&direction=EAST')).body.items;
    expect(east).toHaveLength(5);
    expect(east.every((i: any) => i.direction === 'EAST' && i.junctionId === 'A')).toBe(true);
    expect(east[0].id).toBeGreaterThan(east[1].id);
    const p1 = (await t.call('GET', '/api/junctions/A/history?limit=2')).body;
    expect(p1.items).toHaveLength(2);
    expect(p1.nextBeforeId).toBe(p1.items[1].id);
    const p2 = (await t.call('GET', `/api/junctions/A/history?limit=2&before_id=${p1.nextBeforeId}`)).body;
    expect(p2.items[0].id).toBeLessThan(p1.items[1].id);
    expect((await t.call('GET', '/api/junctions/A/history?mode=AUTOMATIC&limit=1')).body.items[0].mode).toBe('AUTOMATIC');
    expect((await t.call('GET', '/api/junctions/A/history?limit=abc')).status).toBe(400);
    expect((await history(t)).some((h) => h.eventType === 'JUNCTION_CREATED')).toBe(true);
  });

  it('health', async () => {
    const t = await makeApp();
    await t.call('POST', '/api/junctions', { id: 'A', name: 'A' });
    t.clock.now += 12_000;
    expect((await t.call('GET', '/api/health')).body).toEqual({ status: 'ok', junctions: 1, uptimeSec: 12, auth: 'disabled' });
  });
});
