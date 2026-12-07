#!/usr/bin/env bash
set -euo pipefail
umask 077
ulimit -c 0
root=$(mktemp -d /tmp/pmf12.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
mkdir "$root/home" "$root/tmp"
export HOME="$root/home" TMPDIR="$root/tmp" CI=1 LC_ALL=C TZ=UTC NO_COLOR=1 FORCE_COLOR=0
printf 'CELL %s kernel=%s cpus=%s node=%s npm=%s uid=%s\n' "$1" "$(uname -r)" "$(nproc)" "$(node -v)" "$(npm -v)" "$(id -u)"
stat -f -c 'filesystem %T' /work "$TMPDIR" /probe-tmp
case "$1" in
  probes)
    status=0
    for dir in /work /probe-tmp; do
      printf 'WATCH_PROBE %s\n' "$dir"
      node /opt/pmf12/probe-watch.mjs "$dir" 8 || status=1
    done
    for mode in abort timeout close; do
      for sample in 1 2 3; do
        printf 'WORKER_PROBE %s sample=%s\n' "$mode" "$sample"
        node /opt/pmf12/probe-worker.mjs "$mode" || status=1
      done
    done
    exit "$status"
    ;;
  chord)
    cd /work/packages/chord
    set -- test/state-fuzz.test.ts test/host/retained.test.ts test/jobs/persisted.test.ts test/node/http/http.test.ts test/node/plugins/watcher.test.ts
    ;;
  codemode)
    cd /work/packages/codemode
    set -- test/sandbox.test.ts test/worker-lifetime.test.ts
    ;;
  *) echo "unknown cell: $1" >&2; exit 64 ;;
esac
node ../../node_modules/vitest/vitest.mjs run --maxWorkers=2 --reporter=default "$@"
