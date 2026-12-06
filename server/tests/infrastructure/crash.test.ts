import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { WriterLockError, openDb } from '../../src/infrastructure/db';
import { FakeClock } from '../helpers/fakeClock';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Spawns the writer, waits for `minAcks` acknowledged events, optionally probes while it runs, then SIGKILLs it. */
async function crashWriter(durability: 'full' | 'normal', minAcks: number, whileRunning?: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'bay-crash-'));
  dirs.push(dir);
  const file = join(dir, 'bay.db');
  const child = spawn('node', ['--import', 'tsx', join(__dirname, 'crashWriter.ts')], {
    env: { ...process.env, DB_PATH: file, DURABILITY: durability },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const acked: string[] = [];
  let ready = false;
  let buf = '';
  let probed = false;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('writer did not reach the ack target')), 30_000);
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const l of lines) {
        if (l === 'READY') ready = true;
        else if (l.startsWith('ACK ')) acked.push(l.slice(4));
      }
      if (ready && !probed && acked.length >= 20) {
        probed = true;
        whileRunning?.(file);
      }
      if (acked.length >= minAcks) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (c) => reject(new Error(`writer exited early (${c})`)));
  });
  child.removeAllListeners('exit');
  const exited = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await exited;
  return { file, acked };
}

describe.each(['full', 'normal'] as const)('kill -9 mid-write (DURABILITY=%s)', (durability) => {
  it('reopens clean, keeps every acknowledged event, and boot recovery forces ALL_RED', async () => {
    let lockError: unknown;
    const { file, acked } = await crashWriter(durability, 150, (f) => {
      try {
        openDb(f); // a second server on the same file must be refused while the first is alive
      } catch (e) {
        lockError = e;
      }
    });
    expect(lockError).toBeInstanceOf(WriterLockError);
    expect(String((lockError as Error).message)).toContain(file);

    // reopen: the lock died with the process, integrity is checked inside openDb (throws on corruption)
    const db = openDb(file);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    const have = new Set((db.prepare('SELECT event_id FROM processed_events').all() as Array<{ event_id: string }>).map((r) => r.event_id));
    const missing = acked.filter((id) => !have.has(id));
    expect(missing, 'acknowledged events that were lost').toEqual([]);
    // every processed event has its vehicle row and an audit row: nothing half-written
    const arrivals = (db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='VEHICLE_ARRIVED'").get() as { n: number }).n;
    const vehicles = (db.prepare("SELECT COUNT(*) AS n FROM junction_vehicles WHERE status='ACTIVE'").get() as { n: number }).n;
    expect(arrivals).toBe(have.size);
    expect(vehicles).toBe(have.size);

    const clock = new FakeClock(Date.now());
    const built = await buildApp({ clock, db });
    const snap = built.coordinator.get('A');
    expect(snap.desiredState).toBe('ALL_RED');
    expect(snap.mode).toBe('DEGRADED');
    expect(snap.queues.NORTH + snap.queues.EAST).toBe(have.size); // the queue survived the crash
    await clock.advance(20_000);
    expect(built.coordinator.get('A').mode).not.toBe('DEGRADED');
    const types = built.store.queryAudit('A', { limit: 500 }).items.map((i) => i.eventType);
    expect(types).toEqual(expect.arrayContaining(['CRASH_RECOVERY_STARTED', 'CRASH_RECOVERY_COMPLETE']));
    await built.app.close();
    new Database(file).close();
  }, 60_000);
});
