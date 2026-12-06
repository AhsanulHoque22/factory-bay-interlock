import { useCallback, useRef, useState } from 'react';
import {
  type AckResult, type TelemetryEvent, type ControllerBehavior, DIRECTIONS, type Direction, type Phase, type Snapshot, type VehicleType,
  postAck, postCommand, postEvent, putController, toApiError,
} from '../api';
import { arrivalEvent, clearedEvent, duplicateOf, staleOf } from '../sim';
import { label } from '../format';
import { ActionButton } from './ActionButton';
import { type Notice, NoticeBanner } from './Banners';

const TYPES: VehicleType[] = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
const BEHAVIORS: ControllerBehavior[] = ['AUTO_ACK', 'MANUAL_ACK', 'ALWAYS_NACK', 'OFFLINE', 'SLOW_ACK'];
const ACKS: AckResult[] = ['ACK', 'NACK', 'OFFLINE'];

interface Props {
  snap: Snapshot;
  onChanged: () => void;
}

export function ControlPanel({ snap, onChanged }: Props) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const nextId = useRef(0);
  const [direction, setDirection] = useState<Direction>('NORTH');
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');
  const [clearId, setClearId] = useState('');
  const [phase, setPhase] = useState<Phase>('NS');
  const [operator, setOperator] = useState('');
  const [delay, setDelay] = useState('');
  const [lastEvent, setLastEvent] = useState<TelemetryEvent | null>(null);

  const act = useCallback(
    (title: string, fn: () => Promise<string>) => async () => {
      const id = nextId.current++;
      try {
        const message = await fn();
        setNotices((n) => [{ id, kind: 'ok' as const, title, code: 'OK', message }, ...n.filter((x) => x.kind === 'error')].slice(0, 4));
      } catch (e) {
        const err = toApiError(e);
        setNotices((n) => [{ id, kind: 'error' as const, title, code: err.code, status: err.status, message: err.message }, ...n].slice(0, 4));
      }
      onChanged();
    },
    [onChanged],
  );

  const junction = snap.id;
  const clearable = snap.activeVehicles.find((v) => v.vehicleId === clearId) ?? snap.activeVehicles[0];
  const delayMs = delay === '' ? undefined : Number(delay);
  const delayInvalid = delay !== '' && (!Number.isInteger(delayMs) || (delayMs as number) < 0);

  return (
    <section className="panel" aria-labelledby="ctl-h">
      <h2 id="ctl-h">Operator control and simulation</h2>

      <div className="notices" aria-live="polite">
        {notices.map((n) => (
          <NoticeBanner key={n.id} notice={n} onDismiss={() => setNotices((all) => all.filter((x) => x.id !== n.id))} />
        ))}
      </div>

      <fieldset>
        <legend>Vehicle events</legend>
        <div className="row">
          <label>
            Direction
            <select value={direction} onChange={(e) => setDirection(e.target.value as Direction)}>
              {DIRECTIONS.map((d) => <option key={d}>{d}</option>)}
            </select>
          </label>
          <label>
            Vehicle type
            <select value={vehicleType} onChange={(e) => setVehicleType(e.target.value as VehicleType)}>
              {TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
            </select>
          </label>
        </div>
        <div className="row">
          <ActionButton variant="primary" onAction={act('Vehicle arrived', async () => {
            const ev = arrivalEvent(junction, vehicleType, direction);
            setLastEvent(ev);
            return `${ev.vehicle_id}: ${(await postEvent(ev)).status}`;
          })}>Vehicle arrives</ActionButton>
          <ActionButton variant="danger" onAction={act('Emergency arrived', async () => {
            const ev = arrivalEvent(junction, 'EMERGENCY', direction);
            setLastEvent(ev);
            return `${ev.vehicle_id}: ${(await postEvent(ev)).status}`;
          })}>Emergency vehicle arrives</ActionButton>
        </div>
        <div className="row" role="group" aria-label="Idempotency checks on the last arrival">
          <ActionButton disabled={!lastEvent} title="Send the last arrival again with the same event id" onAction={act('Duplicate event', async () => {
            if (!lastEvent) return '';
            return `${lastEvent.vehicle_id}: ${(await postEvent(duplicateOf(lastEvent))).status}`;
          })}>Resend last event (duplicate)</ActionButton>
          <ActionButton disabled={!lastEvent} title="Send an older sequence number for the last vehicle" onAction={act('Stale event', async () => {
            if (!lastEvent) return '';
            return `${lastEvent.vehicle_id}: ${(await postEvent(staleOf(lastEvent))).status}`;
          })}>Send stale sequence</ActionButton>
        </div>
        <div className="row">
          <label>
            Vehicle to clear
            <select value={clearable?.vehicleId ?? ''} onChange={(e) => setClearId(e.target.value)} disabled={!clearable}>
              {snap.activeVehicles.length === 0 && <option value="">No active vehicles</option>}
              {snap.activeVehicles.map((v) => <option key={v.vehicleId} value={v.vehicleId}>{v.vehicleId} ({v.direction})</option>)}
            </select>
          </label>
          <ActionButton disabled={!clearable} onAction={act('Vehicle cleared', async () => {
            if (!clearable) return '';
            return `${clearable.vehicleId}: ${(await postEvent(clearedEvent(junction, clearable.vehicleId, clearable.vehicleType))).status}`;
          })}>Vehicle cleared</ActionButton>
        </div>
      </fieldset>

      <fieldset>
        <legend>Manual override</legend>
        <div className="row">
          <label>
            Green for
            <select value={phase} onChange={(e) => setPhase(e.target.value as Phase)}>
              <option value="NS">North-South (NS)</option>
              <option value="EW">East-West (EW)</option>
            </select>
          </label>
          <label>
            Operator id (optional)
            <input value={operator} onChange={(e) => setOperator(e.target.value)} maxLength={32} placeholder="op1" autoComplete="off" />
          </label>
        </div>
        <div className="row">
          <ActionButton variant="primary" onAction={act('Manual green request', async () => {
            const r = await postCommand(junction, { command: 'MANUAL_GREEN_REQUEST', phase, ...(operator.trim() ? { operator_id: operator.trim() } : {}) });
            return `Accepted, mode ${r.mode}`;
          })}>Request manual green</ActionButton>
          <ActionButton onAction={act('Return to automatic', async () => {
            const r = await postCommand(junction, { command: 'RETURN_TO_AUTOMATIC' });
            return r.mode === 'DEGRADED' ? 'Recovery started: all red first, then automatic resumes after a fresh acknowledgement and a 2 s hold.' : `Accepted, mode ${r.mode}`;
          })}>Return to automatic</ActionButton>
        </div>
      </fieldset>

      <fieldset>
        <legend>Controller fault injection</legend>
        <p className="muted">A fault only shows when the next lamp command is sent. To trigger one now, request a manual green for the phase that is not green.</p>
        <label>
          Reply delay in ms (optional, used by AUTO_ACK and SLOW_ACK)
          <input type="number" min={0} step={100} value={delay} onChange={(e) => setDelay(e.target.value)} aria-invalid={delayInvalid} placeholder="default" inputMode="numeric" />
        </label>
        <div className="row" role="group" aria-label="Controller behaviour">
          {BEHAVIORS.map((b) => (
            <ActionButton key={b} pressed={snap.controller.behavior === b} disabled={delayInvalid} onAction={act(`Controller ${b}`, async () => {
              const s = await putController(junction, b, b === 'AUTO_ACK' || b === 'SLOW_ACK' ? delayMs : undefined);
              return `Behaviour is now ${s.controller.behavior}`;
            })}>{b}</ActionButton>
          ))}
        </div>
        <div className="row" role="group" aria-label="Reply to the pending command">
          {ACKS.map((r) => (
            <ActionButton key={r} disabled={!snap.pendingCommand} title={snap.pendingCommand ? undefined : 'No pending command to answer'} onAction={act(`Manual ${r}`, async () => {
              if (!snap.pendingCommand) return '';
              const a = await postAck({ junction_id: junction, command_id: snap.pendingCommand.commandId, result: r });
              return a.outcome;
            })}>Send {r}</ActionButton>
          ))}
        </div>
        {!snap.pendingCommand && <p className="muted">ACK, NACK and OFFLINE replies need a pending command. Set MANUAL_ACK, then trigger an event to hold one.</p>}
      </fieldset>
    </section>
  );
}
