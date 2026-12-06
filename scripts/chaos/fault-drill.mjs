// Fault drill: inject ALWAYS_NACK, OFFLINE, SLOW_ACK under traffic; expect fail-safe ALL_RED, then operator recovery.
import { newServer, api, sampler, waitFor, sleep, report } from './lib.mjs';

const R = report('fault-drill');
const srv = await newServer();
let traffic = true;
try {
  await srv.start();
  const a = api(srv.base);
  await a.createJunction('A');
  R.info(`mode=${srv.mode}`);
  const smp = sampler(a, ['A'], 40);
  let n = 0; const active = new Map();
  const trafficLoop = (async () => {
    const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    while (traffic) {
      const id = ++n; const d = dirs[id % 4]; const vid = `V${id}`;
      await a.arrive('A', `f-a${id}`, vid, d, id % 3 ? 'FORKLIFT' : 'TRUCK'); active.set(vid, d);
      const snap = smp.last.A;
      if (snap) for (const [v, dir] of [...active]) {
        const g = (dir === 'NORTH' || dir === 'SOUTH') ? snap.actualSignals.NORTH === 'GREEN' : snap.actualSignals.EAST === 'GREEN';
        if (g) { await a.clear('A', `f-c${v}`, v, 'TRUCK'); active.delete(v); }
      }
      await sleep(250);
    }
  })();
  for (const [behavior, delay] of [['ALWAYS_NACK'], ['OFFLINE'], ['SLOW_ACK', 4000]]) {
    const t0 = Date.now();
    await a.controller('A', behavior, delay);
    const deg = await waitFor(async () => { const s = smp.last.A; return s && s.mode === 'DEGRADED' && s.modeReason !== 'RECOVERY' ? s : null; }, 60000);
    R.check(`${behavior}: junction goes DEGRADED`, deg, deg ? `reason=${deg.modeReason} after ${Date.now() - t0} ms` : 'timeout 60 s');
    if (deg) {
      const ar = await waitFor(async () => smp.last.A.desiredState === 'ALL_RED', 3000);
      R.check(`${behavior}: desiredState ALL_RED while DEGRADED`, ar, `desired=${smp.last.A.desiredState} actual=${smp.last.A.actualState}`);
    }
    await a.controller('A', 'AUTO_ACK');
    let rc = null;
    const recovered = await waitFor(async () => {
      rc = await a.command('A', 'RETURN_TO_AUTOMATIC');
      return smp.last.A.mode === 'AUTOMATIC' && rc.status !== 409 ? true : null;
    }, 30000, 500);
    R.check(`${behavior}: AUTO_ACK + RETURN_TO_AUTOMATIC recovers to AUTOMATIC`, recovered, `last command status=${rc?.status} ${JSON.stringify(rc?.json)}`);
    // let a green be issued again so the next fault has a command to bite on
    await waitFor(async () => smp.last.A.actualState.endsWith('GREEN'), 20000);
  }
  traffic = false; await trafficLoop;
  await smp.stop();
  R.check(`no two greens / negative queues in ${smp.samples} polls`, smp.violations.length === 0, JSON.stringify(smp.violations[0] ?? ''));
  const deg = (await a.history('A', 'DEGRADED_ENTERED')).json.items?.length ?? 0;
  R.check('history records DEGRADED_ENTERED for each fault', deg >= 3, `count=${deg}`);
} catch (e) {
  R.check('drill ran to completion', false, String(e));
} finally {
  traffic = false;
  srv.cleanup();
  R.done();
}
