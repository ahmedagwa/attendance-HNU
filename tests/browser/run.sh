#!/usr/bin/env bash
# Real-browser security tests: builds the app, starts it against the integration stack (Postgres + PostgREST + gateway with a
# GoTrue login stub) and drives headless Chrome through it.
# Needs: everything tests/integration needs, plus Chromium installed by `npx playwright install chromium`.
set -euo pipefail
source "$(dirname "$0")/../integration/stack.sh"
run "$PSQL -d att -f tests/integration/reset.sql" >/dev/null
run "$PSQL -d att -f tests/integration/seed.sql" >/dev/null

APP_PORT=3100
export NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY="$ANON_JWT" NEXT_PUBLIC_APP_URL="http://localhost:$APP_PORT" WEBAUTHN_ORIGIN="http://localhost:$APP_PORT" WEBAUTHN_RP_ID=localhost
echo "building the app…"; npx next build >"$DIR/build.log" 2>&1 || { tail -20 "$DIR/build.log"; exit 1; }
# A stale server on this port would silently serve an OLD build and make every result meaningless: refuse to continue.
if curl -s -o /dev/null "http://localhost:$APP_PORT/"; then echo "port $APP_PORT is already in use (stale server?)"; exit 1; fi
NODE_ENV=production npx next start -p $APP_PORT >"$DIR/app.log" 2>&1 & APP_PID=$!
trap 'kill $APP_PID 2>/dev/null || true; pkill -P $APP_PID 2>/dev/null || true; pkill -f next-server 2>/dev/null || true; cleanup' EXIT
for i in $(seq 1 60); do curl -sf -o /dev/null "http://localhost:$APP_PORT/login" && break; sleep 0.5; done
export APP_URL="http://localhost:$APP_PORT" APP_LOG="$DIR/app.log"
node tests/browser/e2e.mjs
