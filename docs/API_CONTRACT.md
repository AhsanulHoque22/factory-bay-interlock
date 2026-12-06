# API contract (frozen for the build)

Base path `/api`. JSON in and out. The server listens on `PORT` (default 3000) and `HOST` (default `127.0.0.1`; set `HOST=0.0.0.0` to expose it). The web dev server (Vite, port 5173) proxies `/api` to it.
Other codes: `503 SHUTTING_DOWN` while the server is closing.
Error body for every non-2xx response: `{ "error": { "code": "STRING_CODE", "message": "human text" } }`.

## Signals in responses

- `desiredState` / `actualState`: one of `ALL_RED | NS_GREEN | NS_YELLOW | EW_GREEN | EW_YELLOW`.
- `desiredSignals` / `actualSignals`: `{ NORTH, SOUTH, EAST, WEST }`, each `RED | YELLOW | GREEN`, derived from the state (NS_GREEN gives NORTH and SOUTH `GREEN`, EAST and WEST `RED`).
- `mode`: `AUTOMATIC | MANUAL | EMERGENCY | DEGRADED`. `modeReason` is non-null only when DEGRADED: `RECOVERY | NACK | OFFLINE | ACK_TIMEOUT | DIVERGENCE`.
- `controllerStatus`: `ONLINE | OFFLINE | DEGRADED`.

## Junction snapshot

```json
{
  "id": "A",
  "name": "Junction A",
  "mode": "AUTOMATIC",
  "modeReason": null,
  "controllerStatus": "ONLINE",
  "desiredState": "NS_GREEN",
  "actualState": "NS_GREEN",
  "desiredSignals": { "NORTH": "GREEN", "SOUTH": "GREEN", "EAST": "RED", "WEST": "RED" },
  "actualSignals":  { "NORTH": "GREEN", "SOUTH": "GREEN", "EAST": "RED", "WEST": "RED" },
  "queues": { "NORTH": 0, "SOUTH": 0, "EAST": 2, "WEST": 0 },
  "activeVehicles": [
    { "vehicleId": "F2", "direction": "EAST", "vehicleType": "FORKLIFT", "arrivedAt": 1765060000000, "waitSec": 12 }
  ],
  "scores": { "NS": { "score": 0, "maxWaitSec": 0 }, "EW": { "score": 17, "maxWaitSec": 12 } },
  "manual": null,
  "pendingCommand": null,
  "controller": { "behavior": "AUTO_ACK", "delayMs": 200 },
  "committed": true,
  "serverTime": 1765060012000,
  "updatedAt": 1765060011000
}
```

`committed`: `true` when the snapshot is exactly what is on disk; `false` for the few milliseconds (one group-commit window) while it reflects a write that is staged but not yet committed. An acknowledged write is always committed; only a concurrent `GET` can see `false`.
`manual` when set: `{ "phase": "NS", "operatorId": "op1" | null, "expiresAt": 1765060120000 }`.
`pendingCommand` when set: `{ "commandId": "A-3-1", "state": "NS_YELLOW", "purpose": "TRANSITION" }`.

## Endpoints

### `POST /api/junctions`
Body `{ "id"?: string, "name": string }`. Creates a junction that starts safely in `ALL_RED`, `AUTOMATIC`, `ONLINE`. No command is sent to the controller at creation (the simulated plant starts at ALL_RED); the 2 s all-red hold counts from creation, so the first green is issued no earlier than 2 s after it.
`201` snapshot. `400` invalid. `409 JUNCTION_EXISTS` if the id is taken. `409 JUNCTION_LIMIT` once 50 junctions exist. If `id` is omitted the server assigns the next free letter (A, B, C, ...).

### `DELETE /api/junctions/:id`
Closes a junction (role admin): its timers stop, and its state, queues and dedupe memory are removed. The append-only audit log is kept and receives a `JUNCTION_CLOSED` row. `200 { "closed": true, "id": "QA1" }`. `404 JUNCTION_NOT_FOUND`. The id can be created again afterwards. The console uses this to remove the scratch junctions (QA1, QA2, ...) that the evaluation suite creates.

### `GET /api/junctions` and `GET /api/junctions/:id`
`200` an array of snapshots, or one snapshot. `404 JUNCTION_NOT_FOUND`.

### `POST /api/telemetry/events`
Body (snake_case):
```json
{
  "event_id": "e1", "event_type": "VEHICLE_ARRIVED", "vehicle_id": "F2",
  "vehicle_type": "FORKLIFT", "sequence_no": 1, "timestamp": "2026-12-07T09:00:00Z",
  "junction_id": "A", "direction": "EAST"
}
```
- `junction_id` optional: defaults to the first junction. `direction` required on `VEHICLE_ARRIVED`, ignored on `VEHICLE_CLEARED`.
- `event_type` values: `VEHICLE_ARRIVED`, `VEHICLE_CLEARED`. `vehicle_type`: `EMERGENCY | TRUCK | FORKLIFT | EMPLOYEE_VEHICLE`. `sequence_no` is an integer >= 0. `vehicle_id` is 1 to 64 characters (any text, including `__proto__`); a string `timestamp` is at most 64 characters.
- `200 { "status": "...", "junction_id": "A" }` where status is one of `ENQUEUED`, `DEQUEUED`, `DUPLICATE_IGNORED`, `STALE_OUT_OF_ORDER_IGNORED`, `CLEARED_BEFORE_ARRIVED_TOMBSTONED`.
- A repeated `event_id` always returns `200 DUPLICATE_IGNORED` (the stored payload hash ignores `timestamp`; a different payload under the same id is audited as `IDEMPOTENCY_MISMATCH`, never a 409).
- `400 INVALID_PAYLOAD` for a malformed body. `404 JUNCTION_NOT_FOUND` for an unknown junction; the `event_id` is NOT recorded in that case.

