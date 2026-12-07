#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?}"
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
scratch=$RUNNER_TEMP/pmf12-runsc-install
logs=$RUNNER_TEMP/pmf12-runsc-logs
mkdir -p "$logs"
exec > >(tee "$logs/runtime-cleanup.log") 2>&1
if ! test -f "$scratch/config-change-started"; then
  echo 'No Docker configuration change started.'
  exit 0
fi
# Containers normally self-remove in the host driver. This also handles a cancelled step.
ids=$(docker ps -aq --filter label=pmf12.runsc-pair=1)
if [[ -n "$ids" ]]; then while IFS= read -r id; do docker rm -f "$id"; done <<< "$ids"; fi
conf=/etc/docker/daemon.json
if test -f "$scratch/no-original-config"; then
  sudo rm -- "$conf"
else
  sudo install -m 0644 "$scratch/daemon.original.json" "$conf"
fi
sudo systemctl restart docker
docker info --format '{{json .Runtimes}}' | jq -e 'has("pmf12-runsc") | not'
echo 'Docker runtime configuration restored; hosted VM images and scratch expire with the VM.'
