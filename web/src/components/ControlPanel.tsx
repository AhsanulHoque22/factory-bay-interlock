import { useState } from 'react';
import {
  type AckResult, type ControllerBehavior, DIRECTIONS, type Direction, type Phase, type Snapshot, type TelemetryEvent, type VehicleType,
  postAck, postCommand, postEvent, putController,
} from '../api';
import { arrivalEvent, clearedEvent, duplicateOf, staleOf } from '../sim';
import { label } from '../format';
import { ActionButton } from './ActionButton';
import type { Act } from './useNotices';
import { Action, Endpoint, Section } from './ui';
import { AutoTraffic } from './AutoTraffic';
import { MoreBar, useLimited } from './LimitedList';
import { orderVehicles } from '../list';
import { metricsStore } from '../metricsStore';

const TYPES: VehicleType[] = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];
const TYPE_HINT: Record<VehicleType, string> = { TRUCK: 'Heavy. Counts the most in the score.', FORKLIFT: 'Medium weight.', EMPLOYEE_VEHICLE: 'Light. Counts the least.', EMERGENCY: 'Goes first. Overrides everything.' };
const BEHAVIORS: { b: ControllerBehavior; means: string }[] = [
  { b: 'AUTO_ACK', means: 'Healthy: the controller confirms every lamp command after the reply delay.' },
  { b: 'ALWAYS_NACK', means: 'Refuses every command. The junction falls back to DEGRADED, all red.' },
  { b: 'OFFLINE', means: 'Says nothing at all, like a cut cable. The junction falls back to DEGRADED.' },
  { b: 'SLOW_ACK', means: 'Replies too late. The 3 s watchdog trips and the junction goes DEGRADED (ACK_TIMEOUT).' },
  { b: 'MANUAL_ACK', means: 'Never replies by itself. You answer by hand with the buttons below.' },
];
const ACKS: { r: AckResult; means: string }[] = [
  { r: 'ACK', means: 'Confirm the command: the lamp really changed.' },
  { r: 'NACK', means: 'Refuse the command.' },
  { r: 'OFFLINE', means: 'Report the controller as unreachable.' },
];

interface Props {
  snap: Snapshot;
  act: Act;
}

