#!/bin/sh
# Builds world.wasm. `./build.sh --verify` builds twice from clean copies and compares digests.
set -eu
cd "$(dirname "$0")"
. "${WORLDCHAIN_ENV:-$HOME/worldchain-panel/env}"
wasm() { blood build world.call --emit cdylib --target wasm32-unknown-unknown -o world.wasm >/dev/null; }
if [ "${1:-}" = --verify ]; then
  for n in 1 2; do
    d=$(mktemp -d)
    cp -R package.blood src "$d/"
    (cd "$d" && wasm && shasum -a 256 world.wasm)
    rm -rf "$d"
  done | tee /dev/stderr | awk '{ seen[$1] = 1 } END { exit length(seen) == 1 ? 0 : 1 }'
  echo "two clean builds are identical" >&2
fi
wasm
shasum -a 256 world.wasm
