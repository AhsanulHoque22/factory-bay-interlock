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
  NETWORK: 'The backend could not be reached.',
  ENQUEUED: 'Vehicle added to the queue.',
  DEQUEUED: 'Vehicle removed from the queue.',
  DUPLICATE_IGNORED: 'Normal: this event id was already processed, so it was safely ignored.',
  STALE_OUT_OF_ORDER_IGNORED: 'Normal: an older sequence number arrived after a newer one and was ignored.',
  CLEARED_BEFORE_ARRIVED_TOMBSTONED: 'Normal: the vehicle cleared before its arrival was seen, so a tombstone now blocks the late arrival.',
};

export const explain = (code: string): string | undefined => WORDS[code] ?? (code.startsWith('ACCEPTED') ? 'Command accepted.' : undefined);
