# Operations

## Run it

| Way | Command | Notes |
|---|---|---|
| Node (dev) | `npm ci && npm run dev` | API on :3000, Vite on :5173 (proxies `/api`). DB at `server/data/bay.db`. No tokens set: the API runs OPEN and logs a warning. |
| Node, with auth | `BAY_TOKENS="me:admin:$(openssl rand -hex 24)" npm start -w server` | Token auth on, simulator endpoints on (not production). |
| Node, production mode | `NODE_ENV=production BAY_TOKENS=... HOST=0.0.0.0 npm start -w server` | Refuses to start without tokens; simulator endpoints off unless `ENABLE_SIMULATOR_ENDPOINTS=true`. |
| Podman | `podman build --format docker -t bay-api . && podman build --format docker --target web -t bay-web .` then `podman run -d -e BAY_TOKENS=ops:admin:<token> -v bay-data:/data -p 127.0.0.1:3000:3000 localhost/bay-api` | `--format docker` keeps the HEALTHCHECK. The image sets `NODE_ENV=production`. |
| Docker | `docker build --target api -t bay-api . && docker build --target web -t bay-web .` | Same Dockerfile. |
| Compose | `cp .env.example .env`, set `DEMO_BAY_TOKEN` (`openssl rand -hex 24`), then `docker compose up --build` | api on 127.0.0.1:3000, web on 127.0.0.1:8080 (nginx injects the demo token, proxies `/api`), named volume `bay-data`. Both services read-only, non-root, no capabilities. |

The image runs as the non-root `node` user, `SIGTERM` triggers a graceful shutdown, `/api/health` is the liveness check and `/api/ready` the readiness check.
The server runs under `tsx` (a locked production dependency, no build step).

## Configuration (all environment variables)

Validated once at start-up by `server/src/config.ts` (Zod). Any problem exits 1 with every issue listed and no secret values echoed.

| Variable | Default | Meaning |
|---|---|---|
| `NODE_ENV` | `development` | `production` requires tokens and turns the simulator off by default. |
| `PORT` | `3000` | Listen port. |
| `HOST` | `127.0.0.1` | Listen address (`0.0.0.0` in the image). |
| `DB_PATH` | `./data/bay.db` | SQLite file (`/data/bay.db` in the image). |
| `LOG_LEVEL` | `info` | `fatal` `error` `warn` `info` `debug` `trace` `silent`. |
| `BAY_TOKENS` | empty | `name:role:token,...`; roles `viewer` `operator` `simulator` `admin`; token 24+ chars of `[A-Za-z0-9._~+/=-]`. Required in production. |
| `ENABLE_SIMULATOR_ENDPOINTS` | `true` outside production, `false` in production | Registers `POST /api/controller/ack` and `PUT /api/junctions/:id/controller`. |
| `BODY_LIMIT_BYTES` | `65536` | Request body cap (413 above it). |
| `RATE_LIMIT_ENABLED` | `true` | Master switch (the chaos drills turn it off). |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window for all buckets. |
| `RATE_LIMIT_MAX` | `600` | Requests per window per client IP (before auth). |
| `RATE_LIMIT_TOKEN_MAX` | `1200` | Requests per window per token. |
| `RATE_LIMIT_STRICT_MAX` | `60` | Per route per IP for simulator and junction creation. |
| `TRUST_PROXY` | `false` | `true`, a hop count (`1`), or a CIDR list, for correct client IPs behind nginx. |
| `ALLOWED_ORIGINS` | empty (no CORS) | Comma separated exact origins, e.g. `https://console.example`. `*` is rejected. |
| `CONNECTION_TIMEOUT_MS` | `10000` | Socket idle timeout. |
| `REQUEST_TIMEOUT_MS` | `30000` | Whole-request timeout (must be >= headers timeout). |
| `HEADERS_TIMEOUT_MS` | `15000` | Time to receive headers. |
| `KEEPALIVE_TIMEOUT_MS` | `5000` | Idle keep-alive. |
| `SHUTDOWN_DRAIN_MS` | `0` (k8s manifest: `3000`) | After SIGTERM, how long `/api/ready` reports 503 while still serving. |
| `SHUTDOWN_TIMEOUT_MS` | `15000` | Bound on draining in-flight requests before a forced `exit(1)`. |
| `DEMO_BAY_TOKEN` | none | Web tier only: token nginx adds to proxied calls (demo only, see `docs/SECURITY.md`). |

