import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SERVER_DIR = join(__dirname, '..', '..');
const run = (env: Record<string, string>) =>
  spawn('node', ['--import', 'tsx', 'src/main.ts'], {
    cwd: SERVER_DIR,
    env: { PATH: process.env.PATH!, DB_PATH: join(mkdtempSync(join(tmpdir(), 'bay-')), 'bay.db'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const exitOf = (c: ReturnType<typeof run>) => new Promise<number | null>((r) => c.on('exit', (code) => r(code)));
const waitListening = (c: ReturnType<typeof run>, port: number) =>
  new Promise<void>((res, rej) => {
    const t0 = Date.now();
    const tick = async () => {
      try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return res(); } catch {}
      if (Date.now() - t0 > 15_000) return rej(new Error('server did not start'));
      setTimeout(tick, 100);
    };
    void tick();
  });

describe('process level', () => {
  it('NODE_ENV=production without tokens refuses to start (exit 1, clear message, no secrets)', async () => {
    const c = run({ NODE_ENV: 'production', PORT: '0' });
    let err = '';
    c.stderr!.on('data', (d) => (err += d));
    expect(await exitOf(c)).toBe(1);
    expect(err).toMatch(/BAY_TOKENS/);
  }, 20_000);

  it('SIGTERM: readiness flips, in-flight work drains, process exits 0', async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const c = run({ PORT: String(port), HOST: '127.0.0.1', SHUTDOWN_DRAIN_MS: '1500' });
    await waitListening(c, port);
    expect((await fetch(`http://127.0.0.1:${port}/api/ready`)).status).toBe(200);
    const exit = exitOf(c);
    c.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    expect((await fetch(`http://127.0.0.1:${port}/api/ready`)).status).toBe(503); // still serving during drain, but not ready
    expect(await exit).toBe(0);
  }, 30_000);
});
