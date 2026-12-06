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