Drill-only variables: `BAY_TOKEN` (token the drills send; generated if unset), `MODE`, `IMAGE`, `SOAK_SECONDS`.

## Authentication in practice

```bash
export T=$(openssl rand -hex 24)
BAY_TOKENS="me:admin:$T" npm start -w server &
curl -s localhost:3000/api/junctions                              # 401 UNAUTHENTICATED
curl -s -H "Authorization: Bearer $T" localhost:3000/api/junctions # 200
```

Error codes added to the contract's error body: `UNAUTHENTICATED` 401 (with `WWW-Authenticate: Bearer`), `FORBIDDEN` 403, `PAYLOAD_TOO_LARGE` 413, `UNSUPPORTED_MEDIA_TYPE` 415, `RATE_LIMITED` 429 (with `Retry-After`), `QUEUE_FULL` and `SHUTTING_DOWN` and `DB_UNAVAILABLE` 503 (with `Retry-After`).

## Observability

- Logs: one JSON line per event (pino), `reqId` on every line of a request. `x-request-id` is propagated when it matches `^[A-Za-z0-9._-]{1,64}$`, otherwise a UUID is generated, and it is echoed in the response header. Access lines (`incoming request`, `request completed`) carry method, path (no query), status and latency, never headers or bodies. `authorization`, `cookie` and `set-cookie` are redacted.
- `GET /api/health`: liveness, cheap, public. Reports `auth: "enabled" | "disabled"`.
- `GET /api/ready`: public. 200 when SQLite answers `SELECT 1` and the server is not shutting down; 503 `SHUTTING_DOWN` or `DB_UNAVAILABLE` otherwise. Probes and the compose healthcheck use it.
- `GET /api/metrics` (needs a token with `read`): Prometheus text 0.0.4, no client library. `bay_http_requests_total{method,route,status_class}`, `bay_http_request_duration_seconds` histogram (route is the registered pattern, unmatched paths collapse to `unmatched`), `process_resident_memory_bytes`, `process_heap_used_bytes`, `process_cpu_seconds_total`, `process_uptime_seconds`, `bay_eventloop_lag_{mean,p99,max}_seconds`. Domain stats from the coordinator's `getStats()` (or `buildApp({ stats })`) are exposed under `bay_*`: a number becomes a gauge, a map of numbers becomes a gauge labelled `key`.

Scrape config: `authorization: { type: Bearer, credentials_file: /etc/prom/bay-token }` with a `viewer` token.

## Graceful shutdown

`SIGTERM` or `SIGINT`: `/api/ready` returns 503 and responses carry `Connection: close` for `SHUTDOWN_DRAIN_MS`, then the server stops accepting, waits for in-flight requests, stops coordinator timers, closes SQLite and exits 0. If that takes longer than `SHUTDOWN_DRAIN_MS + SHUTDOWN_TIMEOUT_MS` it exits 1. Covered by `server/tests/security/process.test.ts`.

## CI

`.github/workflows/ci.yml` (Node 24, npm cache): `test` (typecheck, unit and security tests, web build, `npm audit --omit=dev --audit-level=high`), `drills` (crash and load drills against the real server in `MODE=tsx` with a generated token), `docker` (builds both targets, asserts the production image refuses to start without tokens, boots it read-only with all capabilities dropped and checks 401 versus 200 and a clean SIGTERM exit), `manifests` (YAML syntax). Dependabot covers npm, Docker and Actions. The workflow YAML was syntax-checked locally only; it has not run on GitHub. Plain `docker build` keeps HEALTHCHECK; with podman or buildah pass `--format docker`.

## Kubernetes

`deploy/k8s/api.yaml` (ServiceAccount, PVC, Deployment, Service `api`, PodDisruptionBudget), `deploy/k8s/web.yaml` (stateless nginx, 2 replicas, Service `bay-web`, PDB), `deploy/k8s/networkpolicy.yaml` (default deny plus explicit allows).
Create the Secret first (command at the top of `api.yaml`). The API is one replica with `strategy: Recreate` because SQLite is a single-writer file on a ReadWriteOnce volume: a rolling update would run two writers.
Read-only root FS, non-root, no capabilities, seccomp RuntimeDefault, `/data` and `/tmp` writable, readiness on `/api/ready`, liveness on `/api/health`, 30 s grace for the shutdown sequence.
Add your own Ingress for `bay-web` (terminate TLS there); replace the `image:` values with your registry path.

