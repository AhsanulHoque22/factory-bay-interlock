import { describe, expect, it } from 'vitest';
import { ev, makeApp } from '../helpers/app';

describe('DELETE /api/junctions/:id (close a junction)', () => {
  it('removes the junction, its queue and history, leaves the others alone, and allows the id to be reused', async () => {
    const t = await makeApp();
    for (const id of ['A', 'QA1']) expect((await t.call('POST', '/api/junctions', { id, name: `J ${id}` })).status).toBe(201);
    await t.call('POST', '/api/telemetry/events', ev({ junction_id: 'QA1', direction: 'EAST' }));
    await t.call('POST', '/api/telemetry/events', ev({ junction_id: 'A', direction: 'NORTH' }));

    const del = await t.call('DELETE', '/api/junctions/QA1');
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect(del.body).toEqual({ closed: true, id: 'QA1' });

    expect((await t.call('GET', '/api/junctions/QA1')).status).toBe(404);
    expect((await t.call('GET', '/api/junctions/QA1/history')).status).toBe(404);
    expect((await t.call('POST', '/api/telemetry/events', ev({ junction_id: 'QA1', direction: 'EAST' }))).status).toBe(404);
    const list = (await t.call('GET', '/api/junctions')).body;
    expect(list.map((j: any) => j.id)).toEqual(['A']);
    expect(list[0].queues.NORTH).toBe(1);

    const again = await t.call('DELETE', '/api/junctions/QA1');
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('JUNCTION_NOT_FOUND');

    const re = await t.call('POST', '/api/junctions', { id: 'QA1', name: 'Reborn' });
    expect(re.status).toBe(201);
    expect(re.body.queues.EAST).toBe(0);
  });
});
