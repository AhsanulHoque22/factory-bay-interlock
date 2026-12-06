#!/usr/bin/env bash
# Starts bay-api + bay-web on a private podman network (what compose does, same hardening flags) and checks
# the SPA, the proxied API (token injected by nginx), security headers, and that the API itself rejects anonymous calls.
set -euo pipefail
ENGINE=${ENGINE:-podman}
S=bay-smoke-$$
TOKEN=smoke-$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')
HARDEN=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)
cleanup() { $ENGINE rm -f "$S-api" "$S-web" >/dev/null 2>&1 || true; $ENGINE network rm "$S-net" >/dev/null 2>&1 || true; $ENGINE volume rm -f "$S-data" >/dev/null 2>&1 || true; }
trap cleanup EXIT
$ENGINE network create "$S-net" >/dev/null
# network alias "api" is what deploy/nginx.conf.template proxies to
$ENGINE run -d --name "$S-api" --network "$S-net" --network-alias api "${HARDEN[@]}" \
  -e "BAY_TOKENS=console:admin:$TOKEN" -e ENABLE_SIMULATOR_ENDPOINTS=true -e TRUST_PROXY=1 \
  -v "$S-data:/data" localhost/bay-api >/dev/null
PORT=$((20000 + RANDOM % 20000))
$ENGINE run -d --name "$S-web" --network "$S-net" "${HARDEN[@]}" -e "DEMO_BAY_TOKEN=$TOKEN" -p "127.0.0.1:$PORT:8080" localhost/bay-web >/dev/null
for i in $(seq 1 60); do curl -fs "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fs "http://127.0.0.1:$PORT/api/health" | grep -q '"status":"ok"'
curl -fs "http://127.0.0.1:$PORT/api/junctions" | grep -q '\['                      # proxied + token injected
curl -fs "http://127.0.0.1:$PORT/" | grep -qi '<div id="root"'
curl -fs "http://127.0.0.1:$PORT/some/spa/route" | grep -qi '<div id="root"'
curl -fsI "http://127.0.0.1:$PORT/" | grep -qi '^x-frame-options: DENY'
curl -fsI "http://127.0.0.1:$PORT/" | grep -qi '^content-security-policy:'
# a client-supplied Authorization header must not matter (nginx overwrites it)
curl -fs -H 'Authorization: Bearer attacker' "http://127.0.0.1:$PORT/api/junctions" >/dev/null
# the API behind the proxy is not open: anonymous request straight to the container is 401
CODE=$($ENGINE exec "$S-web" wget -q -S -O /dev/null "http://api:3000/api/junctions" 2>&1 | grep -o 'HTTP/[0-9.]* [0-9]*' | tail -1 | awk '{print $2}' || true)
[ "$CODE" = 401 ] || { echo "expected 401 from api without token, got '$CODE'"; exit 1; }
# oversize body is cut off at the proxy
BIG=$(head -c 100000 /dev/zero | tr '\0' x)
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data "{\"pad\":\"$BIG\"}" "http://127.0.0.1:$PORT/api/telemetry/events")" = 413 ]
echo "web smoke ok (nginx serves SPA, injects token, proxies /api, headers + limits enforced; api rejects anonymous)"