## Drills (`scripts/chaos`, plain Node, no dependencies)

Each drill starts its own fresh server (a podman container if `localhost/bay-api` exists, otherwise `tsx` on a temp DB; force with `MODE=tsx|podman`) with token auth on and the simulator enabled, sends `Authorization: Bearer $BAY_TOKEN` (generated when unset), disables the rate limiter, runs, cleans up, and exits non-zero on failure.

| Command | What it proves |
|---|---|
| `node scripts/chaos/crash-drill.mjs` | SIGKILL during a YELLOW, restart on the same volume: desired is ALL_RED at the first response, mode DEGRADED/RECOVERY then AUTOMATIC within 15 s, never two greens, history has `CRASH_RECOVERY_STARTED` and `CRASH_RECOVERY_COMPLETE`. |
| `node scripts/chaos/fault-drill.mjs` | ALWAYS_NACK, OFFLINE, SLOW_ACK under traffic each force DEGRADED with desired ALL_RED; AUTO_ACK plus `RETURN_TO_AUTOMATIC` restores AUTOMATIC; no unsafe snapshot is ever sampled (25-40 ms polls). |
| `node scripts/chaos/load-drill.mjs` | 2000 sends at concurrency 50 (20% duplicates, 10% out-of-order, EMERGENCY vehicles) with 100 ms polling: zero 5xx, exactly one first-time outcome per event id, audit rows equal the ENQUEUED/DEQUEUED counts, queues never negative, no conflicting greens. Prints p50/p95/p99. |
| `node scripts/chaos/soak-drill.mjs` | 90 s (`SOAK_SECONDS`) on two junctions; junction A is skewed so a lone EW vehicle must wait for the 60 s starvation cap. Asserts no side with a waiting vehicle stays red longer than 60 s + 5 s yellow + 2 s all-red + 3 s slack, no unsafe snapshot, RSS growth under 100 MiB. |
| `bash scripts/run-all.sh` | Builds both images, runs `scripts/smoke-web.sh` (api + nginx on a private network) and all four drills, prints a pass/fail table, removes everything it created (`bay-drill-*`, `bay-smoke-*`). |

"Two greens" means any NORTH/SOUTH lamp and any EAST/WEST lamp both non-RED, checked on both `desiredSignals` and `actualSignals` of every sampled snapshot.

## Honest limits

- Nothing was applied to a Kubernetes cluster (no kubectl/kind here). The manifests are YAML-syntax-validated only, including the NetworkPolicy and PDBs.
- `docker compose` was not run (no Docker daemon); `compose.yaml` was syntax-checked and its two images were built and exercised individually with podman (`smoke-web.sh` reproduces the compose wiring by hand). `podman-compose` is not installed.
- Safety is sampled over HTTP, not proven. A glitch shorter than the poll interval could be missed; the audit log and the unit tests are the stronger evidence.
- The soak is 90 s, not hours; RSS is a trend indicator only. The load numbers include podman rootless networking overhead and a shared 8-core dev box, so treat them as relative, not capacity figures.
- The plant is the built-in simulator: these drills test the control logic and persistence, not real PLC behaviour. SIGKILL of a container is not a node or disk failure.
- Single instance by design: no HA, and no backup automation (back up the `/data` volume; SQLite WAL files must be copied together or use `sqlite3 .backup`).

## Log and metric conventions

- One `request completed` line per request. Successful fast GETs (the console polls every second) are logged at `debug`; writes, 4xx and slow (over 200 ms) requests at `info`; 5xx at `warn`. Set `LOG_LEVEL=debug` to see polls.
- Domain events are logged after the commit that made them true: `junction A signal NS_GREEN to NS_YELLOW` (info), `junction A mode AUTOMATIC to EMERGENCY` (info), `junction A entered DEGRADED` (warn, with `reason`, `desired`, `actual`). Telemetry events are not logged (volume); the audit table has every one.
- `bay_junctions_by_mode{key="DEGRADED"}` is the current number of junctions per mode. Alert when it is above 0 for longer than your recovery window. `bay_degraded_entries` is the cumulative counter.
- `bay_eventloop_lag_*_seconds` excludes the 20 ms sampler resolution, so an idle server reads about 0.
