#!/usr/bin/env bash
# Convenience e2e runner. Starts the static server, waits, runs the Playwright
# smoke test, stops the server. On containers missing Chromium's shared libs,
# set LD_LIBRARY_PATH to a locally-extracted deb root first (see README).
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-5173}"
node server.mjs > /tmp/regen-server.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true' EXIT

for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:${PORT}/" >/dev/null; then break; fi
  sleep 0.2
done

BASE="http://127.0.0.1:${PORT}" node e2e/smoke.mjs
echo
BASE="http://127.0.0.1:${PORT}" node e2e/acceptance.mjs
echo
BASE="http://127.0.0.1:${PORT}" node e2e/hybrid.mjs
