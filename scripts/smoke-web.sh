#!/usr/bin/env bash
# Starts bay-api + bay-web on a private podman network (what compose does) and checks / and /api/health via nginx.
set -euo pipefail
ENGINE=${ENGINE:-podman}
S=bay-smoke-$$
cleanup() { $ENGINE rm -f "$S-api" "$S-web" >/dev/null 2>&1 || true; $ENGINE network rm "$S-net" >/dev/null 2>&1 || true; $ENGINE volume rm -f "$S-data" >/dev/null 2>&1 || true; }
trap cleanup EXIT
$ENGINE network create "$S-net" >/dev/null
# network alias "api" is what deploy/nginx.conf proxies to
$ENGINE run -d --name "$S-api" --network "$S-net" --network-alias api -v "$S-data:/data" localhost/bay-api >/dev/null
PORT=$((20000 + RANDOM % 20000))
$ENGINE run -d --name "$S-web" --network "$S-net" -p "127.0.0.1:$PORT:80" localhost/bay-web >/dev/null
for i in $(seq 1 40); do curl -fs "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fs "http://127.0.0.1:$PORT/api/health" | grep -q '"status":"ok"'
curl -fs "http://127.0.0.1:$PORT/" | grep -qi '<div id="root"'
curl -fs "http://127.0.0.1:$PORT/some/spa/route" | grep -qi '<div id="root"'
echo "web smoke ok (nginx serves SPA, proxies /api)"
