#!/bin/sh
# Every check, in about half a minute. Offline suites run side by side. Network suites run one
# at a time, because each starts four validators and they compete for fsync.
set -u
cd "$(dirname "$0")"
. "${WORLDCHAIN_ENV:-$HOME/worldchain-panel/env}"
out=$(mktemp -d)
fail=0
./build.sh || exit 1
for f in web/*.mjs host/*.mjs test/*.mjs; do node --check "$f" || fail=1; done
run() { name=$1; shift; { "$@" >"$out/$name" 2>&1; echo $? >"$out/$name.code"; } & }
# Blood commands share one store, and a second one cancels the first.
{ for v in test check lint; do blood $v >"$out/blood-$v" 2>&1; echo $? >"$out/blood-$v.code"; done; } &
run clean-builds ./build.sh --verify
for t in engine matches fraud consensus journal; do run "$t" node --test --test-timeout=60000 "test/$t.test.mjs"; done
wait
show() {
  if [ "$(cat "$out/$1.code")" = 0 ]; then echo "ok    $1"; else echo "FAIL  $1"; cat "$out/$1"; fail=1; fi
}
for n in blood-test blood-check blood-lint clean-builds engine matches fraud consensus journal; do show "$n"; done
for t in net-play net-hub-loss net-restart net-fraud net-page; do
  node --test --test-timeout=60000 "test/$t.test.mjs" >"$out/$t" 2>&1; echo $? >"$out/$t.code"; show "$t"
done
grep -h '^✔' "$out"/* | wc -l | awk '{ print $1 " Node tests passed" }'
tail -1 "$out/blood-test"
cat "$out/blood-lint"
[ $fail = 0 ] && rm -rf "$out"
exit $fail
