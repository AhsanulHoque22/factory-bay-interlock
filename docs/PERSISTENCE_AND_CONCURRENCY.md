# Persistence, performance and concurrency

How the server keeps state, what it promises after a crash, and what the knobs are. Numbers are from `server/bench/profile.ts` and `scripts/chaos/load-drill.mjs` on a shared 8-core dev box with an ordinary SSD; treat them as relative.

## Architecture in one paragraph

Each junction is an actor: its authoritative state is an in-memory aggregate held by the coordinator, loaded from SQLite once at boot (or on creation). Every input runs in the junction's keyed mutex as read memory, `apply()`, then **stage** the write-through (state row, changed vehicle rows, audit rows, dedupe row) as a savepoint inside the store's open **group-commit** transaction. The request is answered, and timers are armed and the controller `SEND` is issued, only after that transaction's `COMMIT` succeeded, in staging order. So persist-then-send is unchanged and an acknowledged write is always durable. `GET` snapshots and lists are served from memory (no SQL, no lock); history reads use a separate read-only connection and only see committed rows.

Group commit: the first stage in an event-loop turn opens `BEGIN IMMEDIATE`; a `setImmediate` (or 256 staged writes, `MAX_BATCH`) triggers one `COMMIT`. All requests that arrived in that turn share one fsync. A failed `COMMIT` rolls the whole batch back, rejects its requests (HTTP 500), runs none of their effects, and reloads the affected junctions from disk.

## Durability decision (`DURABILITY=full|normal`, default `full`)

| | `full` (default) | `normal` |
|---|---|---|
| SQLite | WAL, `synchronous=FULL`: fsync on every COMMIT | WAL, `synchronous=NORMAL`: fsync only at checkpoints |
| Process crash or `kill -9` | nothing lost | nothing lost (data is in the OS page cache) |
| Power loss or OS crash | nothing acknowledged is lost | the last few ms to seconds of acknowledged commits may be lost; the file is never corrupted |
| Measured (load drill shape, 3 runs each, in-process) | 1020-1273 req/s, p99 60-107 ms | 893-1396 req/s, p99 60-90 ms |

Why `full` is the default: with group commit one fsync is shared by every request in the turn, and the measurements show **no throughput difference** between the two modes beyond run-to-run noise. Paying nothing for zero loss is the easy decision. Control state alone would tolerate `normal` (boot always forces ALL_RED and re-derives from the persisted queue, so a lost tail is safe), but `audit_logs` is the compliance record and an acknowledged row must not vanish. Switch to `normal` only on storage where fsync is pathologically slow (network volumes) and accept the window above in writing.

## Schema and migrations

`PRAGMA user_version` is the applied version; `MIGRATIONS` in `infrastructure/db.ts` is an ordered, forward-only list. Each step runs in its own transaction together with the version bump and must be idempotent against a file that already has its effect. Never edit a shipped step, append one. A file with a higher version than the server knows is refused (`SchemaTooNewError`). Tests: `tests/infrastructure/migrations.test.ts`, with `tests/fixtures/schema_v0.sql` as today's pre-runner schema.

Current steps: 1 baseline schema (plus `recovery_cause`, `actual_since` for older files), 2 `junctions.version`.

## Integrity, single writer, optimistic version

- Boot runs `PRAGMA quick_check`. A damaged or non-SQLite file is a fatal `DatabaseCorruptError` naming the file; restore a backup or move the file aside. Cost is proportional to database size (about one sequential read).
- Single-writer guard: `openDb` takes an exclusive OS lock through a sidecar file `<DB_PATH>.lock` (a SQLite file in `locking_mode=EXCLUSIVE`). A second server on the same file fails fast with `WriterLockError` ("Another process already has ... open for writing"). The kernel drops the lock when the process dies for any reason including `kill -9`, so there is no stale lock to clean up. `SINGLE_WRITER_GUARD=off` disables it (not recommended). Network filesystems with unreliable `fcntl` locks weaken it; that is what the version column is for.
- `junctions.version` is an optimistic token: every save is `UPDATE ... WHERE version = <last seen>`. A mismatch means another process wrote the file. The store fences itself for good, the coordinator answers writes with 503 `WRITER_CONFLICT`, calls `onFatal` once, and keeps serving reads from memory until restarted.

## Backup, restore, WAL, archive, retention

- **Online backup:** `store.backup(destPath)` uses better-sqlite3 `db.backup()` (page-chunked, writers keep running), flushes staged writes first and verifies the copy with `quick_check`. Wire it to an admin endpoint or a cron job as needed (not wired by default).
- **Restore:** stop the server, copy the backup over `DB_PATH`, delete `DB_PATH-wal`, `DB_PATH-shm` and `DB_PATH.lock`, start. Boot runs the integrity check and crash recovery.
- **WAL:** every `CHECKPOINT_EVERY_COMMITS` (200) commits the store checks the `-wal` size and runs `wal_checkpoint(TRUNCATE)` once it passes `WAL_LIMIT_BYTES` (64 MiB).
- **Retention (config-driven):** `TOMBSTONE_RETENTION_MS` (1 h), `EVENT_TTL_MS` (24 h, the dedupe window), `MAINTENANCE_EVERY` (200 runs). Maintenance runs inside a staged write, so it costs no extra commit, and the purge covers every junction each time the counter trips. A replay older than the TTL is treated as new.
- **Audit log is immutable by trigger and is never pruned or bypassed.** Growth is handled by archive: `store.auditStats()` returns `{rows, dbBytes, alarm}` (alarm past `AUDIT_ALARM_ROWS`, default 5,000,000) and `store.exportAudit(path, {upToId})` streams rows to NDJSON, read-only. To reclaim space: raise the alarm into your monitoring, export, then at a maintenance window stop the server, keep the export plus the old DB file as the record, and start on a fresh file. Nothing in the server deletes audit rows.

