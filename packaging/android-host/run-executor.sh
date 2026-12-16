#!/system/bin/sh
set -eu
umask 077

root=/data/pixels-agent-bridge
export PATH=/system/bin:/system/xbin:/vendor/bin
export HOME="$root/state" TMPDIR="$root/tmp"
export PAB_LOCAL_IPC_PORT="${PAB_LOCAL_IPC_PORT:-18452}"
export PAB_DEVICE_NAME="${PAB_DEVICE_NAME:-Pixels Android Host}"
if [ -S /data/run/docker.sock ]; then
    export DOCKER_HOST="${DOCKER_HOST:-unix:///data/run/docker.sock}"
fi

cd "$root"
if [ "$#" -eq 0 ]; then
    printf '%s\n' "$$" > "$root/executor.pid"
fi
exec "$root/pab-executor" --config "$root/config.toml" "$@"
