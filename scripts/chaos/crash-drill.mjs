// Crash drill: SIGKILL the server in the middle of a YELLOW, restart on the same data, check recovery.
import { newServer, api, sampler, waitFor, sleep, report, safetyViolation } from './lib.mjs';

const R = report('crash-drill');
const srv = await newServer();
try {
  await srv.start();
  R.info(`mode=${srv.mode} base=${srv.base}`);
  const a = api(srv.base);
  await a.createJunction('A');
  await a.arrive('A', 'c-e1', 'E1', 'EAST', 'TRUCK');
  const green = await waitFor(async () => (await a.junction('A')).json.actualState === 'EW_GREEN', 15000);
  R.check('EW green issued after 2 s all-red hold', green);
  await a.arrive('A', 'c-n1', 'N1', 'NORTH', 'TRUCK');
  await a.clear('A', 'c-e1x', 'E1', 'TRUCK');
  const yellowSnap = await waitFor(async () => { const s = (await a.junction('A')).json; return /_YELLOW$/.test(s.actualState) ? s : null; }, 30000, 25);
  R.check('reached a YELLOW state before the crash', yellowSnap, yellowSnap ? `actual=${yellowSnap.actualState} desired=${yellowSnap.desiredState}` : '');
  if (!yellowSnap) throw new Error('could not reach yellow');
  const tKill = Date.now();
  srv.kill();
  R.info(`SIGKILL at yellow (${yellowSnap.actualState}); restarting on the same volume`);
  await srv.start();
  const tUp = Date.now();
  const a2 = api(srv.base);
  const first = (await a2.junction('A')).json;
  R.check('first snapshot after restart: desiredState ALL_RED', first.desiredState === 'ALL_RED', `desired=${first.desiredState} actual=${first.actualState}`);
  R.check('first snapshot: mode DEGRADED, reason RECOVERY', first.mode === 'DEGRADED' && first.modeReason === 'RECOVERY', `mode=${first.mode} reason=${first.modeReason}`);
  const smp = sampler(a2, ['A'], 25);
  const back = await waitFor(async () => (await a2.junction('A')).json.mode === 'AUTOMATIC', 15000, 50);
  const tBack = Date.now();
  R.check('back to AUTOMATIC within 15 s of restart', back, `${tBack - tUp} ms after first response (downtime ${tUp - tKill} ms)`);
  await sleep(500);
  await smp.stop();
  R.check(`never two greens or negative queues (${smp.samples} polls)`, smp.violations.length === 0, JSON.stringify(smp.violations[0] ?? ''));
  const sawRecovery = smp.seen.some((s) => s.mode === 'DEGRADED' && s.reason === 'RECOVERY');
  R.check('observed DEGRADED/RECOVERY then AUTOMATIC in polling', sawRecovery || first.modeReason === 'RECOVERY');
  const started = (await a2.history('A', 'CRASH_RECOVERY_STARTED')).json.items?.length ?? 0;
  const done = (await a2.history('A', 'CRASH_RECOVERY_COMPLETE')).json.items?.length ?? 0;
  R.check('history has CRASH_RECOVERY_STARTED', started >= 1, `count=${started}`);
  R.check('history has CRASH_RECOVERY_COMPLETE', done >= 1, `count=${done}`);
  const v = safetyViolation((await a2.junction('A')).json);
  R.check('final snapshot is safe', !v, v ?? '');
} catch (e) {
  R.check('drill ran to completion', false, String(e));
} finally {
  srv.cleanup();
  R.done();
}
