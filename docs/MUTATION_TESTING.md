# Mutation testing record

A QA pass changed one line of production code at a time, ran the suite, and restored the file. The mutations were applied by hand (no mutation framework), so this is a record of what was done, not a harness you can re-run. Result: 33 mutations, 29 killed by existing tests, 4 survived and were then killed by new tests in `server/tests/qa/survivors.test.ts` (re-checked after the tests were added).

| Area | Mutation | Result |
|---|---|---|
| canIssueGreen | all-red hold dropped; pending check removed; manual-phase check removed | killed |
| canIssueGreen | desired-state check removed | survived, now killed |
| timings | yellow 5 s to 4 s; all-red 2 s to 1 s; min-green 10 s to 5 s | killed |
| epoch | epoch bumped on retarget; stale timer epoch accepted | killed |
| telemetry | stale rule `<=` and `<` variants; tombstone lastSeq not stored; CLEARED leaves vehicle ACTIVE | killed |
| idempotency | hash includes timestamp; mismatch never detected; duplicate not short-circuited | killed |
| timers | CANCEL_TIMERS ignored | survived, now killed |
| emergency | not held on green side; no retarget mid-yellow | killed |
| scheduling | starvation cap 60 s to 90 s | killed |
| manual | same-operator rule dropped; BOOT keeps lease | killed |
| degraded | RETURN_TO_AUTOMATIC ignores fault; DEGRADED never cleared; ACK_TIMEOUT never degrades; failsafe retry removed | killed |
| recovery | 2 s hold skipped | survived, now killed |
| ACK | divergent reportedState accepted; commandId unchecked | killed |
| persistence | store drops recoveryCause; audit UPDATE and DELETE triggers neutered | killed |
| transaction | processed_events committed outside the transaction | survived, now killed |

Known gap: a controller that changes state while the server is down is covered at the engine level only, because the simulated controller restarts in memory.
