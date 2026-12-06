import type { ActiveVehicle, Phase, Snapshot } from '../api';
import { countdown, label } from '../format';
import { useNow } from '../usePolling';
import { Crossroads } from './Crossroads';
import { ControllerChip, ModePill } from './ModePill';
import { Transition } from './Transition';

function Lease({ snap, fetchedAt }: { snap: Snapshot; fetchedAt: number }) {
  const now = useNow(250);
  if (!snap.manual) return <p className="muted">No manual lease.</p>;
  const serverNow = now + (snap.serverTime - fetchedAt);
  const left = snap.manual.expiresAt - serverNow;
  return (
    <p>
      <strong className="big">{countdown(left)}</strong> left on the <strong>{snap.manual.phase}</strong> lease held by{' '}
      <code>{snap.manual.operatorId ?? 'anonymous operator'}</code>
    </p>
  );
}

function Scores({ snap }: { snap: Snapshot }) {
  const phases: Phase[] = ['NS', 'EW'];
  const max = Math.max(1, ...phases.map((p) => snap.scores[p].score));
  const lead = snap.scores.NS.score === snap.scores.EW.score ? null : snap.scores.NS.score > snap.scores.EW.score ? 'NS' : 'EW';
  return (
    <div className="scores">
      {phases.map((p) => (
        <div key={p} className="score-row">
          <span className="score-name">{p}</span>
          <div className="score-track" aria-hidden="true">
            <div className={`score-fill${lead === p ? ' lead' : ''}`} style={{ width: `${(snap.scores[p].score / max) * 100}%` }} />
          </div>
          <span className="score-num">
            <strong>{snap.scores[p].score}</strong> pts, max wait {snap.scores[p].maxWaitSec}s
          </span>
        </div>
      ))}
      <p className="muted">{lead ? `${lead} is ahead and wins the next green.` : 'Scores are level.'}</p>
    </div>
  );
}

function Vehicles({ vehicles }: { vehicles: ActiveVehicle[] }) {
  if (vehicles.length === 0) return <p className="muted">No active vehicles.</p>;
  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">Active vehicles</caption>
        <thead>
          <tr>
            <th scope="col">Vehicle</th>
            <th scope="col">Type</th>
            <th scope="col">Direction</th>
            <th scope="col" className="num">Wait</th>
          </tr>
        </thead>
        <tbody>
          {vehicles.map((v) => (
            <tr key={v.vehicleId}>
              <td><code>{v.vehicleId}</code></td>
              <td>{v.vehicleType === 'EMERGENCY' ? <span className="tag tag-err">EMERGENCY</span> : label(v.vehicleType)}</td>
              <td>{v.direction}</td>
              <td className="num">{v.waitSec}s</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function IntersectionView({ snap, fetchedAt }: { snap: Snapshot; fetchedAt: number }) {
  return (
    <div className="stack">
      <section className="panel" aria-labelledby="live-h">
        <div className="panel-head">
          <h2 id="live-h">{snap.name} <span className="muted">live</span></h2>
          <div className="row">
            <ModePill mode={snap.mode} reason={snap.modeReason} />
            <span className="muted">Controller</span>
            <ControllerChip status={snap.controllerStatus} />
          </div>
        </div>
        <Crossroads snap={snap} />
      </section>

      <div className="grid-2">
        <section className="panel" aria-labelledby="pend-h">
          <h2 id="pend-h">Pending command</h2>
          <Transition pending={snap.pendingCommand} />
          <p className="muted">Simulated controller: {snap.controller.behavior}, {snap.controller.delayMs} ms</p>
        </section>
        <section className="panel" aria-labelledby="lease-h">
          <h2 id="lease-h">Manual lease</h2>
          <Lease snap={snap} fetchedAt={fetchedAt} />
        </section>
      </div>

      <section className="panel" aria-labelledby="score-h">
        <h2 id="score-h">North-South vs East-West score</h2>
        <Scores snap={snap} />
      </section>
      <section className="panel" aria-labelledby="veh-h">
        <h2 id="veh-h">Active vehicles</h2>
        <Vehicles vehicles={snap.activeVehicles} />
      </section>
    </div>
  );
}
