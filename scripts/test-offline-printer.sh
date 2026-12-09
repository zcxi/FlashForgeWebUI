#!/usr/bin/env bash
set -euo pipefail

workspace=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
emulator=$(cd -- "${FF_EMULATOR_ROOT:-$workspace/emulator}" && pwd -P)
results="$workspace/test-results"
test_uid=${SUDO_UID:-$(id -u)}
test_gid=${SUDO_GID:-$(id -g)}

image=flashforge-webui-offline-printer-tests:1.62.1

if [[ ! -f "$workspace/dist/index.js" || ! -x "$workspace/node_modules/.bin/playwright" || ! -d "$emulator/node_modules" ]]; then
  echo 'Build the WebUI and install the locked WebUI and emulator dependencies before running the offline suite.' >&2
  exit 1
fi

if [[ $(id -u) == 0 && -n ${SUDO_UID:-} ]]; then
  install -d -o "$test_uid" -g "$test_gid" "$results"
else
  mkdir -p -- "$results"
fi
mkdir -p -- "$emulator/.emulator"

docker build --tag "$image" - < "$workspace/tests/offline.Dockerfile"

# Enable multicast discovery on loopback, then drop privileges before running any tests.
docker run --rm --init --network none --cap-add NET_ADMIN --shm-size=1g \
  --mount "type=bind,source=$workspace,target=/workspace,readonly" \
  --mount "type=bind,source=$emulator,target=/emulator,readonly" \
  --mount "type=bind,source=$results,target=/artifacts" \
  --tmpfs "/emulator/.emulator:rw,nosuid,nodev,mode=0700,uid=$test_uid,gid=$test_gid" \
  --env FF_EMULATOR_ROOT=/emulator --env XDG_CACHE_HOME=/tmp --env XDG_CONFIG_HOME=/tmp \
  --env "OFFLINE_TEST_UID=$test_uid" --env "OFFLINE_TEST_GID=$test_gid" \
  --workdir /workspace "$image" \
  sh -ec '
    ip link set dev lo multicast on
    ip route add 224.0.0.0/4 dev lo
    exec setpriv --reuid "$OFFLINE_TEST_UID" --regid "$OFFLINE_TEST_GID" --clear-groups --no-new-privs --bounding-set=-all "$@"
  ' setup sh -ec '
    ./node_modules/.bin/jest --runInBand
    exec ./node_modules/.bin/playwright test --output=/artifacts/playwright "$@"
  ' tests "$@"
