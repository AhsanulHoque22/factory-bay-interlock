// Load drill: 2000 telemetry sends (20% duplicates, 10% out-of-order vehicles, a few EMERGENCY), concurrency 50,
// with GET /api/junctions/A polled every 100 ms in parallel.
import { newServer, api, sampler, sleep, pct, report } from './lib.mjs';

const R = report('load-drill');
const srv = await newServer();
try {
  await srv.start();
  const a = api(srv.base);
  await a.createJunction('A');
  R.info(`mode=${srv.mode}`);
  const TOTAL = 2000, DUPS = 400, DIRS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
  // Deterministic PRNG so a failing run can be replayed.
  let seed = 42; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  // Build per-vehicle chains. Each chain is sent sequentially; chains run in parallel.
  const chains = []; let distinct = 0;
  const types = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
  for (let v = 0; distinct < TOTAL - DUPS; v++) {
    const vid = `veh-${v}`, dir = DIRS[Math.floor(rnd() * 4)];
    const type = v % 150 === 7 ? 'EMERGENCY' : types[Math.floor(rnd() * 3)];
    const r = rnd(); const chain = [];
    const arr = { kind: 'A', id: `ev-${v}-a`, vid, dir, type, seq: 1 };
    const clr = { kind: 'C', id: `ev-${v}-c`, vid, dir, type, seq: 2 };
    if (r < 0.10) chain.push(clr, arr);        // out of order: CLEARED seq2 first, then ARRIVED seq1
    else if (r < 0.30) chain.push(arr);        // stays queued
    else chain.push(arr, clr);
    for (const e of chain) { e.expect = null; distinct++; }
    chains.push(chain);
  }
  // add duplicate re-sends right after originals (original has completed by then, same chain)
  let dupBudget = DUPS;
  for (const chain of chains) for (let i = 0; i < chain.length && dupBudget > 0; i++) if (rnd() < 0.3) { chain.splice(i + 1, 0, { ...chain[i], dup: true }); dupBudget--; i++; }
  for (const chain of chains) for (let i = 0; i < chain.length && dupBudget > 0; i += 2) if (!chain[i].dup && !chain[i + 1]?.dup) { chain.splice(i + 1, 0, { ...chain[i], dup: true }); dupBudget--; }
  const sends = chains.flat();
  const smp = sampler(a, ['A'], 100);
  const results = []; const latency = []; let next = 0;
  const t0 = performance.now();
  const worker = async () => {
    for (;;) {
      const c = chains[next++]; if (!c) return;
      for (const e of c) {
        const r = e.kind === 'A' ? await a.arrive('A', e.id, e.vid, e.dir, e.type, e.seq) : await a.clear('A', e.id, e.vid, e.type, e.seq);
        latency.push(r.ms); results.push({ e, r });
      }
    }
  };
  await Promise.all(Array.from({ length: 50 }, worker));
  const secs = (performance.now() - t0) / 1000;
  await sleep(300);
  await smp.stop();
  const non200 = results.filter((x) => x.r.status !== 200);
  const fivexx = results.filter((x) => x.r.status >= 500 || x.r.status === 0);
  R.info(`sends=${results.length} (distinct ${new Set(results.map((x) => x.e.id)).size}) in ${secs.toFixed(1)} s => ${(results.length / secs).toFixed(0)} req/s`);
  R.info(`POST telemetry latency ms: p50=${pct(latency, 50).toFixed(1)} p95=${pct(latency, 95).toFixed(1)} p99=${pct(latency, 99).toFixed(1)} max=${Math.max(...latency).toFixed(1)}`);
  R.info(`GET junction latency ms (${smp.lat.length} polls): p50=${pct(smp.lat, 50).toFixed(1)} p95=${pct(smp.lat, 95).toFixed(1)} p99=${pct(smp.lat, 99).toFixed(1)}`);
  R.check('zero 5xx / transport errors', fivexx.length === 0, `5xx=${fivexx.length} non-200=${non200.length}` + (non200[0] ? ' first=' + JSON.stringify(non200[0].r.json) : ''));
  // per distinct id: exactly one first-time outcome, all dups DUPLICATE_IGNORED
  const byId = new Map();
  for (const { e, r } of results) { (byId.get(e.id) ?? byId.set(e.id, []).get(e.id)).push({ dup: !!e.dup, s: r.json?.status }); }
  let badOnce = 0, badDup = 0, firstDetail = '';
  const counts = {};
  for (const [id, list] of byId) {
    const firsts = list.filter((x) => !x.dup);
    if (firsts.length !== 1 || firsts[0].s === 'DUPLICATE_IGNORED') { badOnce++; firstDetail ||= `${id}:${JSON.stringify(list)}`; }
    else counts[firsts[0].s] = (counts[firsts[0].s] ?? 0) + 1;
    if (list.some((x) => x.dup && x.s !== 'DUPLICATE_IGNORED')) { badDup++; firstDetail ||= `${id}:${JSON.stringify(list)}`; }
  }
  R.info(`first-time outcomes: ${JSON.stringify(counts)}; duplicates sent: ${results.filter((x) => x.e.dup).length}`);
  R.check('every distinct event id has exactly one first-time outcome', badOnce === 0, `bad=${badOnce} ${firstDetail}`);
  R.check('every re-sent event id answered DUPLICATE_IGNORED', badDup === 0, `bad=${badDup}`);
  // cross-check with the audit log: one VEHICLE_ARRIVED row per ENQUEUED, one VEHICLE_CLEARED per DEQUEUED
  const countRows = async (type) => { let n = 0, before = ''; for (;;) { const r = await a.get(`/api/junctions/A/history?event_type=${type}&limit=500${before}`); n += r.json.items.length; if (!r.json.nextBeforeId || !r.json.items.length) return n; before = `&before_id=${r.json.nextBeforeId}`; } };
  const arrRows = await countRows('VEHICLE_ARRIVED'), clrRows = await countRows('VEHICLE_CLEARED');
  R.check('audit rows match outcomes (VEHICLE_ARRIVED == ENQUEUED)', arrRows === (counts.ENQUEUED ?? 0), `rows=${arrRows} enqueued=${counts.ENQUEUED ?? 0}`);
  R.check('audit rows match outcomes (VEHICLE_CLEARED == DEQUEUED)', clrRows === (counts.DEQUEUED ?? 0), `rows=${clrRows} dequeued=${counts.DEQUEUED ?? 0}`);
  R.check(`no two greens / negative queues in ${smp.samples} polled snapshots`, smp.violations.length === 0, JSON.stringify(smp.violations[0] ?? ''));
  const fin = (await a.junction('A')).json;
  const qsum = Object.values(fin.queues).reduce((x, y) => x + y, 0);
  R.check('final queues equal active vehicle list', qsum === fin.activeVehicles.length, `queues=${qsum} active=${fin.activeVehicles.length}`);
  R.check('server still healthy', (await a.get('/api/health')).status === 200);
} catch (e) {
  R.check('drill ran to completion', false, String(e));
} finally {
  srv.cleanup();
  R.done();
}
