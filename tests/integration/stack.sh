#!/usr/bin/env bash
# SOURCED by run.sh and tests/browser/run.sh: starts PostgreSQL + PostgREST + gateway and exports the environment.
# Integration tests: real PostgreSQL + every migration + real PostgREST + a tiny storage stand-in,
# exercising the actual route handlers. Needs: PostgreSQL 15+ binaries, a PostgREST binary
# (POSTGREST_BIN, https://github.com/PostgREST/postgrest/releases), python3 + openpyxl, and optionally LibreOffice.
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
PGBIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)"; [ -n "$PGBIN" ] && export PATH="$PGBIN:$PATH"
POSTGREST_BIN="${POSTGREST_BIN:-postgrest}"; command -v "$POSTGREST_BIN" >/dev/null || { echo "set POSTGREST_BIN"; exit 1; }
DIR="$(mktemp -d)"; PG=54330; REST=3001; GW=54399; PIDS=""
RUNAS=""; if [ "$(id -u)" = "0" ]; then chown nobody "$DIR"; chmod 755 "$DIR"; RUNAS="su nobody -s /bin/bash -c"; fi
run() { if [ -n "$RUNAS" ]; then $RUNAS "export PATH=$PATH; $*"; else bash -c "$*"; fi; }
cleanup() { for p in $PIDS; do kill "$p" 2>/dev/null || true; done; pkill -f "$POSTGREST_BIN $DIR/pgrst.conf" 2>/dev/null || true; run "pg_ctl -D $DIR/data stop -m immediate >/dev/null 2>&1" || true; rm -rf "$DIR"; }
trap cleanup EXIT

run "initdb -D $DIR/data -A trust -U postgres >/dev/null"
run "pg_ctl -D $DIR/data -o '-p $PG -c listen_addresses=127.0.0.1 -k $DIR' -l $DIR/pg.log -w start >/dev/null"
PSQL="psql -h 127.0.0.1 -p $PG -U postgres -X -q -v ON_ERROR_STOP=1"
run "$PSQL -c 'create database att' postgres"
run "$PSQL -d att -f supabase/tests/shim.sql"
for f in supabase/migrations/*.sql; do run "$PSQL -d att -f $f" >/dev/null; done
run "$PSQL -d att -f tests/integration/seed.sql" >/dev/null

SECRET="integration-test-jwt-secret-0123456789abcdef"
cat > "$DIR/pgrst.conf" <<CONF
db-uri = "postgres://authenticator@127.0.0.1:$PG/att"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "$SECRET"
server-host = "127.0.0.1"
server-port = $REST
CONF
chmod 644 "$DIR/pgrst.conf"; chmod 755 "$POSTGREST_BIN" 2>/dev/null || true
run "nohup $POSTGREST_BIN $DIR/pgrst.conf >$DIR/pgrst.log 2>&1 & echo \$! > $DIR/pgrst.pid"
export JWT_SECRET="$SECRET"
USERS_JSON="["; for u in "a1 admin" "b1 prof" "b2 ta" "b3 other" "c001 s1" "c002 s2" "c003 s3" "c004 s4" "c005 s5" "c006 s6" "c007 s7"; do set -- $u; USERS_JSON="$USERS_JSON{\"id\":\"00000000-0000-4000-8000-$(printf '%012s' "$1" | tr ' ' 0)\",\"email\":\"$2@t.edu\",\"password\":\"e2e-password-123\"},"; done
export AUTH_USERS="${USERS_JSON%,}]"
node tests/integration/gateway.mjs $GW $REST "$DIR/store" >"$DIR/gw.log" 2>&1 & PIDS="$PIDS $!"
# Wait for PostgREST ITSELF (the gateway answers 502 until it is up, so only a 2xx from the real thing counts).
for i in $(seq 1 120); do curl -sf -o /dev/null "http://127.0.0.1:$REST/" && break; sleep 0.5; done
curl -sf -o /dev/null "http://127.0.0.1:$GW/rest/v1/" || { echo "PostgREST did not become ready"; cat "$DIR/pgrst.log" | tail -5; exit 1; }

export SERVICE_JWT="$(SECRET=$SECRET node -e "const c=require('crypto');const b=(o)=>Buffer.from(JSON.stringify(o)).toString('base64url');const h=b({alg:'HS256',typ:'JWT'})+'.'+b({role:'service_role'});console.log(h+'.'+c.createHmac('sha256',process.env.SECRET).update(h).digest('base64url'))")"
export ANON_JWT="$(SECRET=$SECRET node -e "const c=require('crypto');const b=(o)=>Buffer.from(JSON.stringify(o)).toString('base64url');const h=b({alg:'HS256',typ:'JWT'})+'.'+b({role:'anon'});console.log(h+'.'+c.createHmac('sha256',process.env.SECRET).update(h).digest('base64url'))")"
export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:$GW" NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY="$SERVICE_JWT" SUPABASE_SECRET_KEY="$SERVICE_JWT"
export NEXT_PUBLIC_APP_URL=http://localhost:3000 WEBAUTHN_RP_ID=localhost WEBAUTHN_ORIGIN=http://localhost:3000
export INSTALLATION_HASH_KEY="$(openssl rand -base64 32)"
export QR_MASTER_KEY="$(openssl rand -base64 32)" CRON_SECRET=integration-cron-secret-123 STORE_DIR="$DIR/store" PGPORT=$PG PGDIR="$DIR"
