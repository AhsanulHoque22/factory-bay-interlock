# Domain engine: semantics for the application layer

Entry point: `apply(state, input, nowMs, config = DEFAULT_CONFIG) -> { state, effects, outcome }`.
Pure and deterministic. No Date, timers or I/O. The input state is never mutated. When an input is ignored
(`outcome.code` is `ACK_IGNORED_*`, `INVALID`, `TIMER_IGNORED_STALE_EPOCH`, a stale telemetry event, or a rejected operator command) the
returned `state` is the same object you passed in and `effects` holds only AUDIT rows (none for a stale timer).
Other exports: `createJunctionState(id, name, nowMs)`, `queuesOf(vehicles)`, `lampsOf(signalState)`,
`scoreBreakdown(state, nowMs, config) -> { NS|EW: { score, maxWaitSec } }`, `canIssueGreen`, `assertSafe`,
`ALLOWED_TRANSITIONS`, `applyTelemetry`.

## What the caller must do for every `apply`

1. Serialise per junction (the keyed mutex). Read state, call `apply(state, input, clock.nowMs())`.
2. In ONE database transaction: write `result.state`, insert every AUDIT effect (stamp the row with `result.state.mode/desired/actual`), commit.
3. Only after the commit, execute the other effects in list order:
   - `CANCEL_TIMERS`: cancel every timer you hold for this junction. SCHEDULEs that follow it in the same list are new.
   - `SCHEDULE {timer, afterMs, epoch}`: arm a timer. On fire, call `apply(state, {kind:'TIMER', timer, epoch}, now)` through the mutex. Always pass the epoch from the effect, never the current one. Stale epochs are dropped by the engine.
   - `SEND {commandId, state, purpose}`: hand the command to the controller adapter. Do it outside the lock. Its reply (ACK, NACK, OFFLINE, or nothing) comes back as `{kind:'ACK', reply:{commandId, result, reportedState}}`. For ACK, `reportedState` is required (the adapter echoes the commanded state when healthy).
4. The event_id dedupe table is yours, before calling `apply`.
5. Timers are not persisted. After a restart load the state and apply `{kind:'BOOT'}` exactly once, then run the effects it returns. Do not re-arm anything from before the crash.
6. Persist the whole `JunctionState`, including the optional `recoveryCause` and `actualSince`.

## Inputs

| Input | Behaviour |
|---|---|
| `TELEMETRY` | Per-vehicle tracker (telemetry.ts). Outcomes `ENQUEUED`, `DEQUEUED`, `STALE_OUT_OF_ORDER_IGNORED`, `CLEARED_BEFORE_ARRIVED_TOMBSTONED`, `INVALID` (ARRIVED without direction; no audit row). Always audits the first four. `arrivedAt` is `nowMs`, never the client timestamp. Then the scheduler runs. While DEGRADED the vehicle is recorded but nothing moves. |
| `OPERATOR MANUAL_GREEN_REQUEST` | `REJECTED_DEGRADED`, `REJECTED_EMERGENCY_ACTIVE`, `REJECTED_LEASE_HELD` (another operator holds an unexpired lease), `INVALID` (bad phase or ttl), else `ACCEPTED`. Anonymous (no operatorId) counts as one identity, so anonymous re-requests extend. The same operator re-requesting extends (new expiry = now + ttl, ttl default 120 s, capped at 300 s) and may change phase. Rejections audit `MANUAL_REJECTED`. Grant audits `MANUAL_GRANTED`. Manual does not wait for min-green. |
| `OPERATOR RETURN_TO_AUTOMATIC` | MANUAL: lease cleared, `ACCEPTED`. Anyone may release a lease (the safe direction). DEGRADED with reason RECOVERY: `NOOP`. Latched DEGRADED and `controllerStatus != ONLINE`: `REJECTED_CONTROLLER_FAULT`. Latched DEGRADED and controller ONLINE (a failsafe was ACKed): `ACCEPTED`, reason becomes RECOVERY, a RECOVERY ALL_RED command is sent, and after its ACK plus the 2 s hold the junction returns to AUTOMATIC (audit `DEGRADED_CLEARED`). Otherwise `NOOP`. |
| `ACK` | See handshake below. |
| `TIMER` | Epoch must equal `state.epoch`, else `TIMER_IGNORED_STALE_EPOCH`. Otherwise `ACCEPTED` if it did something, `NOOP` if not. |
| `BOOT` | Mode DEGRADED(RECOVERY), desired ALL_RED, epoch+1, manual lease cleared, any pending command replaced by a RECOVERY ALL_RED command. Audit `CRASH_RECOVERY_STARTED`. After the good ACK plus 2 s hold: AUTOMATIC, audits `DEGRADED_CLEARED` and `CRASH_RECOVERY_COMPLETE`, scheduler runs. |

