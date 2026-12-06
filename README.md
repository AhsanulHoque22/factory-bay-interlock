# Factory Floor Traffic and Bay Interlock System

Take-home submission for CSI Smart Tech (Full Stack Developer Intern). A traffic-signal interlock for factory junctions: forklifts, AGVs, trucks and emergency vehicles report arrivals, a scheduler decides which axis gets green, and a safety layer makes sure North/South and East/West are never green together.

- **Backend**: Node 24, TypeScript, Fastify 5, Zod, SQLite (better-sqlite3).
- **Frontend**: React + Vite operator console (1 s polling).
- **Domain engine**: one pure function, `apply(state, input, nowMs)`, tested with no HTTP and no browser.
- **Docs**: [docs/API_CONTRACT.md](docs/API_CONTRACT.md) (endpoints), [docs/OPERATIONS.md](docs/OPERATIONS.md) (run, deploy, drills), [server/src/domain/ENGINE.md](server/src/domain/ENGINE.md) (engine semantics).

## Contents

1. [Run it](#run-it)
2. [Architecture and concurrency strategy](#1-architecture-and-concurrency-strategy)
3. [Scheduling and state machine](#2-scheduling-and-state-machine)
4. [Crash recovery protocol](#3-crash-recovery-protocol)
5. [Assumptions, questions, requirement issues](#4-assumptions-questions-requirement-issues)
6. [Implementation status and next steps](#5-implementation-status-and-next-steps)
7. [AI / tool usage](#6-ai--tool-usage)
8. [Testing and drill results](#testing-and-drill-results)
9. [API quick reference](#api-quick-reference)

The numbered sections 1 to 6 follow the six sections the assignment requires, in order.

## Run it

**Prerequisite**: Node 24 (`.nvmrc` says `24`). `better-sqlite3` is compiled or downloaded during `npm install`.

```bash
nvm use            # picks Node 24 from .nvmrc
npm install
npm run dev        # API on http://127.0.0.1:3000, web console on http://localhost:5173
npm test           # server tests (Vitest)
```

The Vite dev server proxies `/api` to the API, so open `http://localhost:5173`. With no junctions yet, create one in the console (or `POST /api/junctions`); the first one without an id is named `A`.

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | API port |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` inside the image) |
| `DB_PATH` | `./data/bay.db` (relative to `server/`) | SQLite file; `/data/bay.db` in the image |

**Containers** (details and caveats in [docs/OPERATIONS.md](docs/OPERATIONS.md)):

```bash
podman build --format docker -t bay-api . && podman build --format docker --target web -t bay-web .
podman run -d -v bay-data:/data -p 3000:3000 localhost/bay-api
# or: docker compose up --build   (api on :3000, web on :8080)
```

Other scripts: `npm run typecheck`, `npm run build` (web bundle).

---

## 1. Architecture and concurrency strategy

```
 HTTP (Fastify routes + Zod)            web console (React, polls /api)
        |
        v
 +-------------------- application shell (imperative) --------------------+
 |  Coordinator: per-junction KeyedMutex                                   |
 |    load state -> apply() -> ONE SQLite transaction -> arm timers -> send|
 |  TimerRegistry (setTimeout, never persisted)                            |
 +-----------+----------------------------+--------------------+-----------+
             |                            |                    |
             v                            v                    v
   domain/apply  (pure)         SQLite store (WAL,       SimulatedController
   state machine, scheduler,    synchronous=FULL)        (the "PLC": ACK / NACK /
   telemetry tracker,           junctions, vehicles,     OFFLINE / delayed ACK)
   canIssueGreen                processed_events,
                                append-only audit_logs
```

- **Functional core, imperative shell.** `apply(state, input, nowMs, config)` in `server/src/domain` takes a state and an input (telemetry, operator command, controller ACK, timer, boot) and returns `{ state, effects, outcome }`. It has no clock, timers or I/O. Effects are data: `AUDIT`, `SCHEDULE`, `CANCEL_TIMERS`, `SEND`. The shell in `server/src/application` runs them.
- **Desired versus actual state.** The engine tracks what it asked for (`desired`) and what the controller confirmed (`actual`). Timers start from the ACK, not from the send, so a slow ACK cannot shorten a real yellow. A NACK, OFFLINE reply, ACK timeout (3 s) or an ACK that reports a different state moves the junction to `DEGRADED` with desired `ALL_RED`.
- **Persist-then-send.** For each input the shell writes the new state, the audit rows and the `processed_events` row in one transaction. Only after the commit does it arm timers and send commands to the controller. A crash can lose a command that was never sent; it cannot leave a sent command that the database does not know about.
- **Epoch guard.** Every real desired-state change bumps `epoch`. Each timer carries the epoch it was created in. A timer that fires after the state moved on is dropped by the engine (`TIMER_IGNORED_STALE_EPOCH`).
- **`canIssueGreen`.** A GREEN command is issued only when desired and actual are both confirmed `ALL_RED`, no command is pending, at least 2 s have passed since the ALL_RED was confirmed, the junction is not DEGRADED, and the phase matches any active manual lease. Two greens are also unrepresentable in the `SignalState` type (`NS_GREEN` and `EW_GREEN` are separate values and there is no edge between them), but that only covers desired state. The `actual` state is the reason `canIssueGreen` exists.
- **Clients send intents only.** There is no endpoint that accepts lamp states. A command body containing `state`, `signals`, `desired_state` or `actual_state` gets `400 RAW_STATE_WRITE_REJECTED`.
- **Audit log.** `audit_logs` has `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort, so rows cannot be changed through SQL on that connection.

### Concurrency, told honestly

Every state-changing input for a junction runs inside `KeyedMutex.runExclusive(junctionId, ...)`, a per-key FIFO promise chain. Different junctions run in parallel; one junction is strictly serial.

The honest part: `apply()` and better-sqlite3 are both **synchronous**. On one Node thread, a block of purely synchronous code cannot be interleaved by another request. So in production today the mutex protects the sequence *load, apply, commit, arm, send* only because that sequence contains an `await` boundary (the coordinator's `run` is an async function, and replies, timers and delayed ACKs re-enter through the same lock). It is cheap insurance and it is what keeps the design correct if anything async (a real network call to a PLC, a Postgres driver) is ever added between load and commit. I do not claim it is fixing a race that the current synchronous code has.

What the tests show:

- `server/tests/application/lock.test.ts` uses a test seam, `yieldInLock`, that awaits twice inside the critical section. With the seam, 20 concurrent telemetry requests for one junction must still produce exactly 20 queued vehicles and never more than one request inside the section; two junctions must overlap (so locks are per key, not global). Without the mutex that test would lose updates, so the mutex is load-bearing *under that seam*.
- `keyedMutex.test.ts` covers FIFO order, error isolation and map cleanup.

What they do not show: they do not prove the production code path has a race without the mutex, they do not exercise multiple processes, and SQLite is single-writer, so running two API processes against one file is unsupported (see limits).

Reads (`GET`) are synchronous and take no lock; they see the last committed state.

---

## 2. Scheduling and state machine

**Signal states**: `ALL_RED`, `NS_GREEN`, `NS_YELLOW`, `EW_GREEN`, `EW_YELLOW`.

```
ALL_RED --(2 s hold, canIssueGreen)--> NS_GREEN | EW_GREEN
NS_GREEN --> NS_YELLOW (5 s, from the ACK) --> ALL_RED (2 s hold, from the ACK) --> EW_GREEN
```

There is no direct GREEN to GREEN edge. Timings: min green 10 s, yellow 5 s, all-red 2 s, ACK timeout 3 s (`DEFAULT_CONFIG` in `server/src/domain/types.ts`).

**Modes**: `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED`. `modeReason` is set only for DEGRADED (`RECOVERY`, `NACK`, `OFFLINE`, `ACK_TIMEOUT`, `DIVERGENCE`).

### Scoring formula

For each phase (NS, EW), over its waiting non-emergency vehicles:

```
score(P) = sum over waiting vehicles of (W_COUNT + W_TYPE[type])
         + W_WAIT_PER_SEC * maxWaitSec
         + HYSTERESIS if P is the current green

W_COUNT = 2, W_TYPE = { TRUCK 12, FORKLIFT 6, EMPLOYEE_VEHICLE 2 }
W_WAIT_PER_SEC = 0.25, HYSTERESIS = 10
wait(v) = max(0, now - max(arrivedAt, redSince[phase]))     (0 while the phase is not red)
```

- The wait term uses the **longest** wait (`maxWaitSec`), added once, not the sum of all waits. Summing would let a long queue of old vehicles drown out priority and starvation rules. Example from the engine doc: ten trucks waiting 60 s score 10 x 14 + 15 = 155.
- **Starvation protection**: a side whose longest red-anchored wait exceeds `MAX_RED_WAIT_MS` (60 s) wins the next switch regardless of score, still respecting min-green and the full clearance. If both sides exceed 60 s, ties break by longest wait, then score, then NS.
- **Hysteresis and early switch**: the current green gets +10, and a green side with an empty queue can switch before min-green ends.
- **Emergency** is handled before scoring: an ACTIVE `EMERGENCY` vehicle younger than `MAX_EMERGENCY_MS` (120 s) gets its phase green through the full YELLOW, ALL_RED, GREEN sequence. Already green means hold. It revokes a manual lease (`MANUAL_PREEMPTED_BY_EMERGENCY`). When the last emergency clears, the junction returns to AUTOMATIC.
- **Liveness**: the scheduler only runs from a stable GREEN or ALL_RED with no pending command. Timers `MIN_GREEN_EXPIRED` and `STARVATION_CHECK` re-evaluate a blocked switch so a waiting vehicle is not forgotten. No request handler sleeps; all waiting is timers.

### Operator policy (spec 3C)

| Situation | Behaviour |
|---|---|
| `MANUAL_GREEN_REQUEST` | Grants a lease on a phase. TTL default 120 s, max 300 s, optional `operator_id`. Manual does not wait for min-green but still goes through YELLOW and ALL_RED. |
| Same operator again | Extends the lease and may change phase. Anonymous requests count as one identity. |
| Different operator while a lease is held | `409 LEASE_HELD`. There is no `force` takeover. |
| Emergency during MANUAL | Emergency wins, lease revoked and audited. |
| `MANUAL_GREEN_REQUEST` during EMERGENCY or DEGRADED | `409 EMERGENCY_ACTIVE` / `409 JUNCTION_DEGRADED`. |
| Lease expiry | `LEASE_EXPIRED` timer returns the junction to AUTOMATIC (`MANUAL_EXPIRED` audited). |
| `RETURN_TO_AUTOMATIC` | Releases a lease. Also clears a *latched* DEGRADED (see below). |

### Controller handshake

One command is pending at a time. The simulated controller ACKs after about 200 ms by default, so the system runs with no grader input. `PUT /api/junctions/:id/controller` switches it to `MANUAL_ACK`, `ALWAYS_NACK`, `OFFLINE` or `SLOW_ACK`, and `POST /api/controller/ack` injects ACK, NACK, OFFLINE or a delayed reply. A late, duplicate or unknown ACK is audited and ignored, never a 500.

The failsafe `ALL_RED` command is re-sent every 3 s with the **same** command id while unanswered, so a slow controller's ACK still matches. The junction stays latched in DEGRADED until `RETURN_TO_AUTOMATIC`. One consequence: while latched DEGRADED, an emergency vehicle waits for an operator.

---

## 3. Crash recovery protocol

Timers live in memory and are never persisted. State, vehicles, `processed_events` and the audit log are persisted (WAL, `synchronous=FULL`).

On boot, every persisted junction gets one `BOOT` input:

1. Mode becomes `DEGRADED` with reason `RECOVERY`, desired `ALL_RED`, epoch + 1, manual lease cleared, any pending command replaced by a `RECOVERY` `ALL_RED` command. Audit `CRASH_RECOVERY_STARTED`.
2. The controller ACKs `ALL_RED`. Then the 2 s all-red hold runs from that ACK.
3. The junction returns to `AUTOMATIC`, audits `DEGRADED_CLEARED` and `CRASH_RECOVERY_COMPLETE`, and the scheduler runs again.

The server never resumes a GREEN or YELLOW after a restart. Its own record shows what it asked for, not what the lamps did, so the safe move is always to force `ALL_RED` first. The cost is about 2 s plus one controller round trip after every restart. The vehicle queues survive, so the first green after recovery is chosen from the real queues.

If the recovery ACK never comes, the junction stays DEGRADED with a real reason (not auto-cleared) and needs `RETURN_TO_AUTOMATIC`.

A transaction either commits the state and its audit rows together or neither, so a kill between steps cannot leave a half-written transition. The crash drill below kills the process with SIGKILL during a yellow and checks this end to end.

---

## 4. Assumptions, questions, requirement issues

### Assumptions about the spec

- **Sequence numbers** are assumed strictly increasing per `(junction_id, vehicle_id)`. The spec does not say whether they are per vehicle or per sensor. Rule: an event is stale if `seq < last_seq`, or if `seq == last_seq` unless it is a CLEARED hitting an ACTIVE record. At equal numbers CLEARED beats ARRIVED. (Plain `<=` strands a vehicle on ARRIVED 1 then CLEARED 1; plain `<` lets a swapped ARRIVED 1 after CLEARED 1 create a phantom vehicle. I ran 9 orderings against this rule.)
- **`junction_id` is optional** on telemetry and defaults to the first junction, because the spec's payload has no junction field.
- **`direction` is required only on `VEHICLE_ARRIVED`.** The spec's payload has no direction either. `VEHICLE_CLEARED` reads it from the stored record. A CLEARED for a vehicle never seen returns `200 CLEARED_BEFORE_ARRIVED_TOMBSTONED`, so a late ARRIVED does not create a phantom.
- **Arrival time is server receipt time.** The client `timestamp` is informational and excluded from the idempotency hash, so a retry with a fresh timestamp is still a duplicate. Client clocks cannot decide ties.
- **Duplicate `event_id`** always returns `200 DUPLICATE_IGNORED`. A different payload under the same id is audited as `IDEMPOTENCY_MISMATCH`, not rejected with 409, because the spec only says "dedupe by event_id".
- An unknown junction returns 404 and does **not** record the `event_id`, so the corrected retry is not swallowed.
- **"Immutable" audit log** is enforced with SQLite triggers, which stop `UPDATE` and `DELETE` through SQL. Someone with file access can still edit the database file.
- **Persisted time** uses wall-clock epoch milliseconds through an injected `Clock`. Elapsed times are clamped with `max(0, ...)` so a backward clock jump cannot produce negative waits.

### Where this build differs from the supplied architecture PDF or the spec

| Topic | Decision | Reason |
|---|---|---|
| Scoring | Max wait term (0.25 per second of the longest wait) plus a hard 60 s cap, not a sum of waits or a quadratic ramp with a +10,000 floor | Simple, documented, one test proves the bound. The PDF's ramp has a jump at 180 s and its worked number (218.0 at 120 s) did not match its final formula. |
| `DEGRADED` reason `RECOVERY` | Auto-clears after a good ACK plus the 2 s hold | Otherwise any restart leaves the console locked until an operator acts. Faults (NACK, OFFLINE, timeout, divergence) still latch. |
| `RETURN_TO_AUTOMATIC` | Also clears a latched DEGRADED: ALL_RED, fresh ACK, 2 s hold, then AUTOMATIC. Refused with `409 CONTROLLER_FAULT` while the controller is still faulty. No separate `RESET_FAIL_SAFE` command | The spec lists only two commands, and a client using only those must not get stuck. |
| Boot | Always forces ALL_RED. GREEN is never resumed after a crash | The recorded state is what the server asked for, not what the lights did. A 2 s delay is cheaper than one wrong green. |
| Emergency timeout | An ACTIVE emergency older than `MAX_EMERGENCY_MS` (120 s) is treated as a TRUCK-weight vehicle (`EMERGENCY_EXPIRED`) | A lost CLEARED event must not hold one side green forever. |
| Fail-safe jump | `FAILSAFE` and `RECOVERY` commands may go straight to ALL_RED while DEGRADED. This is the **only** exception to yellow-then-all-red | If the controller is faulty, waiting 5 s for a yellow that may never be confirmed is worse. |
| "Zero conflicting greens by construction" | Not claimed | True only for desired state. Actual state needs `canIssueGreen` and ACK validation. |
| 409 on a changed payload for a reused `event_id` | Not used (200 `DUPLICATE_IGNORED`, audited) | Avoids failing a simple replay test. |
| Operator `force` takeover | Not implemented | Not in the spec, adds a path to test. Same-operator extend plus `409 LEASE_HELD` is the documented policy. |
| Live updates | 1 s polling, no SSE | The spec allows polling. It removes reconnect bugs. |
| Standards | No claim of NEMA, NTCIP or MUTCD compliance | Not verified. |

### Questions I would ask the author of the spec

- Are sequence numbers per vehicle, per sensor, or per junction?
- Should `junction_id` and `direction` be part of the telemetry payload? The sample fields do not include them.
- Is a client-supplied `timestamp` meant to drive wait time, or is server receipt time acceptable?
- Should a repeated `event_id` with a different body be an error?
- Who can take over a manual lease, and is there a supervisor role?

---

## 5. Implementation status and next steps

**Done**

- All of section 3 of the spec: telemetry (idempotent, out-of-order safe), scheduling with starvation protection, emergency and manual override with documented policy, per-junction serialisation, controller ACK/NACK/OFFLINE/delayed ACK, filterable history, junction creation, persisted state and audit log, crash recovery.
- Frontend (section 4): live view of desired versus actual signals, queues, mode and controller status; control panel for arrivals, clearances, emergencies, manual override and controller faults; a one-click Concurrent Stress Test; filterable audit history; junction switcher and creation form; loading and disabled states; error banners.
- Dockerfile (api and web targets), `compose.yaml`, Kubernetes manifests, four chaos drills, a smoke script.
- API docs: [docs/API_CONTRACT.md](docs/API_CONTRACT.md). There is no Postman or Swagger export.

**Not done**

- MQTT transport (bonus).
- Authentication and authorisation.
- SSE or WebSocket for the console.
- Real controller adapter; the controller is a simulator.
- Controller-side command epochs, retry backoff (fixed 3 s retry only), periodic polling of the controller's real state, hardware conflict monitor.
- Multi-node operation, backup automation.

**Next steps, in order**: API auth; SSE; replace the simulator behind the same adapter interface; move to Postgres (with row locks or optimistic locking) if more than one API process is needed.

### Known limits and trade-offs

- **Throughput is limited by synchronous SQLite.** `synchronous=FULL` fsyncs per commit, and the engine path is synchronous. Expect on the order of 100 to 150 requests per second per process on a dev box, with tail latency (see the load drill below, p99 above 1 s with a few multi-second outliers). Fine for a factory junction, not a capacity figure.
- **One writer.** SQLite is a single-writer file, so the Kubernetes Deployment is one replica with `strategy: Recreate`. No HA.
- **The controller is a simulator.** The drills test control logic and persistence, not real PLC behaviour.
- **Soak was 90 s**, not hours. RSS is a trend indicator only.
- **Retention windows.** CLEARED vehicle records (tombstones) older than 1 h and `processed_events` older than 24 h are pruned. A replay older than that window is treated as a new event, which could re-queue a vehicle.
- **Stale `actualState` right after a crash.** The stored `actual` is whatever was last confirmed before the crash until the recovery ACK arrives (about 200 ms with the simulator). Clients should read `mode` and `modeReason` (DEGRADED/RECOVERY) before trusting `actualState`.
- **Expired emergencies** fall back to TRUCK weight rather than disappearing.
- **No authentication.** Anyone who can reach the port can send commands. Bind to localhost or put it behind a proxy.
- **Web console polls** (1 s for the active junction, 3 s for the list). No SSE.
- **Fault-state emergencies**: while latched DEGRADED, nothing is scheduled, including emergencies.
- Kubernetes manifests were only syntax-checked, and `docker compose` was not run (see below).

---

## 6. AI / tool usage

This project was built with Claude Code (Anthropic). I used it for most of the typing and for review passes. The review passes were separate subagents with narrow briefs: a domain-engine reviewer, an infrastructure reviewer, a UI reviewer, a wiring reviewer, an SRE reviewer, an architecture reviewer, a code reviewer, a QA pass that ran mutation testing, and a DevOps pass that wrote and ran the drills.

My part: I set the architecture and the decisions listed in section 4 (including the places where I overrode the supplied architecture document), picked the scope, and ran the tests, drills and the walkthrough below myself before writing any claim in this file. Reviewer findings were inputs; I accepted, changed or rejected each one. I did not take generated test results on trust: the numbers in this README come from runs of the commands shown.

Tools: Claude Code, Node/npm, Vitest, Podman.

---

## Testing and drill results

### `npm test`

Verified run on Node 24.20.0: **18 test files, 189 tests, all passing**, about 11 s.

| Area | What it covers |
|---|---|
| `tests/domain` | Engine transitions, scheduler, telemetry tracker, signal derivation, and the **invariants fuzz**: 400 seeded random sequences of 120 steps (telemetry, operator commands, ACK faults, timers, boots) plus 150 sequences with timers firing early, asserting no two greens and no yellow/all-red skipping after every step. A determinism test checks that a seed reproduces its run. |
| `tests/application` | Mutex (FIFO, errors, cleanup), the `yieldInLock` seam test, coordinator flows, timers, retention, hostile vehicle ids (`__proto__` and similar), scale. |
| `tests/infrastructure` | Store, audit triggers, simulated controller, fake clock. |
| `tests/transport` | Route tests and a **black-box acceptance suite** that drives the HTTP API as a client of the assignment would. |
| `tests/qa` | Tests added after mutation testing (below). |

**Mutation testing** (hand-run by the QA pass): 33 mutations of the safety logic, 4 survived, and `tests/qa/survivors.test.ts` was added to kill them. That harness is not part of the repo, so treat the 33 and 4 as a report of that pass, not something `npm test` reproduces.

### Chaos drills

`scripts/chaos/*.mjs` (plain Node). Each drill starts its own server (a podman container if the `localhost/bay-api` image exists, otherwise `tsx` on a temp DB), then cleans up. The crash, fault and load results below are from runs under **podman**. The soak ran with `MODE=tsx` (a plain Node process): my first podman soak was killed when another process on the same machine removed `bay-drill-*` containers mid-run, so I re-ran it that way. All on a shared dev box.

| Drill | Result | What it checked |
|---|---|---|
| `crash-drill` | 10/10 checks, 10 s | SIGKILL during `EW_YELLOW`, restart on the same volume: desired is ALL_RED at the first response, DEGRADED/RECOVERY then AUTOMATIC, never two greens, `CRASH_RECOVERY_STARTED` and `CRASH_RECOVERY_COMPLETE` audited. |
| `fault-drill` | 11/11 checks, 29 s | ALWAYS_NACK, OFFLINE and SLOW_ACK each force DEGRADED with desired ALL_RED; AUTO_ACK plus `RETURN_TO_AUTOMATIC` restores AUTOMATIC; no unsafe snapshot in 603 polls. |
| `load-drill` | 8/8 checks, 16 s | 2001 sends, 1601 distinct events, 400 duplicates, out-of-order and emergency traffic: zero 5xx, one first-time outcome per event id, audit rows equal the ENQUEUED and DEQUEUED counts, queues never negative. 166 req/s in this run; POST latency p50 266 ms, p95 406 ms, p99 1044 ms, max 5261 ms. |
| `soak-drill` | 8/8 checks, 93 s (run with `MODE=tsx`) | 90 s on two junctions, 979 events, 1700 polls. Junction A is skewed so a lone EW vehicle has to wait for the starvation cap: worst red wait 67.5 s against a 70 s bound. No unsafe snapshot, RSS grew 31.1 MiB (limit 100). |

The load figures include rootless podman networking overhead and a concurrency-50 client on a shared machine, so read them as relative. The 166 req/s here is above the 100 to 150 I quote as the typical range; I did not re-run it enough times to give a tighter number.

Safety in the drills is **sampled over HTTP**. A glitch shorter than the polling interval could be missed. The audit log and the unit tests are the stronger evidence.

### What was not exercised

- **`docker compose` was not run** (no Docker daemon was used). `compose.yaml` was syntax-checked and its two images were built and run individually with podman; `scripts/smoke-web.sh` reproduces the compose wiring by hand.
- **No real Kubernetes cluster.** `deploy/k8s/*.yaml` were only syntax-checked.
- No real PLC, no multi-hour soak, no node or disk failure (SIGKILL of a container is not one).

---

## API quick reference

Full request and response shapes, error codes and audit event names are in [docs/API_CONTRACT.md](docs/API_CONTRACT.md). Errors are `{ "error": { "code", "message" } }`.

| Method and path | Purpose |
|---|---|
| `POST /api/junctions` | Create a junction (starts ALL_RED, AUTOMATIC). Optional `id`. |
| `GET /api/junctions`, `GET /api/junctions/:id` | Snapshot(s): desired and actual signals, queues, mode, scores. |
| `POST /api/telemetry/events` | `VEHICLE_ARRIVED` / `VEHICLE_CLEARED`, idempotent by `event_id`. |
| `POST /api/junctions/:id/commands` | `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`. |
| `POST /api/controller/ack` | Simulate ACK, NACK, OFFLINE or a delayed reply. |
| `PUT /api/junctions/:id/controller` | Set simulator behaviour (fault injection). |
| `GET /api/junctions/:id/history` | Audit log, newest first. Filters `event_type`, `direction`, `mode`, `limit`, `before_id`. |
| `GET /api/health` | Liveness. |

### Walkthrough (run against a local server)

```bash
# terminal 1
PORT=3917 DB_PATH=$(mktemp -d)/bay.db npm start -w server

# terminal 2
B=http://127.0.0.1:3917/api
curl -s $B/health
curl -s -X POST $B/junctions -H 'content-type: application/json' -d '{"name":"Junction A"}'
curl -s -X POST $B/telemetry/events -H 'content-type: application/json' -d '{
  "event_id":"e1","event_type":"VEHICLE_ARRIVED","vehicle_id":"F2","vehicle_type":"FORKLIFT",
  "sequence_no":1,"timestamp":"2026-12-07T09:00:00Z","direction":"EAST"}'
# same body again -> {"status":"DUPLICATE_IGNORED", ...}
curl -s $B/junctions/A
curl -s -X POST $B/junctions/A/commands -H 'content-type: application/json' \
  -d '{"command":"MANUAL_GREEN_REQUEST","phase":"NS","operator_id":"op1"}'
curl -s -X POST $B/junctions/A/commands -H 'content-type: application/json' \
  -d '{"command":"MANUAL_GREEN_REQUEST","phase":"EW","operator_id":"op2"}'   # 409 LEASE_HELD
curl -s -X POST $B/junctions/A/commands -H 'content-type: application/json' \
  -d '{"command":"RETURN_TO_AUTOMATIC","state":"NS_GREEN"}'                   # 400 RAW_STATE_WRITE_REJECTED
curl -s "$B/junctions/A/history?event_type=VEHICLE_ARRIVED&limit=5"
```

Output I got from these calls (shortened): `{"status":"ok","junctions":0,...}`; junction `A` created in `ALL_RED`/`AUTOMATIC`; first telemetry `{"status":"ENQUEUED","junction_id":"A"}`; the repeat `{"status":"DUPLICATE_IGNORED","junction_id":"A"}`; a few seconds later the junction showed `EW_GREEN` for the east vehicle (the simulator ACKed each step); `{"accepted":true,"mode":"MANUAL"}`; `{"error":{"code":"LEASE_HELD","message":"lease held by op1"}}`; `RAW_STATE_WRITE_REJECTED`; and one `VEHICLE_ARRIVED` history row. The first `GET /api/junctions/A` right after creation returned `ALL_RED` because the 2 s all-red hold counts from creation.

## License

No license file is included; this is an assessment submission.
