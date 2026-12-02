#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/stack.sh"

# Arguments: *.test.ts files select what to run; everything else is passed to vitest (e.g. --silent).
FILES=(); FLAGS=()
for a in "$@"; do case "$a" in *.test.ts) FILES+=("$a");; *) FLAGS+=("$a");; esac; done
[ ${#FILES[@]} -eq 0 ] && FILES=(tests/integration/*.test.ts)

STATUS=0
for f in "${FILES[@]}"; do
  # every test file starts from the freshly seeded database and an empty file store
  run "$PSQL -d att -f tests/integration/reset.sql" >/dev/null
  run "$PSQL -d att -f tests/integration/seed.sql" >/dev/null
  rm -rf "$DIR/store"/* 2>/dev/null || true
  echo "=== $f"
  npx vitest run --config vitest.integration.config.ts "$f" "${FLAGS[@]}" || STATUS=1
done
exit $STATUS
