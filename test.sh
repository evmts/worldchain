#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -n "${WORLDCHAIN_ENV:-}" ]; then . "$WORLDCHAIN_ENV"; fi
blood test --engine native
blood test --engine native --seeds 256 -k 'random play keeps every invariant'
blood check
blood lint
./build.sh --verify
for file in web/*.mjs host/*.mjs cloud/*.mjs tools/*.mjs test/*.mjs; do node --check "$file"; done
# Real networks use four independent filesystem journals. Run serially.
set -- node --test --test-concurrency=1 --test-timeout=120000 test/*.test.mjs
if [ "$(uname)" = Darwin ]; then exec caffeinate -disu -t 600 "$@"; fi
exec "$@"
