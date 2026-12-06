# Security

Scope: the API (`server/`), the web proxy tier (`deploy/nginx.conf.template`), the images and the manifests. The safety logic (the interlock engine) is unchanged by these controls; they only decide who may call it and how hard.

## Threat model in one paragraph

The dangerous capability is not reading state, it is changing it: forging a controller ACK, flipping the simulated plant into a fault mode, or injecting telemetry can make the interlock believe something false. So the API has four roles, the plant-simulation endpoints can be removed entirely, and everything is rate limited and size limited.

## Authentication and authorization

Role-scoped static bearer tokens from the environment (`BAY_TOKENS`, format `name:role:token`, comma separated, token at least 24 characters). Tokens are compared as SHA-256 digests with `crypto.timingSafeEqual`, visiting every configured token (no early exit, no length leak). Every failure mode (missing header, wrong scheme, empty bearer, unknown token) returns the identical `401 UNAUTHENTICATED`; a valid token without the permission returns `403 FORBIDDEN`. Both use the contract's error body.

| Permission | viewer | operator | simulator | admin | Endpoints |
|---|---|---|---|---|---|
| read | yes | yes | yes | yes | `GET /api/junctions`, `GET /api/junctions/:id`, `GET /api/junctions/:id/history`, `GET /api/metrics` |
| operate | | yes | | yes | `POST /api/telemetry/events`, `POST /api/junctions/:id/commands` |
| simulate | | | yes | yes | `POST /api/controller/ack`, `PUT /api/junctions/:id/controller` |
| admin | | | | yes | `POST /api/junctions` |
| public | | | | | `GET /api/health`, `GET /api/ready` |

Secure by default:

- `NODE_ENV=production` with no tokens: the process exits 1 with a clear message (the image sets `NODE_ENV=production`).
- Development with no tokens: runs open, logs `AUTHENTICATION IS DISABLED` at warn level at start-up, and `/api/health` reports `"auth": "disabled"`. Do not expose that instance.
- `ENABLE_SIMULATOR_ENDPOINTS` defaults to `true` outside production and `false` in production. When false the two simulator routes are not registered and answer `404 NOT_FOUND` to everybody, admin included. The compose demo sets it to `true`.
- With auth on, the token name (never the token) is the audit `operatorId` for operator commands. A body `operator_id` is IGNORED, because honouring it let one caller take over another operator's lease and write any identity into the audit trail (found in review, regression test `tests/security/operatorIdentity.test.ts`). With auth off (dev mode) the body value is used.

Token rotation: add the new `name:role:token` next to the old one, restart, move clients, remove the old entry. Tokens are static and long-lived, which is the main residual risk (see below).

## OWASP API Security Top 10 (2023)

