// Soak drill: SOAK_SECONDS (default 90) of mixed traffic on 2 junctions. Junction A is skewed (heavy NS trucks, one lone EW
// vehicle) to exercise the 60 s starvation cap; junction B gets random balanced traffic.
import { newServer, api, sampler, sleep, report } from './lib.mjs';

const SECS = Number(process.env.SOAK_SECONDS ?? 90);
const CAP_S = 60, CLEARANCE_S = 5 + 2, SLACK_S = 3; // cap + yellow + all-red + ack/timer slop
const R = report('soak-drill');
const srv = await newServer();
let run = true;
try {
  await srv.start();
  const a = api(srv.base);
  await a.createJunction('A'); await a.createJunction('B');
  const rss0 = srv.rssKb();
  R.info(`mode=${srv.mode} RSS at start: ${(rss0 / 1024).toFixed(1)} MiB`);
  const smp = sampler(a, ['A', 'B'], 100);
  const sideOf = (d) => (d === 'NORTH' || d === 'SOUTH' ? 'NS' : 'EW');
  const green = (snap, side) => snap && (side === 'NS' ? snap.actualSignals.NORTH : snap.actualSignals.EAST) !== 'RED';
  // tracks continuous "side has waiting vehicle and is not showing green/yellow" time
  const since = { A: { NS: null, EW: null }, B: { NS: null, EW: null } }; const worst = { A: { NS: 0, EW: 0 }, B: { NS: 0, EW: 0 } };
  const watch = (async () => {
    while (run) {
      for (const j of ['A', 'B']) for (const side of ['NS', 'EW']) {
        const s = smp.last[j]; if (!s) continue;
        const waiting = s.activeVehicles.some((v) => sideOf(v.direction) === side);
        if (waiting && !green(s, side)) { since[j][side] ??= Date.now(); worst[j][side] = Math.max(worst[j][side], (Date.now() - since[j][side]) / 1000); }
        else since[j][side] = null;
      }
      await sleep(100);
    }
  })();
  let n = 0;
  const clearGreen = async (j) => {
    const s = smp.last[j]; if (!s) return;
    let budget = j === 'A' ? 1 : 99; // on A only one NS truck leaves per round, so the NS queue never empties and EW must wait for the cap
    for (const v of s.activeVehicles) if (green(s, sideOf(v.direction)) && budget > 0 && (sideOf(v.direction) === 'EW' || j === 'B' || budget-- > 0)) await a.clear(j, `s-c${++n}`, v.vehicleId, v.vehicleType);
  };
  const t0 = Date.now(); let lone = false; let k = 0;
  const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
  while (Date.now() - t0 < SECS * 1000) {
    k++;
    await a.arrive('A', `s-a${++n}`, `A-ns${k}`, k % 2 ? 'NORTH' : 'SOUTH', 'TRUCK');
    await a.arrive('A', `s-a${++n}`, `A-nsb${k}`, k % 2 ? 'SOUTH' : 'NORTH', 'TRUCK');
    if (!lone && Date.now() - t0 > 3000) { lone = true; await a.arrive('A', `s-a${++n}`, 'A-lone', 'EAST', 'EMPLOYEE_VEHICLE'); }
    await a.arrive('B', `s-b${++n}`, `B-${k}`, dirs[(k * 7 + (k >> 2)) % 4], k % 5 ? 'FORKLIFT' : 'TRUCK');
    await clearGreen('A'); if (k % 2) await clearGreen('B');
    await sleep(400);
  }
  run = false; await watch; await smp.stop();
  const rss1 = srv.rssKb();
  R.info(`RSS at end: ${(rss1 / 1024).toFixed(1)} MiB (delta ${((rss1 - rss0) / 1024).toFixed(1)} MiB) after ${n} events, ${smp.samples} polls`);
  const limit = CAP_S + CLEARANCE_S + SLACK_S;
  for (const j of ['A', 'B']) for (const side of ['NS', 'EW'])
    R.check(`${j}/${side}: longest red wait with a vehicle waiting <= ${limit} s`, worst[j][side] <= limit, `worst=${worst[j][side].toFixed(1)} s`);
  R.check(`lone EW vehicle on A was served (EW showed non-red at some point)`, smp.seen.some((s) => s.id === 'A' && s.actual.startsWith('EW')), '');
  R.check(`no two greens / negative queues in ${smp.samples} polls`, smp.violations.length === 0, JSON.stringify(smp.violations[0] ?? ''));
  R.check('RSS growth under 100 MiB', (rss1 - rss0) / 1024 < 100, `${((rss1 - rss0) / 1024).toFixed(1)} MiB`);
  R.check('server still healthy', (await a.get('/api/health')).status === 200);
} catch (e) {
  R.check('drill ran to completion', false, String(e));
} finally {
  run = false;
  srv.cleanup();
  R.done();
}
