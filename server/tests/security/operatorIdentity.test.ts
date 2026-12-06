import { describe, expect, it } from 'vitest';
import { makeSecureApp, TOKENS } from './helpers';

/** With auth on, the audit identity is the token's name. A body operator_id must never override it. */
describe('operator identity cannot be spoofed', () => {
  async function setup() {
    const t = await makeSecureApp();
    await t.call('POST', '/api/junctions', { token: TOKENS.admin, payload: { id: 'A', name: 'Junction A' } });
    return t;
  }

  it('an admin cannot take over an operator lease by claiming the operator id in the body', async () => {
    const t = await setup();
    const first = await t.call('POST', '/api/junctions/A/commands', { token: TOKENS.operator, payload: { command: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' } });
    expect(first.status).toBe(202);
    const spoof = await t.call('POST', '/api/junctions/A/commands', { token: TOKENS.admin, payload: { command: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operator_id: 'operator-client' } });
    expect(spoof.status).toBe(409);
    expect(spoof.body.error.code).toBe('LEASE_HELD');
    await t.app.close();
  });

  it('records the token name in the audit trail even when the body claims another identity', async () => {
    const t = await setup();
    await t.call('POST', '/api/junctions/A/commands', { token: TOKENS.operator, payload: { command: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operator_id: 'someone-else' } });
    const h = await t.call('GET', '/api/junctions/A/history?event_type=MANUAL_GRANTED', { token: TOKENS.viewer });
    const details = JSON.stringify(h.body.items.map((i: any) => i.details));
    expect(details).toContain('operator-client');
    expect(details).not.toContain('someone-else');
    await t.app.close();
  });

  it('keeps honouring body operator_id when authentication is disabled (dev mode)', async () => {
    const t = await makeSecureApp({ tokens: [] });
    await t.call('POST', '/api/junctions', { payload: { id: 'A', name: 'Junction A' } });
    const a = await t.call('POST', '/api/junctions/A/commands', { payload: { command: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operator_id: 'op1' } });
    expect(a.status).toBe(202);
    const b = await t.call('POST', '/api/junctions/A/commands', { payload: { command: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operator_id: 'op2' } });
    expect(b.status).toBe(409);
    await t.app.close();
  });
});