| Risk | Applicable? | Control | Test |
|---|---|---|---|
| API1 Broken object level authorization | Low. Junctions are a shared plant resource, not per-user data; there is no tenant boundary. Role scoping is per endpoint, not per object. | Role matrix; junction ids validated `^[A-Za-z0-9_-]{1,12}$`. Per-junction ACLs would be needed for multi-tenant use. | `tests/application/hostileIds.test.ts`, role matrix in `tests/security/auth.test.ts` |
| API2 Broken authentication | Yes | Bearer tokens, constant-time compare, uniform 401, brute force throttled by the per-IP limiter that runs before auth, fail-fast in production. | `auth.test.ts` (matrix, uniform 401, timingSafeEqual), `abuse.test.ts` (429 on token guessing), `config.test.ts`, `process.test.ts` |
| API3 Broken object property level authorization | Yes (mass assignment) | Zod schemas pick known fields only; raw state keys (`state`, `signals`, `desired_state`, `actual_state`) are rejected with `RAW_STATE_WRITE_REJECTED`; role is never read from a body. | `tests/transport/routes.test.ts` |
| API4 Unrestricted resource consumption | Yes | 64 KiB body limit (413), per-IP, per-token and strict (simulator, creation) rate limits (429 + Retry-After), request/headers/keep-alive/connection timeouts, nginx 64k body and 30 r/s per IP, container memory and CPU limits, `MAX_JUNCTIONS`, history `limit` clamped to 500. Bounded per-junction queues return 503 + Retry-After (hook in the error handler). | `abuse.test.ts` |
| API5 Broken function level authorization | Yes | Every route declares its permission; undeclared routes still need a valid token; admin and simulator functions are separate roles; simulator routes removable. | role matrix, simulator-disabled 404 test |
| API6 Unrestricted access to sensitive business flows | Yes (operator commands, junction creation) | Strict rate bucket on creation and simulator calls; manual commands are TTL-bound and audited with the caller identity; emergency preemption is in the engine. | `abuse.test.ts` strict bucket, `auth.test.ts` operator identity |
| API7 Server side request forgery | No. The API makes no outbound requests. | k8s NetworkPolicy gives the API no egress. | n/a |
| API8 Security misconfiguration | Yes | Helmet headers (CSP `default-src 'none'`, nosniff, frame deny, no-referrer, HSTS), `Cache-Control: no-store`, no CORS unless `ALLOWED_ORIGINS` lists exact origins, JSON-only content type (415 otherwise), env validated in one schema, non-root read-only containers with all capabilities dropped, seccomp RuntimeDefault, no stack traces in 500s. | `abuse.test.ts` (headers, CORS, 415), `config.test.ts` |
| API9 Improper inventory management | Partly | Single versionless API documented in `docs/API_CONTRACT.md`; the simulator surface is switchable; `/api/metrics` and `/api/ready` are documented in `docs/OPERATIONS.md`. No `/v1` prefix (the contract fixes the paths). | n/a |
| API10 Unsafe consumption of APIs | Low. The only inbound data source is the telemetry endpoint, and it is validated and idempotent. | Strict schemas, dedupe by event id, stale and out-of-order handling in the engine. | `tests/transport/acceptance.test.ts` |

## Secrets

- No secret is in the repo or an image layer. `.env` is git-ignored and in `.dockerignore`; `.env.example` has empty values.
- Tokens arrive by environment (compose `.env`, a Kubernetes Secret `bay-secrets`). The k8s manifests reference the Secret; the create command is in `deploy/k8s/api.yaml`.
- Logs never contain tokens: request log serializers drop headers and the query string, pino redaction covers `authorization`, `cookie`, `set-cookie` and `*.token`/`*.password`, and a test captures the log stream and asserts no configured token, wrong token, cookie or request body value appears.
- Config errors never echo token values.

## Supply chain

- `npm ci` in the Dockerfile (lockfile-exact). `tsx` is a production dependency so the runtime image no longer runs an un-locked `npm install` after pruning.
- Base images pinned by digest in the Dockerfile (tag kept for readability); dependabot updates npm, Docker and Actions weekly.
- CI runs `npm audit --omit=dev --audit-level=high`. At the time of writing: 0 vulnerabilities. Install scripts (`better-sqlite3`, `esbuild`) are the usual native-build exceptions.
- Not done: image signing, SBOM, provenance attestations (needs a registry and a signing identity).

## Web tier and the demo token

The static SPA must not hold a secret, so nginx adds `Authorization: Bearer $DEMO_BAY_TOKEN` to every `/api/` call and overwrites any client-supplied `Authorization` header. This is a demo convenience with a real consequence: anyone who can reach the proxy has that token's role. Compose therefore binds both ports to `127.0.0.1`, and the demo token is `admin` because the console drives the simulator.

