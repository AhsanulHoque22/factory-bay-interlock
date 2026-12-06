# Operator console (web)

React 19 + Vite. Talks only to the documented API (`docs/API_CONTRACT.md`).

## Run

- `npm run dev -w web` (port 5173, proxies `/api` to `127.0.0.1:3000`)
- `npm run build -w web` (type check, then bundle), `npm test -w web` (pure function tests, `node:test` via tsx)

## Configuration

- `VITE_API_BASE` (build time, optional): absolute API origin such as `https://api.example.com`. Empty means same origin. A cross origin API must allow CORS for the `Authorization` header.
- API token (runtime, optional): the "API token" button in the header. Stored in `sessionStorage` only, sent as `Authorization: Bearer <token>` on every request. A 401 opens an inline prompt. A 403 on a change marks the session read-only and disables every control that changes the junction; reads keep working.

## Data refresh

The API has no push channel (no SSE or WebSocket) and sends no ETag, so the console polls:

- open junction every 1 s, junction list every 3 s, history every 2 s (only while the history panel is open)
- 5 s while the tab is hidden, and an immediate refresh when the tab becomes visible or gains focus
- each request has an `AbortController`; a newer request or leaving the page aborts the older one
- failures back off exponentially (base = the normal interval, cap 15 s, equal jitter). The banner shows the attempt count, a countdown, the age of the last good data, and a "Retry now" button. Data on screen is marked STALE
- a render happens only when the payload changed (the snapshot's `serverTime` is ignored for that comparison)

## Accessibility notes

Mode changes are announced through two live regions (polite for AUTOMATIC and MANUAL, assertive for DEGRADED and EMERGENCY). All status colours are at least 4.5:1 on their surfaces; control borders are at least 3:1. Targets are at least 44 px below 1100 px width and on coarse pointers. `prefers-reduced-motion` removes all animation.
