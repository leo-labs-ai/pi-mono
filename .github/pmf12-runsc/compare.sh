#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?}"
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
source_repo=$(realpath "$1")
old_upstream=$(realpath "$2")
recipe=$source_repo/.github/pmf12-runsc
logs=$RUNNER_TEMP/pmf12-runsc-logs
mkdir -p "$logs"
root=$(mktemp -d "$RUNNER_TEMP/pmf12-pair.XXXXXXXX")
printf 'round\trevision\truntime\tcell\tstart_exit\tattach_exit\tcontainer_exit\toom\n' > "$logs/exits.tsv"
printf 'revision\tcommit\ttree\tlock_sha256\tsource_sha256\timage_id\n' > "$logs/inputs.tsv"
f17=953420dc4784a5543635db91032211bd3a6c7c25
u17=fb0fe823539f6d04850f6e34748c01f01f212e1f
u18=867444aa64f64a5dd69efe74a620530fa5fd37ea
f18=0329cd4adad6d98fefaf803728980793719b7182
fail_setup() { printf 'Hosted setup: %s\n' "$*" >&2; exit 1; }
git -C "$source_repo" merge-base --is-ancestor "$f18" HEAD ||
  fail_setup "missing pinned fork merge $f18 in diagnostic ancestry; use a full checkout"
[[ $(git -C "$source_repo" rev-parse HEAD) == "$GITHUB_SHA" ]] ||
  fail_setup "diagnostic checkout does not match $GITHUB_SHA"
parents=$(git -C "$source_repo" show -s --format=%P "$f18")
[[ "$parents" == "$f17 $u18" ]] ||
  fail_setup "fork merge $f18 expected parents $f17 $u18; got '$parents'; check checkout depth"
[[ $(git -C "$source_repo" rev-parse "$f18^{tree}") == bea694ccd9fdba39d211299fbcc976da344a1a31 ]] ||
  fail_setup "fork merge tree does not match the pinned input"
[[ $(git -C "$old_upstream" rev-parse HEAD) == "$u17" ]] ||
  fail_setup "upstream checkout does not match $u17"