A real deployment would terminate TLS and run OIDC (oauth2-proxy or the ingress controller's auth) in front of the console, map the authenticated user to a role (viewer, operator), forward the user identity to the API (header or short-lived JWT verified by the API), and disable the simulator endpoints. The static-token design here would be replaced by that verification step in `src/transport/auth.ts`; the role and permission model carries over unchanged.

nginx also sets security headers (CSP, nosniff, frame deny, no-referrer, permissions policy), `client_max_body_size 64k`, header and body timeouts, `limit_req` at 30 r/s per IP (burst 60, 429), allows only GET, POST and PUT on `/api/`, and runs as uid 101 with a read-only root filesystem.

## Kubernetes hardening

ServiceAccounts with `automountServiceAccountToken: false`; `runAsNonRoot`, seccomp RuntimeDefault, `allowPrivilegeEscalation: false`, read-only root filesystem, `capabilities.drop: [ALL]`, requests and limits (cpu, memory, ephemeral storage); default-deny NetworkPolicy with explicit allows (ingress controller to web, web to API, DNS); PodDisruptionBudgets. The API stays at `replicas: 1` with `strategy: Recreate` because SQLite is a single-writer file on a ReadWriteOnce volume; its PDB uses `maxUnavailable: 1` because `minAvailable: 1` on a single replica would block every node drain.

## Residual risks and gaps

- Static, long-lived shared-secret tokens: no expiry, no per-user identity, no revocation short of a restart. Mitigated by roles, rate limits and audit names, not eliminated. Next step is OIDC.
- Transport encryption is not terminated here. Run behind TLS (ingress or load balancer); tokens in clear text over plain HTTP are readable on the wire.
- `style-src 'unsafe-inline'` in the console CSP (React inline style attributes). The CSP was not exercised in a browser in this environment.
- With `TRUST_PROXY` set, the API trusts `X-Forwarded-For`. If the API port is reachable without the proxy, a client can spoof its IP and dodge the per-IP bucket (the per-token bucket still applies). Compose binds loopback and k8s NetworkPolicy blocks direct access.
- Rate-limit counters are in process memory: they reset on restart and are per instance (fine for the single-replica design).
- The audit trail lives in SQLite with no tamper evidence (no hash chaining); anyone with file access can edit it.
- No automated DAST; the in-repo tests are the evidence. CI has not been executed on GitHub.
- Zod object schemas strip unknown keys rather than reject them (`.strict()` was not added) so existing clients that send extra fields keep working; the contract does not require rejection.


## Independent review round (AppSec) and what was done

| Finding | Severity | Status |
|---|---|---|
| Body `operator_id` allowed lease takeover and audit spoofing | Medium | Fixed (identity comes from the token), tested |
| Unmatched routes (404) were not rate limited | Low | Fixed, tested |
| k8s manifest enabled simulator endpoints in a production pod; `:latest` images | Medium / Low | Fixed: simulator off by default, immutable tag placeholder |
| NetworkPolicy let the whole `monitoring` namespace reach the API port, which allows `X-Forwarded-For` spoofing when `TRUST_PROXY` is on | Medium | Rule commented out by default, with the reason |
| Failed-auth throttle is keyed by client IP, so it is only as strong as the proxy chain | Medium | Accepted and documented: keep the API unreachable except through the proxy, never set `TRUST_PROXY` on an internet-facing port |
| Behind an ingress, all users share one nginx and API per-IP bucket | Medium | Documented: configure `set_real_ip_from` and `real_ip_header` in nginx for your ingress |
| Demo web tier hands its token's role to every visitor | Medium | Documented demo-only. Real deployments terminate OIDC at the ingress and use per-user tokens |
| Registered routes answer 401 while unknown ones answer 404 (route enumeration), `/api/health` reveals the auth mode | Low | Accepted: no secrets exposed |
| GitHub Actions pinned by tag, not SHA; static shared tokens with no expiry | Low | Accepted for this scope, listed as production work |
| `RETURN_TO_AUTOMATIC` has no lease-holder check (any operator may end a lease) | Design | Deliberate: an operator must always be able to hand control back to the safe automatic mode. It is audited with the caller's identity |