export function ControlPanel({ snap, act }: Props) {
  const [direction, setDirection] = useState<Direction>('NORTH');
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');
  const [phase, setPhase] = useState<Phase>('NS');
  const [operator, setOperator] = useState('');
  const [delay, setDelay] = useState('');
  const [lastEvent, setLastEvent] = useState<TelemetryEvent | null>(null);

  const junction = snap.id;
  const delayMs = delay === '' ? undefined : Number(delay);
  const delayInvalid = delay !== '' && (!Number.isInteger(delayMs) || (delayMs as number) < 0);
  const lim = useLimited(orderVehicles(snap.activeVehicles));

  return (
    <>
      <Section n={5} id="try" title="Try it: simulate traffic" desc="Pretend to be the vehicle sensors. Each button sends one telemetry event, exactly as a real sensor would.">
        <fieldset className="pick">
          <legend>1. Where does it come from?</legend>
          <div className="compass">
            {DIRECTIONS.map((d) => (
              <label key={d} className={`opt dir-${d.toLowerCase()}${direction === d ? ' is-on' : ''}`}>
                <input type="radio" name="try-dir" value={d} checked={direction === d} onChange={() => setDirection(d)} />
                {d}
              </label>
            ))}
            <span className="compass-hub" aria-hidden="true" />
          </div>
        </fieldset>
        <fieldset className="pick">
          <legend>2. What kind of vehicle is it?</legend>
          <div className="types">
            {TYPES.map((t) => (
              <label key={t} className={`opt opt-type${vehicleType === t ? ' is-on' : ''}${t === 'EMERGENCY' ? ' opt-em' : ''}`}>
                <input type="radio" name="try-type" value={t} checked={vehicleType === t} onChange={() => setVehicleType(t)} />
                <strong>{label(t)}</strong>
                <span>{TYPE_HINT[t]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="send">
          <ActionButton variant={vehicleType === 'EMERGENCY' ? 'danger' : 'primary'} onAction={act(vehicleType === 'EMERGENCY' ? 'Emergency arrived' : 'Vehicle arrived', async () => {
            const ev = arrivalEvent(junction, vehicleType, direction);
            setLastEvent(ev);
            return `${ev.vehicle_id}: ${(await postEvent(ev)).status}`;
          })}>Send {label(vehicleType).toLowerCase()} from {direction.toLowerCase()}</ActionButton>
          <p className="hint">3. Press send. It adds the vehicle to that direction's queue. <Endpoint>POST /api/telemetry/events</Endpoint>{lastEvent && <> Last sent: <code>{lastEvent.vehicle_id}</code>.</>}</p>
        </div>

        <details className="more-tools">
          <summary>Check the backend ignores bad messages</summary>
        <div className="actions">
          <Action hint="Sends the last arrival again with the same event id. The queue must not grow: DUPLICATE_IGNORED." endpoint="POST /api/telemetry/events">
            <ActionButton disabled={!lastEvent} title={lastEvent ? undefined : 'Send a vehicle arrival first'} onAction={act('Duplicate event', async () => {
              if (!lastEvent) return '';
              const st = (await postEvent(duplicateOf(lastEvent))).status;
              metricsStore.idem('duplicate', st);
              return `${lastEvent.vehicle_id}: ${st}`;
            })}>Resend last event (duplicate)</ActionButton>
          </Action>
          <Action hint="Sends an older sequence number for that vehicle. Late news must be ignored: STALE_OUT_OF_ORDER_IGNORED." endpoint="POST /api/telemetry/events">
            <ActionButton disabled={!lastEvent} title={lastEvent ? undefined : 'Send a vehicle arrival first'} onAction={act('Stale event', async () => {
              if (!lastEvent) return '';
              const st = (await postEvent(staleOf(lastEvent))).status;
              metricsStore.idem('stale', st);
              return `${lastEvent.vehicle_id}: ${st}`;
            })}>Send stale sequence</ActionButton>
          </Action>
        </div>
        </details>

        <h3>Vehicle cleared</h3>
        <p className="hint">The vehicle has driven through. Pressing Clear removes it from its queue. <Endpoint>POST /api/telemetry/events</Endpoint> (VEHICLE_CLEARED)</p>
        <AutoTraffic snap={snap} />
        {lim.total === 0 ? <p className="muted">No vehicles are waiting.</p> : (
          <>
          <ul className="clear-list" id="clear-list">
            {lim.shown.map((v) => (
              <li key={v.vehicleId} className={v.vehicleType === 'EMERGENCY' ? 'is-em' : undefined}>
                <code>{v.vehicleId}</code>
                <span>{v.vehicleType === 'EMERGENCY' ? <span className="tag tag-err">Emergency</span> : label(v.vehicleType)}, from {v.direction}, waiting {v.waitSec} s</span>
                <ActionButton variant={v.vehicleType === 'EMERGENCY' ? 'danger' : 'ghost'} onAction={act('Vehicle cleared', async () =>
                  `${v.vehicleId}: ${(await postEvent(clearedEvent(junction, v.vehicleId, v.vehicleType))).status}`)}>Clear</ActionButton>
              </li>
            ))}
          </ul>
          <MoreBar lim={lim} controls="clear-list" />
          </>
        )}
      </Section>

      <Section n={6} id="override" title="Operator override" desc="Take the lights by hand for a limited time. The lease stops anyone else from taking over meanwhile.">
        <div className="row">
          <label>
            Give green to
            <select value={phase} onChange={(e) => setPhase(e.target.value as Phase)}>
              <option value="NS">North/South</option>
              <option value="EW">East/West</option>
            </select>
          </label>
          <label>
            Operator name (optional)
            <input value={operator} onChange={(e) => setOperator(e.target.value)} maxLength={32} placeholder="op1" autoComplete="off" />
          </label>
        </div>
        <div className="actions">
          <Action hint="Asks the junction for a manual green. It still does the safe yellow and all-red steps. Refused if another operator holds the lease or an emergency is active." endpoint={`POST /api/junctions/${junction}/commands`}>
            <ActionButton variant="primary" onAction={act('Manual green request', async () => {
              const r = await postCommand(junction, { command: 'MANUAL_GREEN_REQUEST', phase, ...(operator.trim() ? { operator_id: operator.trim() } : {}) });
              return `Accepted, mode ${r.mode}`;
            })}>Request manual green</ActionButton>
          </Action>
          <Action hint="Gives control back to the automatic scheduler. Also the way out of DEGRADED once the controller is fixed." endpoint={`POST /api/junctions/${junction}/commands`}>
            <ActionButton onAction={act('Return to automatic', async () => {
              const r = await postCommand(junction, { command: 'RETURN_TO_AUTOMATIC' });
              return r.mode === 'DEGRADED' ? 'Recovery started: all red first, then automatic resumes after a fresh acknowledgement and a 2 s hold.' : `Accepted, mode ${r.mode}`;
            })}>Return to automatic</ActionButton>
          </Action>
        </div>
      </Section>

      <Section n={7} id="break" title="Break the controller" desc="The controller is the hardware that switches the lamps. Pick how this simulated one misbehaves, then cause a lamp change to see the junction react.">
        <p className="hint">A fault only shows when the next lamp command is sent. To trigger one now, request a manual green (section 6) for the side that is not green.</p>
        <label className="narrow">
          Reply delay in ms (optional)
          <input type="number" min={0} step={100} value={delay} onChange={(e) => setDelay(e.target.value)} aria-invalid={delayInvalid} placeholder="default" inputMode="numeric" />
          <span className="hint">How long the controller waits before replying. Used by AUTO_ACK and SLOW_ACK.</span>
        </label>
        <ul className="behaviors" aria-label="Controller behaviour">
          {BEHAVIORS.map(({ b, means }) => (
            <li key={b}>
              <ActionButton pressed={snap.controller.behavior === b} disabled={delayInvalid} onAction={act(`Controller ${b}`, async () => {
                const s = await putController(junction, b, b === 'AUTO_ACK' || b === 'SLOW_ACK' ? delayMs : undefined);
                return `Behaviour is now ${s.controller.behavior}`;
              })}>{b}</ActionButton>
              <span className="hint">{means}</span>
            </li>
          ))}
        </ul>
        <p className="hint"><Endpoint>{`PUT /api/junctions/${junction}/controller`}</Endpoint> sets the behaviour.</p>

        <h3>Answer a pending command by hand</h3>
        <p className="hint">{snap.pendingCommand ? `Command ${snap.pendingCommand.commandId} (${label(snap.pendingCommand.state)}) is waiting for a reply.` : 'Needs a pending command. Choose MANUAL_ACK above, then cause a lamp change.'} <Endpoint>POST /api/controller/ack</Endpoint></p>
        <ul className="behaviors" aria-label="Reply to the pending command">
          {ACKS.map(({ r, means }) => (
            <li key={r}>
              <ActionButton disabled={!snap.pendingCommand} title={snap.pendingCommand ? undefined : 'No pending command to answer'} onAction={act(`Manual ${r}`, async () => {
                if (!snap.pendingCommand) return '';
                return (await postAck({ junction_id: junction, command_id: snap.pendingCommand.commandId, result: r })).outcome;
              })}>Send {r}</ActionButton>
              <span className="hint">{means}</span>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}