echo 'Hosted setup: pinned inputs verified'
cpus=$(python3 -c 'import os; a=sorted(os.sched_getaffinity(0)); assert len(a)>=2; print(",".join(map(str,a[:2])))')
printf 'diagnostic=%s\ncpuset=%s cpu_quota=2 memory=3g memory_swap=3g tmpfs=/probe-tmp:64m network=none workers=2\n' "$GITHUB_SHA" "$cpus" > "$logs/policy.txt"
git -C "$source_repo" show -s --format=raw HEAD "$f18" "$f17" "$u18" > "$logs/source-commits.txt"
git -C "$old_upstream" show -s --format=raw HEAD >> "$logs/source-commits.txt"
(cd "$recipe" && sha256sum ./*) > "$logs/recipe.sha256"
for pair in "fork17 $f17" "upstream17 $u17" "fork18 $f18" "upstream18 $u18"; do
  read -r label sha <<< "$pair"
  repo=$source_repo
  if [[ "$label" == upstream17 ]]; then repo=$old_upstream; fi
  context=$root/$label
  mkdir "$context"
  cp "$recipe"/{Dockerfile,cell.sh,probe-watch.mjs,probe-worker.mjs} "$context/"
  git -C "$repo" archive "$sha" > "$context/source.tar"
  [[ $(git get-tar-commit-id < "$context/source.tar") == "$sha" ]]
  tree=$(git -C "$repo" rev-parse "$sha^{tree}")
  source_hash=$(sha256sum "$context/source.tar" | cut -d' ' -f1)
  lock_hash=$(git -C "$repo" show "$sha:package-lock.json" | sha256sum | cut -d' ' -f1)
  docker build --platform linux/amd64 --progress plain -t "pmf12-$label" "$context" 2>&1 | tee "$logs/build-$label.log"
  image=$(docker image inspect "pmf12-$label" --format '{{.Id}}')
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$sha" "$tree" "$lock_hash" "$source_hash" "$image" >> "$logs/inputs.tsv"
  rm -- "$context/source.tar"
done
# Leave Docker's daemon settings untouched if checkout or image setup fails.
bash "$recipe/install-runtime.sh"
metrics() {
  date -u '+%FT%TZ'
  for f in /proc/loadavg /proc/pressure/{cpu,memory,io} /sys/fs/cgroup/{cpu.stat,memory.events}; do
    if [[ -r "$f" ]]; then printf '%s\n' "$f"; head -10 "$f"; fi
  done
  if [[ $# == 1 ]]; then
    local id=$1 pid path cg f
    pid=$(docker inspect "$id" --format '{{.State.Pid}}' 2>/dev/null) || return 0
    if [[ "$pid" =~ ^[1-9][0-9]*$ && -r /proc/$pid/cgroup ]]; then
      path=$(awk -F: '$1=="0" {print $3}' "/proc/$pid/cgroup") || return 0
      if [[ "$path" == /* && "$path" != / ]]; then
        cg=/sys/fs/cgroup$path
        printf 'host process pid=%s cgroup=%s\n' "$pid" "$path"
        for f in "$cg"/{cpu.max,cpu.stat,cpuset.cpus.effective,cpu.pressure,memory.max,memory.events,memory.pressure}; do
          if [[ -r "$f" ]]; then printf '%s\n' "$f"; head -10 "$f"; fi
        done
      fi
    fi
  fi
}
infra_error=0
run_cell() {
  local round=$1 label=$2 runtime=$3 cell=$4 key id start=0 attach=0 state code oom sampler image
  key="$round-$label-$runtime-$cell"
  image=$(awk -F '\t' -v revision="$label" '$1==revision {print $6}' "$logs/inputs.tsv")
  [[ "$image" =~ ^sha256:[[:xdigit:]]{64}$ ]]
  echo "CELL_START $key"
  metrics > "$logs/$key.host.log"
  id=$(docker create --name "pmf12-$key" --label pmf12.runsc-pair=1 --runtime "$runtime" --network none \
    --cpus 2 --cpuset-cpus "$cpus" --memory 3g --memory-swap 3g \
    --tmpfs /probe-tmp:rw,nosuid,nodev,mode=1777,size=64m "$image" "$cell")
  docker inspect "$id" --format '{{json .HostConfig}}' > "$logs/$key.oci-config.json"
  docker start "$id" > "$logs/$key.start.log" 2>&1 || start=$?
  if ((start == 0)); then
    (
      while [[ $(docker inspect "$id" --format '{{.State.Running}}' 2>/dev/null) == true ]]; do
        metrics "$id"
        sleep 2
      done
    ) >> "$logs/$key.host.log" &
    sampler=$!
    timeout --signal=TERM --kill-after=10s 360s docker wait "$id" > "$logs/$key.wait.log" 2>&1 || attach=$?
    if ((attach != 0)); then docker kill "$id" >> "$logs/$key.wait.log" 2>&1 || true; fi
    wait "$sampler" || true
  fi
  docker logs "$id" > "$logs/$key.log" 2>&1 || true
  state=$(docker inspect "$id" --format '{{json .State}}')
  printf '%s\n' "$state" > "$logs/$key.state.json"
  code=$(jq -r .ExitCode <<< "$state")
  oom=$(jq -r .OOMKilled <<< "$state")
  metrics >> "$logs/$key.host.log"
  docker rm -f "$id" >/dev/null
  if ((start != 0 || attach != 0)) || [[ "$oom" == true ]] || [[ "$code" == 125 || "$code" == 126 || "$code" == 127 ]]; then infra_error=1; fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$round" "$label" "$runtime" "$cell" "$start" "$attach" "$code" "$oom" >> "$logs/exits.tsv"
  echo "CELL_EXIT $key start=$start wait=$attach status=$code oom=$oom"
}
for round in 1 2; do
  if [[ "$round" == 1 ]]; then
    labels=(fork17 upstream17 fork18 upstream18)
    runtimes=(runc pmf12-runsc)
  else
    labels=(upstream18 fork18 upstream17 fork17)
    runtimes=(pmf12-runsc runc)
  fi
  for label in "${labels[@]}"; do
    for runtime in "${runtimes[@]}"; do
      for cell in chord codemode probes; do run_cell "$round" "$label" "$runtime" "$cell"; done
    done
  done
done
printf '48 cells attempted; see exits.tsv for suite and probe outcomes\n' | tee "$logs/complete.txt"
exit "$infra_error"
