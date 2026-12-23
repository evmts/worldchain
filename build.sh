#!/bin/sh
# Only the precompiled Blood standard library and LLVM are needed for the engine.
set -eu
cd "$(dirname "$0")"
if [ -n "${WORLDCHAIN_ENV:-}" ]; then . "$WORLDCHAIN_ENV"; fi
blood --version | grep '^blood 0.0.19 ' >/dev/null || { echo 'Use Blood 0.0.19' >&2; exit 1; }
# Isolate code generation from the incremental database. A workspace used for
# native tests can emit different WASM constants from a fresh checkout.
export WORLDCHAIN_LD="${BLOOD_WASM_LD:-wasm-ld}"
export BLOOD_WASM_LD="$PWD/tools/wasm-ld"
stage=$(mktemp -d ./.build-XXXXXXXX)
trap 'rm -r "$stage"' EXIT
build_engine() {
  mkdir "$stage/$1"
  cp -R package.blood src "$stage/$1/"
  (cd "$stage/$1" && blood build world.call --emit cdylib --target wasm32-unknown-unknown -o world.wasm)
  # Release each independent compiler cache before starting the next build.
  rm -rf "$stage/$1/.blood"
}
build_engine release
if [ "${1:-}" = --verify ]; then
  for n in 1 2; do
    build_engine "$n"
    cmp "$stage/release/world.wasm" "$stage/$n/world.wasm"
  done
  echo 'Two independent clean rebuilds match the release'
fi
node tools/check-engine.mjs "$stage/release/world.wasm"
node --input-type=module - "$stage/release/world.wasm" <<'NODE'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const bytes = readFileSync(process.argv[2]);
console.log('world.wasm', bytes.length, 'bytes, sha256', createHash('sha256').update(bytes).digest('hex'));
NODE
chmod 644 "$stage/release/world.wasm"
mv "$stage/release/world.wasm" world.wasm
