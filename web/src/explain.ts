import type { Direction, Phase, Snapshot } from './api';
import { countdown, label } from './format';

/** Plain-words explanations for server codes. Conflicts are normal outcomes, not bugs. */
const WORDS: Record<string, string> = {
  LEASE_HELD: 'Another operator already holds the manual lease. Wait for it to expire or for them to return to automatic.',
  EMERGENCY_ACTIVE: 'An emergency vehicle has priority, so manual control is refused until it has cleared.',
  JUNCTION_DEGRADED: 'The junction is degraded after a controller fault. Use Return to automatic to recover before requesting manual green.',
  CONTROLLER_FAULT: 'The controller is still faulty, so the junction cannot resume automatic yet. Fix the controller behaviour and retry.',
  RAW_STATE_WRITE_REJECTED: 'Clients may not write lamp states directly. Only commands are accepted.',
  JUNCTION_NOT_FOUND: 'That junction does not exist (it may not have been created yet).',
  JUNCTION_EXISTS: 'A junction with that id already exists. Pick another id or leave it empty.',
  INVALID_PAYLOAD: 'The server rejected the request body as malformed.',
  DELIVERY_SCHEDULED: 'The reply is queued and will be delivered after its delay; check the history for the result.',
  TOO_MANY_PENDING: 'Too many delayed replies are already queued for this junction. Wait for some to be delivered.',
  JUNCTION_LIMIT: 'The server holds at most 50 junctions.',
  NETWORK: 'The backend could not be reached. Nothing was changed.',
  BAD_RESPONSE: 'The server answered, but not with the expected data. Check that the console points at the Bay Interlock API.',
  UNAUTHORIZED: 'The API needs a token. Enter one under API token.',
  FORBIDDEN: 'Your token is read-only or lacks operator rights, so changes are refused. Controls that change the junction are now disabled.',
  HTTP_401: 'The API needs a token. Enter one under API token.',
  HTTP_403: 'Your token is not allowed to do that.',
  HTTP_502: 'The web server could not reach the API behind it. The request was not processed.',
  HTTP_503: 'The API is shutting down or restarting. The request was not processed.',
  SHUTTING_DOWN: 'The API is shutting down or restarting. The request was not processed.',
  ENQUEUED: 'Vehicle added to the queue.',
  DEQUEUED: 'Vehicle removed from the queue.',
  DUPLICATE_IGNORED: 'Normal: this event id was already processed, so it was safely ignored.',
  STALE_OUT_OF_ORDER_IGNORED: 'Normal: an older sequence number arrived after a newer one and was ignored.',
  CLEARED_BEFORE_ARRIVED_TOMBSTONED: 'Normal: the vehicle cleared before its arrival was seen, so a tombstone now blocks the late arrival.',
};

export const explain = (code: string): string | undefined => WORDS[code] ?? (code.startsWith('ACCEPTED') ? 'Command accepted.' : undefined);

/** Why a junction is DEGRADED, in plain words, with what the operator can do about it. */
const REASONS: Record<string, string> = {
  NACK: 'The controller refused a lamp command, so the junction fell back to all red.',
  OFFLINE: 'The controller stopped answering, so the junction fell back to all red.',
  ACK_TIMEOUT: 'The controller did not confirm a lamp command within 3 seconds, so the junction fell back to all red.',
  DIVERGENCE: 'The lamps the controller reports differ from the lamps that were commanded, so the junction fell back to all red.',
  RECOVERY: 'The junction restarted and is proving the controller is healthy before it resumes.',
};
export const explainReason = (reason: string): string => REASONS[reason] ?? 'The junction is in a safe fallback after a fault.';

const AXIS: Record<Phase, Direction[]> = { NS: ['NORTH', 'SOUTH'], EW: ['EAST', 'WEST'] };
export const AXIS_NAME: Record<Phase, string> = { NS: 'North/South', EW: 'East/West' };
const axisOf = (d: Direction): Phase => (d === 'NORTH' || d === 'SOUTH' ? 'NS' : 'EW');

/** "East/West has 26 vehicles waiting (longest wait 80 s)." or null when nobody is waiting. */
function waitingLine(s: Snapshot, phase: Phase): string | null {
  const n = AXIS[phase].reduce((sum, d) => sum + s.queues[d], 0);
  if (n === 0) return null;
  const longest = Math.max(0, ...s.activeVehicles.filter((v) => AXIS[phase].includes(v.direction)).map((v) => v.waitSec));
  return `${AXIS_NAME[phase]} has ${n} vehicle${n === 1 ? '' : 's'} waiting (longest wait ${longest} s).`;
}

