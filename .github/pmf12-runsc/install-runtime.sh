#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?Requires a disposable GitHub-hosted VM}"
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ $(uname -m) == x86_64 ]]
logs=$RUNNER_TEMP/pmf12-runsc-logs
scratch=$RUNNER_TEMP/pmf12-runsc-install
mkdir -p "$logs" "$scratch"
exec > >(tee "$logs/runtime-install.log") 2>&1
cd "$scratch"
asset=gvisor-x86_64.tar.bz2
release="release-20261130.0"
curl --fail --silent --show-error --location --max-time 180 -o "$asset" "https://github.com/gvisor/gvisor/releases/download/$release/$asset"
printf '%s  %s\n' 8a03eb66fc443b291538a7c296e71968c617856eaf647838d35b5d1bf7372db5 "$asset" | sha256sum -c -
tar -tjf "$asset" > members.txt
member=$(awk '/(^|\/)runsc$/{m=$0;n++} END{if(n==1)print m;else exit 1}' members.txt)
tar -xOjf "$asset" -- "$member" > runsc
chmod 0755 runsc
bin=$scratch/runsc
"$bin" --version
sha256sum "$bin"
conf=/etc/docker/daemon.json
if sudo test -f "$conf"; then
  sudo cat "$conf" | tee daemon.original.json >/dev/null
else
  printf '{}\n' > daemon.original.json
  touch no-original-config
fi
jq -e '.runtimes["pmf12-runsc"] == null' daemon.original.json >/dev/null
jq --arg bin "$bin" '.runtimes["pmf12-runsc"]={path:$bin,runtimeArgs:["--platform=systrap","--network=sandbox","--directfs=true"]}' daemon.original.json > daemon.updated.json
dockerd --validate --config-file "$PWD/daemon.updated.json"
touch config-change-started
sudo install -m 0644 daemon.updated.json "$conf"
sudo systemctl restart docker
printf '\nHOST\n'; uname -srmo; uname -m; nproc; df -h "$RUNNER_TEMP"
LC_ALL=C lscpu | awk -F: '$1=="Model name" {print}'
docker version
docker info --format 'runtimes={{json .Runtimes}} default={{.DefaultRuntime}} storage={{.Driver}} cgroup={{.CgroupDriver}} version={{.CgroupVersion}}'
runc --version
