# Operations

## Run it

| Way | Command | Notes |
|---|---|---|
| Node | `npm ci && npm run dev` | API on :3000, Vite on :5173 (proxies `/api`). DB at `server/data/bay.db`. |
| Node, prod-like | `npm run build -w web && HOST=0.0.0.0 npm start -w server` | The API does not serve `web/dist`; use nginx or `vite preview` for the console. |
| Podman | `podman build --format docker -t bay-api . && podman build --format docker --target web -t bay-web .` then `podman run -d -v bay-data:/data -p 3000:3000 localhost/bay-api` | `--format docker` keeps the HEALTHCHECK. |
| Docker | `docker build -t bay-api . && docker build --target web -t bay-web .` | Same Dockerfile. |
| Compose | `docker compose up --build` (or `podman compose up --build`) | api on :3000, web (nginx, proxies `/api` to `api:3000`) on :8080, named volume `bay-data`. |

Env: `PORT` (3000), `HOST` (127.0.0.1 locally, `0.0.0.0` in the image), `DB_PATH` (`/data/bay.db` in the image).
The image runs as the non-root `node` user, `SIGTERM` triggers a graceful close, `/api/health` is the health check.
The server runs under `tsx` (no build step), so `tsx` is kept in the runtime image.

## Kubernetes

`deploy/k8s/api.yaml` (PVC, Deployment, Service `api`) and `deploy/k8s/web.yaml` (stateless nginx, 2 replicas, Service `bay-web`).
The API is one replica with `strategy: Recreate` because SQLite is a single-writer file on a ReadWriteOnce volume: a rolling update would run two writers.
Read-only root FS, non-root, `/data` and `/tmp` writable, probes on `/api/health`, 20 s grace for SIGTERM.
Add your own Ingress for `bay-web`; replace the `image:` values with your registry path.

## Drills (`scripts/chaos`, plain Node, no dependencies)

Each drill starts its own fresh server (a podman container if `localhost/bay-api` exists, otherwise `tsx` on a temp DB; force with `MODE=tsx|podman`), runs, cleans up, and exits non-zero on failure.

| Command | What it proves |
|---|---|
| `node scripts/chaos/crash-drill.mjs` | SIGKILL during a YELLOW, restart on the same volume: desired is ALL_RED at the first response, mode DEGRADED/RECOVERY then AUTOMATIC within 15 s, never two greens, history has `CRASH_RECOVERY_STARTED` and `CRASH_RECOVERY_COMPLETE`. |
| `node scripts/chaos/fault-drill.mjs` | ALWAYS_NACK, OFFLINE, SLOW_ACK under traffic each force DEGRADED with desired ALL_RED; AUTO_ACK plus `RETURN_TO_AUTOMATIC` restores AUTOMATIC; no unsafe snapshot is ever sampled (25-40 ms polls). |
| `node scripts/chaos/load-drill.mjs` | 2000 sends at concurrency 50 (20% duplicates, 10% out-of-order, EMERGENCY vehicles) with 100 ms polling: zero 5xx, exactly one first-time outcome per event id, audit rows equal the ENQUEUED/DEQUEUED counts, queues never negative, no conflicting greens. Prints p50/p95/p99. |
| `node scripts/chaos/soak-drill.mjs` | 90 s (`SOAK_SECONDS`) on two junctions; junction A is skewed so a lone EW vehicle must wait for the 60 s starvation cap. Asserts no side with a waiting vehicle stays red longer than 60 s + 5 s yellow + 2 s all-red + 3 s slack, no unsafe snapshot, RSS growth under 100 MiB. |
| `bash scripts/run-all.sh` | Builds both images, runs `scripts/smoke-web.sh` (api + nginx on a private network) and all four drills, prints a pass/fail table, removes everything it created (`bay-drill-*`, `bay-smoke-*`). |

"Two greens" means any NORTH/SOUTH lamp and any EAST/WEST lamp both non-RED, checked on both `desiredSignals` and `actualSignals` of every sampled snapshot.

## Honest limits

- Nothing was applied to a Kubernetes cluster (no kubectl/kind here). The manifests are YAML-syntax-validated only.
- `docker compose` was not run (no Docker daemon); `compose.yaml` was syntax-checked and its two images were built and exercised individually with podman (`smoke-web.sh` reproduces the compose wiring by hand). `podman-compose` is not installed.
- Safety is sampled over HTTP, not proven. A glitch shorter than the poll interval could be missed; the audit log and the unit tests are the stronger evidence.
- The soak is 90 s, not hours; RSS is a trend indicator only. The load numbers include podman rootless networking overhead and a shared 8-core dev box, so treat them as relative, not capacity figures.
- The plant is the built-in simulator: these drills test the control logic and persistence, not real PLC behaviour. SIGKILL of a container is not a node or disk failure.
- Single instance by design: no HA, and no backup automation (back up the `/data` volume; SQLite WAL files must be copied together or use `sqlite3 .backup`).