## Concurrency, honestly

- The critical section (read memory, apply, stage) is synchronous and contains no external I/O and, in production, no `await`. `tests/application/config.test.ts` pins that structurally. So in production the mutex guarantees per-junction ordering and is where queue depth and wait time are measured; it does not fix a race that the synchronous code has.
- The `yieldInLock` seam awaits between reading state and staging, modelling a future async step. Under it the mutex is load-bearing: `serializability.test.ts` replays seeded random interleavings over 3 junctions and asserts the final state and audit stream equal the sequential replay of the commit order; deleting the mutex makes those tests fail.
- **Backpressure and traffic classes:** ordinary telemetry is rejected with `QueueFullError` (HTTP 503 `JUNCTION_BUSY`, an `AppError`) once `TELEMETRY_QUEUE_FRACTION` (0.8) of `MAX_QUEUE_PER_JUNCTION` (500) requests are queued, running or awaiting commit for that junction. Control inputs are never rejected and never counted against the fraction: timer fires, controller ACKs and delayed replies, operator commands (including `RETURN_TO_AUTOMATIC`), EMERGENCY telemetry, and boot. Dropping one would strand a junction (a lost `ACK_TIMEOUT` is a lost failsafe). Bounding control traffic is the transport's job (rate limits).
- **Failure handling:** a timer-driven run that fails for any reason is retried with backoff (100 ms doubling to 5 s) instead of being forgotten. After a failed COMMIT the affected junctions are reloaded from disk (or, if that read fails, kept at their last committed state) and their timers are re-derived from that state alone (pending command: `ACK_TIMEOUT` and `FAILSAFE_RETRY`; yellow: `YELLOW_DONE`; degraded recovery: `ALL_RED_DONE`; lease: `LEASE_EXPIRED`; plus one immediate settle recheck for min-green, starvation and all-red waits). A synchronous flush inside `stage()` (`MAX_BATCH`) swaps memory as the last step of the staged unit, so a failure there recovers on top of it. `tests/application/resilience.test.ts` injects random commit failures and queue-full rejections over 8 seeds and requires that nothing is left stranded without a timer and every junction can return to AUTOMATIC.
- **Row versions** are rolled back together with a failed savepoint, so a storage error after `saveJunction` no longer looks like a second writer.
- **`committed` marker:** every snapshot carries `committed` (false only inside the group-commit window; see `API_CONTRACT.md`).
- **Controller:** `send` is called after the commit, outside every lock. If it throws, rejects, or returns a promise that does not settle within `CONTROLLER_SEND_TIMEOUT_MS` (2000), a `COMMAND_SEND_FAILED` audit row is written and the ACK watchdog degrades the junction. A synchronous infinite loop inside an adapter cannot be interrupted in-process; real adapters must be async.
- **Read-your-writes window:** a `GET` can observe a state that is at most one group-commit window (a few ms) ahead of the disk, and a rolled-back batch is reverted from disk. Acknowledged responses are always durable.
- Timer fix found while profiling: arrivals during the all-red hold each armed an `ALL_RED_DONE` timer and all fired together at the end of the hold (hundreds of lock round trips, the source of the multi-second tail). Recheck timers are now deduped per (kind, epoch); `ALL_RED_DONE` is deduped except while DEGRADED, where recovery waits on it.

## Stats

`getStats()` (`application/stats.ts`) and `coordinator.stats()`: events processed, duplicates, state transitions, degraded entries, rejected-busy, max queue depth, mutex wait histogram (buckets 0.1 ms to 1 s), commits, failed commits, batched runs, max batch, total commit (fsync) ms, send failures and timeouts, writer conflicts; `stats()` adds store commit figures, audit growth and current queue depths.

## Environment variables

`DURABILITY`, `SINGLE_WRITER_GUARD`, `MAX_QUEUE_PER_JUNCTION`, `TELEMETRY_QUEUE_FRACTION`, `CONTROLLER_SEND_TIMEOUT_MS`, `TOMBSTONE_RETENTION_MS`, `EVENT_TTL_MS`, `MAINTENANCE_EVERY`, `MAX_BATCH`, `WAL_LIMIT_BYTES`, `CHECKPOINT_EVERY_COMMITS`, `AUDIT_ALARM_ROWS`. Invalid values fail at startup with the variable name.

## Known limits

- One process, one writer, by design. Memory authority makes a second writer unsafe, which is why the guard and the version token exist.
- Throughput is now bounded by the engine's O(active vehicles) passes per event and by Fastify, not by fsync. 100 s of queued vehicles per junction cost about 0.5 ms of CPU per event.
- Power-loss durability is argued from SQLite's WAL semantics, not tested here (a `kill -9` test cannot lose the page cache).
