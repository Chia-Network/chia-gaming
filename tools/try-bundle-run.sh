#!/bin/bash
# Run an unpacked try bundle: the simulator, the hub, and the development
# player app, all on this machine. tools/build-try-bundle.sh stages this file
# as run.sh at the root of chia-gaming-try-web.tgz, and tools/try-pr.sh runs it.
#
# Usage: run.sh <simulator-binary> [--no-open]
#
# GAME_PORT (default 3002) and HUB_PORT (default 3003) move the player app and
# hub. The simulator always uses port 5800, which the player app expects.
# Press Ctrl-C to stop everything.
set -eo pipefail

BUNDLE_DIR="$(cd "$(dirname "$0")" && pwd)"
SIM_BIN="${1:?usage: $0 <simulator-binary> [--no-open]}"
# Absolute: the simulator starts in another directory.
SIM_BIN="$(cd "$(dirname "$SIM_BIN")" && pwd)/$(basename "$SIM_BIN")"
OPEN_BROWSER=1
if [ $# -gt 1 ]; then
    [ $# -eq 2 ] && [ "$2" = --no-open ] || { echo "usage: $0 <simulator-binary> [--no-open]" >&2; exit 1; }
    OPEN_BROWSER=0
fi

GAME_PORT="${GAME_PORT:-3002}"
HUB_PORT="${HUB_PORT:-3003}"
SIM_PORT=5800
PLAYER_URL="http://localhost:$GAME_PORT/"
# A second origin for the second player, so the two keep separate browser
# storage instead of fighting over one session.
PLAYER_2_URL="http://127.0.0.1:$GAME_PORT/"
HUB_URL="http://localhost:$HUB_PORT"

if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    echo "Node.js 24 or later is required (found: $(node --version 2>/dev/null || echo none))." >&2
    exit 1
fi

# The simulator reads the referee and unroll puzzles from clsp/ under its
# working directory. It starts in the player app's directory, whose clsp/
# holds the puzzles built with this bundle's WASM, so the two always agree.
base_path=$(node -p 'require(process.argv[1]).basePath' "$BUNDLE_DIR/player/build-meta.json" 2>&1) || {
    printf 'Could not read the player app'"'"'s build-meta.json:\n%s\n' "$base_path" >&2
    exit 1
}
SIM_DIR="$BUNDLE_DIR/player$base_path"
for puzzle in clsp/referee/onchain/referee.clvm.bin clsp/unroll/unroll_puzzle_state_channel_unrolling.clvm.bin; do
    [ -f "$SIM_DIR/$puzzle" ] || { echo "The bundle is missing $SIM_DIR/$puzzle." >&2; exit 1; }
done

# connects <host> <port>: whether anything accepts TCP connections there,
# HTTP or not.
connects() {
    (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null
}

# The player app and hub also on ::1, where a browser may resolve localhost
# first and another server would shadow ours on 127.0.0.1. The app reaches
# the simulator only at 127.0.0.1.
port_in_use() {
    connects 127.0.0.1 "$1" || { [ "$1" != "$SIM_PORT" ] && connects ::1 "$1"; }
}
for port in "$GAME_PORT" "$HUB_PORT" "$SIM_PORT"; do
    if port_in_use "$port"; then
        echo "Port $port is already in use. Stop whatever is using it (run-local-demo.sh?) and try again." >&2
        [ "$port" = "$SIM_PORT" ] || echo "Or set GAME_PORT / HUB_PORT to free ports." >&2
        exit 1
    fi
done

LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/chia-gaming-try-logs.XXXXXX")"
NAMES=()
PIDS=()
CLEANED_UP=0

# Stops the services before printing anything, and ignores output errors: the
# terminal may be gone (a closed window) or the pipe broken (Ctrl-C through
# `| tee`), and a failed echo must not end the script before the services.
cleanup() {
    [ "$CLEANED_UP" -eq 0 ] || return
    CLEANED_UP=1
    set +e
    trap '' PIPE
    for pid in "${PIDS[@]}"; do
        kill -TERM "$pid" 2>/dev/null || true
    done
    for _ in $(seq 1 50); do
        local running=0
        for pid in "${PIDS[@]}"; do
            if kill -0 "$pid" 2>/dev/null; then
                running=1
                break
            fi
        done
        [ "$running" -eq 0 ] && break
        sleep 0.1
    done
    for pid in "${PIDS[@]}"; do
        kill -KILL "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
    { echo ""; echo "=== Stopped services. Logs are in $LOG_DIR ==="; } 2>/dev/null
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# start <name> <command...>: run a service in the background, logging to a file.
start() {
    local name=$1
    shift
    "$@" > "$LOG_DIR/$name.log" 2>&1 &
    NAMES+=("$name")
    PIDS+=($!)
}

# show_log <name>: the end of a service's log. The shell prints it: under
# `stty tostop`, an external command writing to the terminal from
# tools/try-pr.sh's background process group would be stopped, and run.sh
# with it.
show_log() {
    printf '%s\n' "$(tail -n 30 "$LOG_DIR/$1.log")" >&2
}

# wait_ready <name> <curl args...>: wait until the service answers, failing
# with its log if it exits or takes longer than 30 seconds.
wait_ready() {
    local name=$1
    shift
    local pid=""
    for i in "${!NAMES[@]}"; do
        [ "${NAMES[$i]}" = "$name" ] && pid=${PIDS[$i]}
    done
    for _ in $(seq 1 60); do
        # --noproxy: an HTTP proxy would otherwise answer for the service.
        if curl -s -o /dev/null --max-time 2 --noproxy '*' "$@"; then
            return
        fi
        if ! kill -0 "$pid" 2>/dev/null; then
            echo "The $name exited during startup. Last lines of its log:" >&2
            show_log "$name"
            exit 1
        fi
        sleep 0.5
    done
    echo "The $name did not start within 30 seconds. Last lines of its log:" >&2
    show_log "$name"
    exit 1
}

echo "=== Starting simulator on port $SIM_PORT ==="
# shellcheck disable=SC2016 # $1..$3 expand in the inner shell
start simulator sh -c 'cd "$1" && exec env CHIA_GAMING_SIM_LISTEN_ADDR="$2" "$3"' _ \
    "$SIM_DIR" "127.0.0.1:$SIM_PORT" "$SIM_BIN"

echo "=== Starting player app on $PLAYER_URL ==="
start player node "$BUNDLE_DIR/player/static-server.js" "$BUNDLE_DIR/player" "$GAME_PORT"

echo "=== Starting hub on $HUB_URL ==="
start hub env PORT="$HUB_PORT" HUB_LISTEN_HOST=127.0.0.1 node "$BUNDLE_DIR/hub/service.js" \
    --self "$HUB_URL" \
    --dir "$BUNDLE_DIR/hub" \
    --redirect-html-to "$PLAYER_URL"

wait_ready simulator -X POST "http://127.0.0.1:$SIM_PORT/health"
wait_ready player "$PLAYER_URL"
wait_ready hub "$HUB_URL/"

echo ""
echo "════════════════════════════════════════════════════════"
echo "  Commit:     $(cat "$BUNDLE_DIR/SOURCE_SHA")"
echo ""
echo "  Player 1:   $PLAYER_URL"
echo "  Player 2:   $PLAYER_2_URL"
echo "  Hub:        $HUB_URL"
echo ""
echo "  In each window choose \"Continue with Simulator\", then"
if [ "$HUB_PORT" = 3003 ]; then
    echo "  connect to the local hub."
else
    echo "  enter $HUB_URL as the hub."
fi
echo ""
echo "  Logs:       $LOG_DIR"
echo "  Press Ctrl-C to stop."
echo "════════════════════════════════════════════════════════"

# The services are already up and the URLs printed, so a browser that fails
# to open is reported, not fatal.
# By platform: on Debian and Ubuntu, `open` is kbd's alias for openvt.
# xdg-open runs detached, because it may start the browser and wait for it
# to exit, which would hold run.sh here and keep it from stopping.
open_url() {
    if [ "$(uname -s)" = Darwin ]; then
        open "$1" >/dev/null 2>&1 || echo "Could not open a browser; open $1 yourself." >&2
    elif command -v xdg-open >/dev/null 2>&1; then
        nohup xdg-open "$1" >/dev/null 2>&1 &
    else
        echo "No xdg-open to open a browser with; open $1 yourself." >&2
    fi
}
if [ "$OPEN_BROWSER" -eq 1 ]; then
    open_url "$PLAYER_URL"
    open_url "$PLAYER_2_URL"
fi

# Stop everything as soon as any service exits.
while true; do
    for i in "${!PIDS[@]}"; do
        if ! kill -0 "${PIDS[$i]}" 2>/dev/null; then
            echo "The ${NAMES[$i]} stopped unexpectedly. Last lines of its log:" >&2
            show_log "${NAMES[$i]}"
            exit 1
        fi
    done
    sleep 1
done
