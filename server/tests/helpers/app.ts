import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type BuiltApp } from '../../src/app';
import { openDb } from '../../src/infrastructure/db';
import { FakeClock } from './fakeClock';

export interface TestApp extends BuiltApp {
  clock: FakeClock;
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown): Promise<{ status: number; body: any }>;
}

export function tmpDbFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'bay-')), 'bay.db');
}

export async function makeApp(opts: { file?: string; clock?: FakeClock } = {}): Promise<TestApp> {
  const clock = opts.clock ?? new FakeClock();
  // guard:false: these tests simulate a crash by reopening the file in the SAME process without closing it; the
  // single-writer guard is covered by storeDurability.test.ts and the child-process crash test.
  const db = openDb(opts.file ?? ':memory:', { guard: false });
  const built = await buildApp({ clock, db });
  return Object.assign(built, {
    clock,
    async call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
      const res = await built.app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    },
  });
}

let n = 0;
export const ev = (over: Record<string, unknown> = {}) => ({
  event_id: `e${++n}`,
  event_type: 'VEHICLE_ARRIVED',
  vehicle_id: `v${n}`,
  vehicle_type: 'TRUCK',
  sequence_no: 1,
  timestamp: '2026-12-07T09:00:00Z',
  junction_id: 'A',
  direction: 'NORTH',
  ...over,
});

export async function history(t: TestApp, id = 'A', q = '') {
  const r = await t.call('GET', `/api/junctions/${id}/history?limit=500${q}`);
  return r.body.items as Array<{ id: number; eventType: string; details: any; createdAt: number; mode: string; direction: string | null }>;
}