### `POST /api/junctions/:id/commands`
Body `{ "command": "MANUAL_GREEN_REQUEST" | "RETURN_TO_AUTOMATIC", "direction"?: Direction, "phase"?: "NS"|"EW", "operator_id"?: string, "ttl_seconds"?: number }`.
`MANUAL_GREEN_REQUEST` needs `direction` or `phase`. `operator_id` is honoured only when authentication is disabled; with auth on the identity is the token's name and the body value is ignored. Clients never send raw signal states; a body with a field such as `state`, `signals`, `desired_state` or `actual_state` posted to this commands endpoint gets `400 RAW_STATE_WRITE_REJECTED`. There is no endpoint that accepts raw lamp states.
- `202 { "accepted": true, "mode": "MANUAL" }`.
- `409 LEASE_HELD` another operator holds an active lease. `409 EMERGENCY_ACTIVE`. `409 JUNCTION_DEGRADED` for `MANUAL_GREEN_REQUEST` while DEGRADED. `404`. `400`.
- `RETURN_TO_AUTOMATIC` also clears a latched DEGRADED: it commands ALL_RED, waits for a fresh ACK plus the 2 s hold, then resumes AUTOMATIC. If the controller is still faulty it answers `409 CONTROLLER_FAULT` with the reason.

### `POST /api/controller/ack`
Simulates a controller reply. Body `{ "junction_id": string, "command_id": string, "result": "ACK" | "NACK" | "OFFLINE", "reported_state"?: SignalState, "delay_ms"?: number }`.
`delay_ms` delivers the reply after that delay. `200 { "applied": true | false, "outcome": "ACK_APPLIED" | "ACK_IGNORED_UNKNOWN_COMMAND" | "ACK_IGNORED_STALE" | "DELIVERY_SCHEDULED" }`. With `delay_ms` the outcome is not known yet, so the response is always `{ "applied": false, "outcome": "DELIVERY_SCHEDULED" }`; the real result is audited when the reply is delivered. At most 100 delayed replies may be pending per junction: the 101st gets `429 TOO_MANY_PENDING`. `404 JUNCTION_NOT_FOUND`. A late or unknown command id is audited, never a 500.

### `PUT /api/junctions/:id/controller`
Fault injection for the simulated PLC. Body `{ "behavior": "AUTO_ACK" | "MANUAL_ACK" | "ALWAYS_NACK" | "OFFLINE" | "SLOW_ACK", "delay_ms"?: number }`.
`AUTO_ACK` replies ACK after `delay_ms` (default 200). `MANUAL_ACK` never auto-replies (use `/api/controller/ack`). `SLOW_ACK` replies after `delay_ms` (default 4000, longer than the 3 s watchdog). `200` the snapshot.

### `GET /api/junctions/:id/history`
Query `event_type`, `direction`, `mode`, `limit` (default 100; a larger value is clamped to 500, not rejected), `before_id`.
`200 { "items": [ { "id": 12, "junctionId": "A", "eventType": "VEHICLE_ARRIVED", "direction": "EAST", "mode": "AUTOMATIC", "desiredState": "NS_GREEN", "actualState": "NS_GREEN", "details": {}, "createdAt": 1765060011000 } ], "nextBeforeId": 12 | null }`, newest first. `404`.

### `GET /api/health`
`200 { "status": "ok", "junctions": 1, "uptimeSec": 12 }`.

## Event type names written to the audit log
Telemetry: `VEHICLE_ARRIVED`, `VEHICLE_CLEARED`, `DUPLICATE_IGNORED`, `IDEMPOTENCY_MISMATCH`, `STALE_OUT_OF_ORDER_IGNORED`, `CLEARED_BEFORE_ARRIVED_TOMBSTONED`.
Signals: `COMMAND_SENT`, `ACK_APPLIED`, `ACK_IGNORED`, `STATE_CHANGED`, `ACK_TIMEOUT`, `NACK`, `CONTROLLER_OFFLINE`.
Control: `MANUAL_GRANTED`, `MANUAL_REJECTED`, `MANUAL_EXPIRED`, `MANUAL_PREEMPTED_BY_EMERGENCY`, `RETURN_TO_AUTOMATIC`, `EMERGENCY_PREEMPTION`.
Lifecycle: `JUNCTION_CREATED`, `JUNCTION_CLOSED`, `CRASH_RECOVERY_STARTED`, `CRASH_RECOVERY_COMPLETE`, `DEGRADED_ENTERED`, `DEGRADED_CLEARED`.
Other: `EMERGENCY_EXPIRED` (an ACTIVE emergency older than 120 s stops counting), `COMMAND_SEND_FAILED` (the controller adapter threw; the ACK watchdog will degrade the junction).

## Clarifications (resolved during the build)
- History items: `direction` may be `null` (junction-level events); `mode` is always set (the junction mode at the time of the event).
- A `VEHICLE_CLEARED` for a vehicle never seen returns `200 CLEARED_BEFORE_ARRIVED_TOMBSTONED`.
- Junction ids match `^[A-Za-z0-9_-]{1,12}$`; names are 1 to 40 characters. Violations return `400 INVALID_PAYLOAD`.
- Dedupe memory: `processed_events` older than 24 h and CLEARED vehicle records older than 1 h are pruned, so a replay older than that window is treated as new.
- `pendingCommand.purpose` is one of `TRANSITION | FAILSAFE | RECOVERY`.
- The console polls `GET /api/junctions` every 3 s and `GET /api/junctions/:id` every 1 s.