export interface Status {
  tone: 'ok' | 'info' | 'warn' | 'err';
  headline: string;
  detail: string;
  next: string;
}

/** One plain-English summary of the junction, computed only from the snapshot. serverNow is the server clock in ms. */
export function describeStatus(s: Snapshot, serverNow: number): Status {
  const green = s.actualState === 'NS_GREEN' ? 'NS' : s.actualState === 'EW_GREEN' ? 'EW' : null;
  const yellow = s.actualState === 'NS_YELLOW' ? 'NS' : s.actualState === 'EW_YELLOW' ? 'EW' : null;

  if (s.mode === 'EMERGENCY') {
    const em = s.activeVehicles.filter((v) => v.vehicleType === 'EMERGENCY').sort((a, b) => a.arrivedAt - b.arrivedAt)[0];
    if (!em) return { tone: 'err', headline: 'Emergency preemption is ending.', detail: 'No emergency vehicle is left in the queue.', next: 'The junction returns to automatic by itself.' };
    return {
      tone: 'err',
      headline: `EMERGENCY: vehicle ${em.vehicleId} (${em.direction}) is holding the junction.`,
      detail: `${AXIS_NAME[axisOf(em.direction)]} has priority green. Normal scheduling and manual requests are refused until it clears.`,
      next: `Clear it with the Clear button next to ${em.vehicleId} in section 3 (it sends VEHICLE_CLEARED) to release the junction.`,
    };
  }

  if (s.mode === 'DEGRADED') {
    const fixed = s.controller.behavior === 'AUTO_ACK';
    return {
      tone: 'warn',
      headline: 'DEGRADED: the junction fell back to all red because of a controller fault.',
      detail: explainReason(s.modeReason ?? ''),
      next: s.modeReason === 'RECOVERY'
        ? 'Recovery is running. It resumes automatic mode after a fresh acknowledgement and a 2 s all-red hold.'
        : fixed && s.controllerStatus !== 'ONLINE'
          ? 'The controller now answers normally. Wait for its status to show ONLINE (the junction retries all red), then press Return to automatic in section 4.'
          : fixed
          ? 'The controller is ONLINE again. Press Return to automatic in section 4.'
          : 'Fix the controller (set AUTO_ACK in section 5) then press Return to automatic in section 4.',
    };
  }

  if (s.mode === 'MANUAL') {
    const m = s.manual;
    const who = m?.operatorId ?? 'an anonymous operator';
    const left = m ? countdown(m.expiresAt - serverNow) : '0:00';
    return {
      tone: 'info',
      headline: `MANUAL: ${who} holds green for ${m ? AXIS_NAME[m.phase] : 'one side'}.`,
      detail: `Automatic scheduling is paused. Lease time left: ${left}.`,
      next: 'Press Return to automatic in section 4 to hand control back, or wait for the lease to expire.',
    };
  }

  const lamp = green
    ? `${AXIS_NAME[green]} is GREEN.`
    : yellow
      ? `${AXIS_NAME[yellow]} is YELLOW (about to turn red).`
      : 'All four directions are RED.';
  const other: Phase[] = green ? [green === 'NS' ? 'EW' : 'NS'] : yellow ? [yellow === 'NS' ? 'EW' : 'NS'] : ['NS', 'EW'];
  const waits = other.map((p) => waitingLine(s, p)).filter((x): x is string => x !== null);
  let next: string;
  if (s.pendingCommand) next = `Next change: a switch to ${label(s.pendingCommand.state)} was sent and is waiting for the controller to confirm.`;
  else if (yellow) next = 'Next change: yellow lasts 5 s, then 2 s of all red, then the other side goes green.';
  else if (!green) next = 'Next change: all red lasts at least 2 s, then the side with the higher score goes green.';
  else if (waits.length > 0) next = 'Next change: waiting for the 10 s minimum green, then the waiting side gets green (the higher score wins).';
  else next = 'Nobody is waiting on the red side, so the light stays as it is.';
  return { tone: 'ok', headline: lamp, detail: waits.length > 0 ? waits.join(' ') : 'No vehicles are waiting on the red side.', next };
}
