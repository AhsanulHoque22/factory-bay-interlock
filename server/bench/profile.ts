// In-process benchmark replaying scripts/chaos/load-drill.mjs: 2000 sends, 20% duplicate ids, 10% out-of-order,
// some EMERGENCY, concurrency 50, GET /api/junctions/:id polled every 100 ms. Zero deps.
// Run: cd server && npx tsx bench/profile.ts   (env: TOTAL, CONC, JUNCTIONS, DURABILITY)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app';
import { SystemClock } from '../src/infrastructure/clock';
import { openDb } from '../src/infrastructure/db';

const TOTAL = Number(process.env.TOTAL ?? 2000);
const CONC = Number(process.env.CONC ?? 50);
const NJ = Number(process.env.JUNCTIONS ?? 1);
const DUPS = Math.floor(TOTAL * 0.2);
const dir = mkdtempSync(join(tmpdir(), 'bay-bench-'));
const built = await buildApp({ clock: SystemClock, db: openDb(join(dir, 'bay.db')), logger: process.env.LOGGER === '1' });
const { app, store, controller, coordinator } = built as any;

// ---- per-phase wrappers (hrtime) ----
const phase: Record<string, { ns: bigint; n: number }> = {};
function wrap(obj: any, name: string, label: string) {
  const f = obj?.[name];
  if (typeof f !== 'function') return;
  obj[name] = function (this: any, ...a: unknown[]) {
    const t = process.hrtime.bigint();
    try { return f.apply(this, a); } finally {
      const p = (phase[label] ??= { ns: 0n, n: 0 }); p.ns += process.hrtime.bigint() - t; p.n++;
    }
  };
}
wrap(store, 'loadJunction', 'load/hydrate (SQL)');
wrap(store, 'transaction', 'transaction total (stmts+apply+COMMIT)');
for (const m of ['recordEvent', 'saveJunction', 'appendAudit']) wrap(store, m, `  stmt ${m}`);
wrap(controller, 'send', 'controller.send');
wrap(coordinator, 'view', 'snapshot build (view)');
wrap(store, 'listJunctions', 'GET list hydrate');
wrap(store, 'queryAudit', 'history query');

const ids = Array.from({ length: NJ }, (_, i) => String.fromCharCode(65 + i));
for (const id of ids) await app.inject({ method: 'POST', url: '/api/junctions', payload: { id, name: id } });

let seed = 42; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const DIRS = ['NORTH', 'SOUTH', 'EAST', 'WEST']; const types = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
type E = { kind: 'A' | 'C'; id: string; vid: string; dir: string; type: string; seq: number; j: string; dup?: boolean };
const chains: E[][] = []; let distinct = 0;
for (let v = 0; distinct < TOTAL - DUPS; v++) {
  const j = ids[v % ids.length]!; const vid = `veh-${v}`; const dir = DIRS[Math.floor(rnd() * 4)]!;
  const type = v % 150 === 7 ? 'EMERGENCY' : types[Math.floor(rnd() * 3)]!;
  const r = rnd();
  const arr: E = { kind: 'A', id: `ev-${v}-a`, vid, dir, type, seq: 1, j };
  const clr: E = { kind: 'C', id: `ev-${v}-c`, vid, dir, type, seq: 2, j };
  const chain = r < 0.1 ? [clr, arr] : r < 0.3 ? [arr] : [arr, clr];
  distinct += chain.length; chains.push(chain);
}
let budget = DUPS;
for (const c of chains) for (let i = 0; i < c.length && budget > 0; i++) if (rnd() < 0.3) { c.splice(i + 1, 0, { ...c[i]!, dup: true }); budget--; i++; }
for (const c of chains) for (let i = 0; i < c.length && budget > 0; i += 2) if (!c[i]!.dup && !c[i + 1]?.dup) { c.splice(i + 1, 0, { ...c[i]!, dup: true }); budget--; }

const body = (e: E) => ({
  event_id: e.id, event_type: e.kind === 'A' ? 'VEHICLE_ARRIVED' : 'VEHICLE_CLEARED', vehicle_id: e.vid, vehicle_type: e.type,
  sequence_no: e.seq, timestamp: new Date().toISOString(), junction_id: e.j, ...(e.kind === 'A' ? { direction: e.dir } : {}),
});
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0; };
const lat: number[] = []; const getLat: number[] = []; let non200 = 0, sent = 0, next = 0, stop = false;
const poll = (async () => { while (!stop) { for (const id of ids) { const t = performance.now(); const r = await app.inject({ method: 'GET', url: `/api/junctions/${id}` }); getLat.push(performance.now() - t); if (r.statusCode !== 200) non200++; } await new Promise((r) => setTimeout(r, 100)); } })();
const t0 = performance.now();
await Promise.all(Array.from({ length: CONC }, async () => {
  for (;;) {
    const c = chains[next++]; if (!c) return;
    for (const e of c) {
      const t = performance.now();
      const r = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: body(e) });
      lat.push(performance.now() - t); sent++;
      if (r.statusCode !== 200) non200++;
    }
  }
}));
const secs = (performance.now() - t0) / 1000;
stop = true; await poll;
const f = (n: number) => n.toFixed(1);
console.log(`sends=${sent} non200=${non200} in ${secs.toFixed(2)} s => ${(sent / secs).toFixed(0)} req/s (junctions=${NJ}, conc=${CONC}, DURABILITY=${process.env.DURABILITY ?? 'default'})`);
console.log(`POST p50=${f(pct(lat, 50))} p95=${f(pct(lat, 95))} p99=${f(pct(lat, 99))} max=${f(Math.max(...lat))} ms`);
console.log(`GET  p50=${f(pct(getLat, 50))} p95=${f(pct(getLat, 95))} p99=${f(pct(getLat, 99))} (${getLat.length} polls)`);
console.log('phase breakdown (total ms, calls, mean us/call):');
for (const [k, v] of Object.entries(phase)) console.log(`  ${k.padEnd(44)} ${(Number(v.ns) / 1e6).toFixed(0).padStart(7)} ms ${String(v.n).padStart(6)} calls ${(Number(v.ns) / 1e3 / v.n).toFixed(0).padStart(6)} us`);
if (typeof (coordinator as any).stats === 'function') console.log('stats', JSON.stringify((coordinator as any).stats()));
await app.close(); rmSync(dir, { recursive: true, force: true });