## Command and ACK handshake

- Command id: `${state.id}-${epoch}-${cmdSeq}`. Exactly one command is pending at a time (`state.pending`).
- Every SEND is accompanied by `SCHEDULE ACK_TIMEOUT afterMs=ACK_TIMEOUT_MS` (3 s, from send time).
- An ACK is applied only if `commandId === pending.commandId`, `result` is ACK and `reportedState === pending.state`. Then: `pending` cleared, `controllerStatus` ONLINE, `actual` updated, `STATE_CHANGED` audited.
  - YELLOW ACK: engine emits `SCHEDULE YELLOW_DONE afterMs=5000`.
  - ALL_RED ACK: `allRedSince = now`; engine emits `SCHEDULE ALL_RED_DONE afterMs=2000` if it is waiting for the hold (or goes straight on if it can).
  - GREEN ACK: `greenStartedAt = now`, target cleared, scheduler runs.
- Timers start from the ACK, never from the send.
- Ignored (audit `ACK_IGNORED`, state unchanged): no pending command or different id. `ACK_IGNORED_STALE` if the id looks like one this junction already issued (`cmdSeq` parsed from the id is <= `state.cmdSeq`), else `ACK_IGNORED_UNKNOWN_COMMAND`. An ACK without a valid `reportedState` is `INVALID`.
- Faults (all go to DEGRADED, desired ALL_RED, exactly one FAILSAFE `SEND`, epoch+1, `SCHEDULE FAILSAFE_RETRY`): NACK reply (reason NACK), OFFLINE reply (OFFLINE), `ACK_TIMEOUT` firing for an unanswered non-failsafe command (ACK_TIMEOUT), ACK whose `reportedState` differs from the command (DIVERGENCE; `actual` is set to what was reported). The outcome for a handled fault reply is `ACK_APPLIED`.
- Failsafe never re-trips: a NACK, OFFLINE, timeout or diverging reply on a FAILSAFE command only updates `controllerStatus`. `FAILSAFE_RETRY` (every `FAILSAFE_RETRY_MS`, 3 s) re-sends ALL_RED with a new command id (same epoch) while the failsafe is unanswered. A good ACK ends the retries. The junction stays latched DEGRADED until `RETURN_TO_AUTOMATIC`.

## Timers

All are stamped with the epoch current at the end of the `apply` that scheduled them. Each real desired-state change bumps the epoch and emits `CANCEL_TIMERS`, then re-arms `LEASE_EXPIRED` if a lease is active.

| Timer | Scheduled | On fire |
|---|---|---|
| `ACK_TIMEOUT` | with every SEND | still pending and >= 3 s old: DEGRADED(ACK_TIMEOUT) (quiet for FAILSAFE) |
| `YELLOW_DONE` | on yellow ACK, +5 s | issues ALL_RED. Refused (NOOP) if the yellow has run less than 5 s |
| `ALL_RED_DONE` | on ALL_RED ACK or when a green is blocked only by the hold, for the remaining hold | stable ALL_RED: issue green (if the hold has elapsed). Recovery: return to AUTOMATIC |
| `MIN_GREEN_EXPIRED` | when a switch is blocked only by min-green | scheduler re-evaluates |
| `STARVATION_CHECK` | when a switch is blocked and the other side will cross the 60 s cap or out-score the green plus hysteresis | scheduler re-evaluates |
| `LEASE_EXPIRED` | on manual grant and after every epoch bump while a lease exists | if the lease really expired: audit `MANUAL_EXPIRED`, AUTOMATIC, scheduler runs |
| `FAILSAFE_RETRY` | on entering DEGRADED and after each retry | see faults |

