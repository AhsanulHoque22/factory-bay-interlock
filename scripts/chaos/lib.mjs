// Shared helpers for the drills. Plain Node ESM, no dependencies.
// Server modes: MODE=podman (default if the image exists) runs localhost/bay-api;
// MODE=tsx runs `node --import tsx src/main.ts` from ./server on a temp DB (kill -9 as the crash).
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const IMAGE = process.env.IMAGE ?? 'localhost/bay-api';
/** Admin token the drills send as `Authorization: Bearer`. Set BAY_TOKEN to reuse one; otherwise a random one is generated and given to the server the drill starts. */
export const TOKEN = process.env.BAY_TOKEN || `drill-${randomBytes(18).toString('hex')}`;
// Drills hammer the API far above the production rate limits and need the plant simulator.
const serverEnv = {
  BAY_TOKENS: `drill:admin:${TOKEN}`,
  ENABLE_SIMULATOR_ENDPOINTS: 'true',
  RATE_LIMIT_ENABLED: process.env.RATE_LIMIT_ENABLED ?? 'false',
  LOG_LEVEL: 'warn',
};
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function pickMode() {
  if (process.env.MODE) return process.env.MODE;
  try { sh('podman', ['image', 'exists', IMAGE]); return 'podman'; } catch { return 'tsx'; }
}

const freePort = () => new Promise((res) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

/** A server whose data survives kill()+start(). */
export async function newServer() {
  const mode = pickMode();
  const id = `bay-drill-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  const port = await freePort();
  const dir = mode === 'tsx' ? mkdtempSync(join(tmpdir(), 'bay-')) : null;
  let child = null;
  const srv = {
    mode, base: `http://127.0.0.1:${port}`, name: id,
    async start() {
      if (mode === 'podman') {
        sh('podman', ['run', '-d', '--name', id, ...Object.entries(serverEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '-v', `${id}:/data`, '-p', `127.0.0.1:${port}:3000`, IMAGE]);
      } else {
        child = spawn('node', ['--import', 'tsx', 'src/main.ts'], {
          cwd: join(ROOT, 'server'), stdio: 'ignore',
          env: { ...process.env, ...serverEnv, PORT: String(port), HOST: '127.0.0.1', DB_PATH: join(dir, 'bay.db') },
        });
      }
      for (let i = 0; i < 300; i++) {
        try { const r = await fetch(`${srv.base}/api/health`); if (r.ok) return; } catch {}
        await sleep(100);
      }
      throw new Error('server did not become healthy in 30 s');
    },
    /** SIGKILL, no graceful shutdown. */
    kill() {
      if (mode === 'podman') { sh('podman', ['kill', '-s', 'KILL', id]); sh('podman', ['rm', '-f', id]); }
      else { child.kill('SIGKILL'); child = null; }
    },
    rssKb() {
      if (mode === 'podman') return Number(sh('podman', ['exec', id, 'sh', '-c', "grep VmRSS /proc/1/status | tr -dc 0-9"]));
      return Number(sh('sh', ['-c', `grep VmRSS /proc/${child.pid}/status | tr -dc 0-9`]));
    },
    cleanup() {
      try { if (mode === 'podman') { try { sh('podman', ['rm', '-f', id]); } catch {} try { sh('podman', ['volume', 'rm', '-f', id]); } catch {} } else { child?.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); } } catch {}
    },
  };
  return srv;
}

export function api(base) {
  const call = async (method, path, body) => {
    const t0 = performance.now();
    try {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json; try { json = JSON.parse(text); } catch { json = text; }
      return { status: r.status, json, ms: performance.now() - t0 };
    } catch (e) { return { status: 0, json: String(e), ms: performance.now() - t0 }; }
  };
  return {
    get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b),
    junction: (id) => call('GET', `/api/junctions/${id}`),
    createJunction: (id) => call('POST', '/api/junctions', { id, name: `Junction ${id}` }),
    controller: (id, behavior, delay_ms) => call('PUT', `/api/junctions/${id}/controller`, { behavior, ...(delay_ms ? { delay_ms } : {}) }),
    command: (id, command) => call('POST', `/api/junctions/${id}/commands`, { command }),
    history: (id, type) => call('GET', `/api/junctions/${id}/history?limit=500${type ? `&event_type=${type}` : ''}`),
    arrive: (junction_id, event_id, vehicle_id, direction, vehicle_type = 'TRUCK', sequence_no = 1) =>
      call('POST', '/api/telemetry/events', { event_id, event_type: 'VEHICLE_ARRIVED', vehicle_id, vehicle_type, sequence_no, timestamp: new Date().toISOString(), junction_id, direction }),
    clear: (junction_id, event_id, vehicle_id, vehicle_type = 'TRUCK', sequence_no = 2) =>
      call('POST', '/api/telemetry/events', { event_id, event_type: 'VEHICLE_CLEARED', vehicle_id, vehicle_type, sequence_no, timestamp: new Date().toISOString(), junction_id }),
  };
}

const lampsConflict = (s) => !!s && (s.NORTH !== 'RED' || s.SOUTH !== 'RED') && (s.EAST !== 'RED' || s.WEST !== 'RED');
/** Returns a violation string or null. Two perpendicular approaches both non-RED is a conflict. */
export function safetyViolation(snap) {
  if (!snap || typeof snap !== 'object') return null;
  if (lampsConflict(snap.desiredSignals)) return `desiredSignals conflict ${JSON.stringify(snap.desiredSignals)}`;
  if (lampsConflict(snap.actualSignals)) return `actualSignals conflict ${JSON.stringify(snap.actualSignals)}`;
  for (const [d, n] of Object.entries(snap.queues ?? {})) if (n < 0) return `negative queue ${d}=${n}`;
  return null;
}

/** Polls a junction at `everyMs`, records every snapshot, flags violations. */
export function sampler(a, ids, everyMs = 50) {
  const out = { samples: 0, violations: [], lat: [], last: {}, seen: [] };
  let on = true;
  const loop = async (id) => {
    while (on) {
      const r = await a.junction(id);
      if (r.status === 200) {
        out.samples++; out.lat.push(r.ms); out.last[id] = r.json;
        out.seen.push({ t: Date.now(), id, mode: r.json.mode, reason: r.json.modeReason, desired: r.json.desiredState, actual: r.json.actualState });
        const v = safetyViolation(r.json);
        if (v) out.violations.push({ t: new Date().toISOString(), id, v, snap: r.json });
      }
      await sleep(everyMs);
    }
  };
  const ps = ids.map(loop);
  out.stop = async () => { on = false; await Promise.all(ps); };
  return out;
}

export async function waitFor(fn, timeoutMs, everyMs = 50) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await sleep(everyMs);
  }
}

export function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

/** Collects assertions, prints a table, sets the exit code. */
export function report(title) {
  const rows = [];
  const r = {
    check(name, ok, detail = '') { rows.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  | ' + detail : ''}`); },
    info(s) { console.log(`INFO  ${s}`); },
    done() { const bad = rows.filter((x) => !x.ok).length; console.log(`\n${title}: ${rows.length - bad}/${rows.length} checks passed${bad ? `, ${bad} FAILED` : ''}`); process.exitCode = bad ? 1 : 0; },
  };
  return r;
}
