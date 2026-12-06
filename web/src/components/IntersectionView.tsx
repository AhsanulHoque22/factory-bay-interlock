import type { RefObject } from 'react';
import { DIRECTIONS, type Phase, type Snapshot } from '../api';
import { AXIS_NAME } from '../explain';
import { countdown, label, score } from '../format';
import { useNow } from '../usePolling';
import { Crossroads } from './Crossroads';
import { ControllerChip, ModePill } from './ModePill';
import { Transition } from './Transition';
import { Section } from './ui';
import { MoreBar, useLimited } from './LimitedList';
import { orderVehicles } from '../list';

function Lease({ snap, skew }: { snap: Snapshot; skew: RefObject<number> }) {
  const now = useNow(250);
  if (!snap.manual) return <>None. An operator can take manual green in section 5.</>;
  const left = snap.manual.expiresAt - (now + skew.current);
  return (
    <span>
      <strong>{countdown(left)}</strong> left. {AXIS_NAME[snap.manual.phase]} is held by <code>{snap.manual.operatorId ?? 'anonymous operator'}</code>.
    </span>
  );
}

export function LiveJunction({ snap, skew }: { snap: Snapshot; skew: RefObject<number> }) {
  return (
    <Section n={1} id="live" title={`Live junction: ${snap.name}`} desc="The four approaches and their lights, refreshed every second from GET /api/junctions/{id}.">
      <div className="facts-row">
        <ModePill mode={snap.mode} reason={snap.modeReason} />
        <span className="muted">Controller</span>
        <ControllerChip status={snap.controllerStatus} />
      </div>
      <Crossroads snap={snap} />
      <dl className="facts">
        <div>
          <dt>Command in flight</dt>
          <dd>
            <Transition pending={snap.pendingCommand} />
            <span className="hint">A lamp change is only real once the controller confirms (ACK). Until then Desired and Actual differ.</span>
          </dd>
        </div>
        <div>
          <dt>Manual override lease</dt>
          <dd>
            <Lease snap={snap} skew={skew} />
            <span className="hint">A time-limited lock that lets one operator hold a green. It expires on its own.</span>
          </dd>
        </div>
        <div>
          <dt>Simulated controller</dt>
          <dd>
            <span><code>{snap.controller.behavior}</code>, reply delay {snap.controller.delayMs} ms</span>
            <span className="hint">The fake hardware that answers lamp commands. Break it in section 6.</span>
          </dd>
        </div>
      </dl>
    </Section>
  );
}

function Scores({ snap }: { snap: Snapshot }) {
  const phases: Phase[] = ['NS', 'EW'];
  const max = Math.max(1, ...phases.map((p) => snap.scores[p].score));
  const lead = snap.scores.NS.score === snap.scores.EW.score ? null : snap.scores.NS.score > snap.scores.EW.score ? 'NS' : 'EW';
  return (
    <div className="scores">
      <h3>Who gets green next</h3>
      <p className="hint">Each side earns points from its waiting vehicles: more vehicles, longer waits and higher vehicle priority (emergency, then truck, forklift, employee) score more. The higher score wins the next green.</p>
      {phases.map((p) => (
        <div key={p} className="score-row">
          <span className="score-name">{AXIS_NAME[p]}</span>
          <div className="score-track" aria-hidden="true">
            <div className={`score-fill${lead === p ? ' lead' : ''}`} style={{ width: `${(snap.scores[p].score / max) * 100}%` }} />
          </div>
          <span className="score-num"><strong>{score(snap.scores[p].score)}</strong> pts</span>
        </div>
      ))}
      <p className="muted">{lead ? `${AXIS_NAME[lead]} is ahead.` : 'Scores are level.'}</p>
    </div>
  );
}

export function Waiting({ snap }: { snap: Snapshot }) {
  const lim = useLimited(orderVehicles(snap.activeVehicles));
  return (
    <Section n={3} id="waiting" title="What is waiting" desc="Vehicles that have arrived and not yet cleared. These queues decide which side gets green.">
      <ul className="chips">
        {DIRECTIONS.map((d) => {
          const vs = snap.activeVehicles.filter((v) => v.direction === d);
          const longest = Math.max(0, ...vs.map((v) => v.waitSec));
          const em = vs.some((v) => v.vehicleType === 'EMERGENCY');
          return (
            <li key={d} className="chip">
              <span className="chip-name">{d}</span>
              <strong className="chip-n">{snap.queues[d]}</strong>
              <span className="muted">{snap.queues[d] === 0 ? 'empty' : `longest ${longest} s`}</span>
              {em && <span className="tag tag-err">Emergency</span>}
            </li>
          );
        })}
      </ul>
      <div className="two">
        <Scores snap={snap} />
        <div>
          <h3>Waiting vehicles</h3>
          {lim.total === 0 ? <p className="muted">No vehicles are waiting. Add some in section 4.</p> : (
            <>
            <div className="table-wrap" id="waiting-table">
              <table>
                <caption className="sr-only">Waiting vehicles, emergencies first</caption>
                <thead>
                  <tr><th scope="col">Vehicle</th><th scope="col">Type</th><th scope="col">From</th><th scope="col" className="num">Wait</th></tr>
                </thead>
                <tbody>
                  {lim.shown.map((v) => (
                    <tr key={v.vehicleId}>
                      <td><code>{v.vehicleId}</code></td>
                      <td>{v.vehicleType === 'EMERGENCY' ? <span className="tag tag-err">Emergency</span> : label(v.vehicleType)}</td>
                      <td>{v.direction}</td>
                      <td className="num">{v.waitSec} s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <MoreBar lim={lim} controls="waiting-table" />
            </>
          )}
        </div>
      </div>
    </Section>
  );
}