Duplicate timers can exist (for example two MIN_GREEN rechecks). They are harmless: the second one re-evaluates and finds nothing to do (`NOOP`).

## Scheduler rules (summary)

- Runs only from a stable GREEN or ALL_RED with no pending command. During a clearance only retargeting happens (and never bumps the epoch). The target freezes once desired is ALL_RED.
- DEGRADED: nothing runs. EMERGENCY (any ACTIVE emergency vehicle, outside DEGRADED): the emergency phase goes green. Already green: hold. May start before min-green; never truncates a running yellow or all-red. Revokes a lease (`MANUAL_PREEMPTED_BY_EMERGENCY`), audits `EMERGENCY_PREEMPTION`, and when the last emergency clears audits `RETURN_TO_AUTOMATIC` and mode is AUTOMATIC again.
- MANUAL holds the lease phase. AUTOMATIC scores phases (`DEFAULT_CONFIG`, `scoreBreakdown`), with hysteresis, min-green, an empty green side switching early, and the 60 s red-wait cap.
- GREEN is issued only when `canIssueGreen` is true: confirmed `actual = desired = ALL_RED`, no pending command, `now - allRedSince >= 2 s`, not DEGRADED, and the phase matches an active manual lease.
- The only places desired may jump to ALL_RED without YELLOW are FAILSAFE and RECOVERY commands (DEGRADED).

## Outcome to HTTP

`ENQUEUED`/`DEQUEUED`/`STALE_OUT_OF_ORDER_IGNORED`/`CLEARED_BEFORE_ARRIVED_TOMBSTONED`: 200 with that status. `INVALID`: 400. `ACCEPTED`: 202. `NOOP` on an operator command: 202 (nothing to do). `REJECTED_LEASE_HELD`: 409 LEASE_HELD. `REJECTED_EMERGENCY_ACTIVE`: 409 EMERGENCY_ACTIVE. `REJECTED_DEGRADED`: 409 JUNCTION_DEGRADED. `REJECTED_CONTROLLER_FAULT`: 409 CONTROLLER_FAULT (message is `outcome.detail`). `ACK_APPLIED`: applied true. `ACK_IGNORED_*`: applied false.

## Audit event types emitted

VEHICLE_ARRIVED, VEHICLE_CLEARED, STALE_OUT_OF_ORDER_IGNORED, CLEARED_BEFORE_ARRIVED_TOMBSTONED, COMMAND_SENT, ACK_APPLIED, ACK_IGNORED, STATE_CHANGED, ACK_TIMEOUT, NACK, CONTROLLER_OFFLINE, MANUAL_GRANTED, MANUAL_REJECTED, MANUAL_EXPIRED (also used when a lease is dropped by DEGRADED), MANUAL_PREEMPTED_BY_EMERGENCY, RETURN_TO_AUTOMATIC, EMERGENCY_PREEMPTION, CRASH_RECOVERY_STARTED, CRASH_RECOVERY_COMPLETE, DEGRADED_ENTERED, DEGRADED_CLEARED. Not emitted here (yours): JUNCTION_CREATED, DUPLICATE_IGNORED, IDEMPOTENCY_MISMATCH.

## Known limits

- The tombstone map grows with distinct vehicle ids.
- The engine trusts `nowMs` to be wall-clock epoch ms. A backward jump only clamps waits to 0.
- `scoreBreakdown.maxWaitSec` is 0 for the phase that is currently green or yellow.
