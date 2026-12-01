#!/usr/bin/env bash
# Run the load_wasm Jest suites in parallel for CI.
#
# Each worker owns a private simulator, because the suites mutate chain state,
# and pulls spec files from a shared queue. Every file still runs in its own
# Jest process under its own timeout, so a WASM tight loop names its suite.
# Output is buffered per file and printed whole, in a stable order, so the
# parallel run reads like the serial one.
#
# Usage: tools/ci-load-wasm-tests.sh [source-root]   (after the simulator is built)
#   source-root defaults to this script's checkout. CI passes the workspace,
#   because it runs this script from the workflow's commit against the source
#   checkout, which differs on release rebuilds of older tags.
# Env:   LOAD_WASM_WORKERS (default 3), SIM_BIN (default target/debug/chia-gaming-sim)
set -uo pipefail

cd "${1:-$(dirname "${BASH_SOURCE[0]}")/..}" || exit 1

workers=${LOAD_WASM_WORKERS:-3}
sim_bin=${SIM_BIN:-./target/debug/chia-gaming-sim}
specs=(front-end/src/lib/tests/load_wasm.*.test.ts)
work=$(mktemp -d)
sim_pids=()
watch_pid=""

# timeout(1) is a per-file budget (Jest's 120s is per test), so multi-test
# files get 120s per test plus process overhead.
file_timeout_secs() {
    case "$1" in
        *reload_injection*) echo 630 ;;
        *unroll_reload*) echo 180 ;;
        *krunk_completion*) echo 270 ;;
        *) echo 150 ;;
    esac
}

cleanup() {
    [ -n "$watch_pid" ] && kill "$watch_pid" 2>/dev/null
    for pid in "${sim_pids[@]}"; do
        kill "$pid" 2>/dev/null
    done
    for ((n = 1; n <= workers; n++)); do
        echo "::group::simulator $n log"
        cat "$work/sim-$n.log" 2>/dev/null || echo "(no log produced)"
        echo "::endgroup::"
    done
    rm -rf "$work"
}
trap cleanup EXIT

# Start simulator $1 and record its port in $work/port-$1.
start_sim() {
    local n=$1
    local ready="$work/sim-$n.ready" pid addr port
    CHIA_GAMING_SIM_LISTEN_ADDR="[::]:0" CHIA_GAMING_SIM_READY_FILE="$ready" \
        RUST_LOG=error "$sim_bin" >"$work/sim-$n.log" 2>&1 &
    pid=$!
    sim_pids+=("$pid")
    for _ in $(seq 1 30); do
        [ -s "$ready" ] && break
        if ! kill -0 "$pid" 2>/dev/null; then
            echo "Simulator $n died during startup" >&2
            return 1
        fi
        sleep 1
    done
    if [ ! -s "$ready" ]; then
        echo "Simulator $n did not report its bound address" >&2
        return 1
    fi
    addr=$(cat "$ready")
    port=${addr##*:}
    case "$port" in
        '' | *[!0-9]* | 0)
            echo "Simulator $n reported invalid address: $addr" >&2
            return 1 ;;
    esac
    for _ in $(seq 1 10); do
        if curl -s "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
            echo "Simulator $n ready on port $port"
            echo "$port" >"$work/port-$n"
            return 0
        fi
        sleep 1
    done
    echo "Simulator $n failed its health check on port $port" >&2
    return 1
}

# Pop the next spec index from the shared queue, or fail when it is empty.
# mkdir is atomic, so it serves as a portable lock (no flock on macOS).
next_spec() {
    local i
    until mkdir "$work/queue.lock" 2>/dev/null; do sleep 0.05; done
    i=$(cat "$work/queue")
    echo $((i + 1)) >"$work/queue"
    rmdir "$work/queue.lock"
    [ "$i" -lt "${#specs[@]}" ] && echo "$i"
}

run_worker() {
    local n=$1 port i spec secs start status
    port=$(cat "$work/port-$n")
    export CHIA_GAMING_TEST_SIMULATOR_OWNED=1 LOAD_WASM_REQUIRE_SIM=1
    export CHIA_GAMING_SIM_URL="http://127.0.0.1:$port"
    export CHIA_GAMING_SIM_WS_URL="ws://127.0.0.1:$port/ws"
    while i=$(next_spec); do
        spec=${specs[$i]}
        secs=$(file_timeout_secs "$spec")
        echo "$spec" >"$work/running-$n"
        start=$SECONDS
        timeout --kill-after=10s "${secs}s" \
            pnpm --filter chia-gaming-fe exec jest --runInBand --silent=false --verbose \
            --useStderr --ci --forceExit -- "${spec#front-end/}" >"$work/out-$i.log" 2>&1
        status=$?
        echo "$status $((SECONDS - start)) $secs $n" >"$work/result-$i"
        echo "=== $(date -u +%H:%M:%SZ) worker $n finished ${spec##*/} (exit $status, $((SECONDS - start))s)"
    done
    rm -f "$work/running-$n"
}

echo 0 >"$work/queue"
for ((n = 1; n <= workers; n++)); do
    start_sim "$n" || exit 1
done

# Name what's running every 15s, so a hang is attributable before its timeout.
(
    while sleep 15; do
        echo "=== watchdog $(date -u +%H:%M:%SZ): $(cat "$work"/running-* 2>/dev/null | sed 's#.*/##' | tr '\n' ' ')"
    done
) &
watch_pid=$!

echo "=== Running ${#specs[@]} load_wasm suites on $workers workers ==="
worker_pids=()
for ((n = 1; n <= workers; n++)); do
    run_worker "$n" &
    worker_pids+=($!)
done
for pid in "${worker_pids[@]}"; do
    wait "$pid"
done

failed=()
for i in "${!specs[@]}"; do
    spec=${specs[$i]}
    read -r status took secs n <"$work/result-$i" 2>/dev/null || status=missing
    if [ "$status" = 0 ]; then
        echo "::group::PASS ${spec##*/} (${took}s, worker $n)"
        cat "$work/out-$i.log"
        echo "::endgroup::"
    else
        # Failures print ungrouped so they're visible without expanding anything.
        [ "$status" = 124 ] || [ "$status" = 137 ] && status="timeout after ${secs}s"
        echo "=== FAIL ${spec##*/} (${status}) ==="
        cat "$work/out-$i.log" 2>/dev/null
        failed+=("${spec##*/}")
    fi
done

if [ "${#failed[@]}" -gt 0 ]; then
    echo "Failed load_wasm suites: ${failed[*]}" >&2
    exit 1
fi
echo "All ${#specs[@]} load_wasm suites passed"
