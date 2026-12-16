#!/system/bin/sh
set -eu
set -o pipefail
umask 077
export PATH=/system/bin:/system/xbin:/vendor/bin

die() { printf '%s\n' "$*" >&2; exit 1; }

[ "$#" -eq 0 ] || die 'Usage: sh pixels-agent-bridge-android-arm64-setup.sh'
[ "$(id -u)" = 0 ] || die 'Run the installer as root on the Android host.'
[ "$(uname -m)" = aarch64 ] || die 'This installer requires Android ARM64.'
sdk=$(getprop ro.build.version.sdk)
case "$sdk" in ''|*[!0-9]*) die 'This installer requires an Android host.' ;; esac
[ "$sdk" -ge 28 ] || die 'This installer requires Android API 28 or later.'

root=/data/pixels-agent-bridge
executor="$root/pab-executor"
pid_file="$root/executor.pid"
heartbeat="$root/state/executor-heartbeat.json"

for dir in "$root" "$root/state" "$root/tmp"; do
    [ ! -L "$dir" ] || die "Unexpected symbolic link at $dir."
    mkdir -p "$dir"
    [ "$(stat -c %u "$dir")" = 0 ] || die "Directory is not owned by root: $dir."
    chmod 700 "$dir"
done
for path in "$executor" "$pid_file" "$root/config.toml" "$root/relay-ca.pem" \
    "$root/run-executor.sh" "$root/launcher.log" "$root/.install.lock"; do
    [ ! -L "$path" ] || die "Unexpected symbolic link at $path."
done
exec 9>"$root/.install.lock"
flock -xn 9 9>&9 || die 'Another Pixels installation is already running.'

work=$(mktemp -d "$root/.setup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
line=$(awk '$0 == "__PAB_ARCHIVE__" {print NR + 1; exit}' "$0")
[ -n "$line" ] || die 'Installer payload is missing.'
tail -n "+$line" "$0" | base64 -d > "$work/payload.tar.gz"
if ! printf '%s  %s\n' '__PAB_PAYLOAD_SHA256__' "$work/payload.tar.gz" | sha256sum -c -; then
    die 'Installer payload checksum failed.'
fi
tar -xzf "$work/payload.tar.gz" -C "$work"
chmod 700 "$work/pab-executor" "$work/run-executor.sh"

if [ -f "$work/relay-ca.pem" ] && [ ! -e "$root/relay-ca.pem" ]; then
    mv -f "$work/relay-ca.pem" "$root/relay-ca.pem"
fi
"$work/pab-executor" configure --config "$root/config.toml" --defaults "$work/client-defaults.toml"

running_pid() {
    [ -f "$pid_file" ] || return 1
    read -r pid < "$pid_file" || return 1
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ "$pid" -gt 1 ] && [ "$(readlink "/proc/$pid/exe" 2>/dev/null)" = "$executor" ] || return 1
    printf '%s\n' "$pid"
}

stop_executor() {
    current=$(running_pid) || return 0
    kill -INT "$current" || return 1
    remaining=15
    while running_pid >/dev/null && [ "$remaining" -gt 0 ]; do
        sleep 1
        remaining=$((remaining - 1))
    done
    running_pid >/dev/null && return 1
    return 0
}

start_executor() {
    rm -f -- "$heartbeat"
    setsid /system/bin/sh "$root/run-executor.sh" </dev/null >>"$root/launcher.log" 2>&1 9>&- &
}

wait_for_control() {
    elapsed=0
    while [ "$elapsed" -lt 40 ]; do
        if running_pid >/dev/null && [ -f "$heartbeat" ] &&
            grep -Fq '"control_phase":"Authenticated"' "$heartbeat"; then
            modified=$(stat -c %Y "$heartbeat") || return 1
            [ "$(($(date +%s) - modified))" -le 12 ] && return 0
        fi
        sleep 1
        elapsed=$((elapsed + 1))
    done
    return 1
}

was_running=false
if running_pid >/dev/null; then was_running=true; fi
if "$was_running" && cmp -s "$work/pab-executor" "$executor"; then
    wait_for_control || die "Executor is running but registration is unconfirmed. See $root/launcher.log."
    mv -f "$work/run-executor.sh" "$root/run-executor.sh"
else
    if [ -f "$executor" ]; then cp -p "$executor" "$work/previous-executor"; fi
    stop_executor || die 'The previous Pixels Executor did not stop.'
    if ! mv -f "$work/run-executor.sh" "$root/run-executor.sh" ||
        ! mv -f "$work/pab-executor" "$executor"; then
        if "$was_running"; then start_executor; fi
        die 'Could not publish the new Executor files.'
    fi
    start_executor
    if ! wait_for_control; then
        if [ -f "$work/previous-executor" ] && stop_executor; then
            mv -f "$work/previous-executor" "$executor"
            if "$was_running"; then start_executor; fi
        fi
        die "Executor registration was not confirmed. See $root/launcher.log."
    fi
fi

code=$(sh "$root/run-executor.sh" show-access | sed -n 's/^Device code: \([0-9]\{9\}\)$/\1/p')
[ -n "$code" ] || die 'Executor is online but its device code could not be read.'
printf 'Pixels Android ARM64 Executor is running.\nDevice code: %s\n' "$code"
printf 'Pairing credentials: sh %s/run-executor.sh show-access\n' "$root"
exit 0
