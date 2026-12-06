import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { limitsFromEnv, maintenanceFromEnv } from '../../src/application/coordinator';
import { durabilityFromEnv, openDb } from '../../src/infrastructure/db';
import { Store, storeOptionsFromEnv } from '../../src/infrastructure/store';
import { makeJunction } from '../helpers/junction';

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe('environment configuration', () => {
  it('has sane defaults and reads every documented variable', () => {
    expect(maintenanceFromEnv()).toEqual({ tombstoneRetentionMs: 3_600_000, eventRetentionMs: 86_400_000, every: 200 });
    expect(limitsFromEnv()).toEqual({ maxQueuePerJunction: 500, controllerSendTimeoutMs: 2000, telemetryQueueFraction: 0.8 });
    expect(durabilityFromEnv({})).toBe('full');
    process.env.TOMBSTONE_RETENTION_MS = '10';
    process.env.EVENT_TTL_MS = '20';
    process.env.MAINTENANCE_EVERY = '3';
    process.env.MAX_QUEUE_PER_JUNCTION = '7';
    process.env.CONTROLLER_SEND_TIMEOUT_MS = '99';
    process.env.TELEMETRY_QUEUE_FRACTION = '0.8';
    expect(maintenanceFromEnv()).toEqual({ tombstoneRetentionMs: 10, eventRetentionMs: 20, every: 3 });
    expect(limitsFromEnv()).toEqual({ maxQueuePerJunction: 7, controllerSendTimeoutMs: 99, telemetryQueueFraction: 0.8 });
    expect(durabilityFromEnv({ DURABILITY: 'NORMAL' })).toBe('normal');
    process.env.MAX_BATCH = '5';
    process.env.WAL_LIMIT_BYTES = '1000';
    process.env.CHECKPOINT_EVERY_COMMITS = '2';
    process.env.AUDIT_ALARM_ROWS = '9';
    expect(storeOptionsFromEnv()).toEqual({ maxBatch: 5, walLimitBytes: 1000, checkpointEveryCommits: 2, auditAlarmRows: 9 });
  });

  it('rejects nonsense loudly instead of running with a surprise', () => {
    expect(() => durabilityFromEnv({ DURABILITY: 'fast' })).toThrow(/DURABILITY/);
    process.env.MAX_QUEUE_PER_JUNCTION = '-1';
    expect(() => limitsFromEnv()).toThrow(/MAX_QUEUE_PER_JUNCTION/);
    process.env.MAX_QUEUE_PER_JUNCTION = 'abc';
    expect(() => limitsFromEnv()).toThrow(/MAX_QUEUE_PER_JUNCTION/);
    process.env.MAX_QUEUE_PER_JUNCTION = '5';
    process.env.TELEMETRY_QUEUE_FRACTION = '1.5';
    expect(() => limitsFromEnv()).toThrow(/TELEMETRY_QUEUE_FRACTION/);
  });

  it('DURABILITY=normal in the environment is what openDb uses when no option is passed', () => {
    process.env.DURABILITY = 'normal';
    const db = openDb(':memory:');
    expect(db.pragma('synchronous', { simple: true })).toBe(1);
    process.env.DURABILITY = 'full';
    expect(openDb(':memory:').pragma('synchronous', { simple: true })).toBe(2);
  });

  it('Store picks up MAX_BATCH from the environment', async () => {
    process.env.MAX_BATCH = '2';
    const s = new Store(openDb(':memory:'));
    s.saveJunction(makeJunction('A'));
    const before = s.commitStats().commits;
    await Promise.all([1, 2, 3, 4].map((i) => s.stage(() => s.appendAudit({ junctionId: 'A', eventType: 'X', direction: null, mode: 'AUTOMATIC', desiredState: 'ALL_RED', actualState: 'ALL_RED', details: {}, createdAt: i })).durable));
    expect(s.commitStats().commits - before).toBe(2);
  });
});

describe('the critical section holds no external I/O', () => {
  it('Coordinator.critical contains exactly one await (the test seam) and the controller is only called after commit', () => {
    const src = readFileSync(join(__dirname, '../../src/application/coordinator.ts'), 'utf8');
    const body = src
      .slice(src.indexOf('private async critical'), src.indexOf('/** Post-commit, in staging order'))
      .replace(/\/\/.*$/gm, ''); // code only, no comments
    expect(body.match(/\bawait\b/g)).toHaveLength(1);
    expect(body).toContain('await this.deps.yieldInLock');
    expect(body).not.toMatch(/controller\.send|sendOne|setTimeout/);
  });
});
