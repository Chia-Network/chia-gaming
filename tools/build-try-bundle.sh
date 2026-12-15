#!/bin/bash
# Build the archives that tools/try-pr.sh downloads and runs.
#
#   tools/build-try-bundle.sh web [--source-sha=<sha>]
#       deploy_try/chia-gaming-try-web.tgz: the development player app, the
#       hub, and run.sh. It is the same on every platform. The bundle records
#       --source-sha (default: HEAD) as the commit it was built for; CI passes
#       the PR's head commit while building its merge with main.
#
#   tools/build-try-bundle.sh simulator --platform=<os>-<arch>
#       deploy_try/chia-gaming-try-sim-<os>-<arch>.tgz: the simulator binary
#       for this machine. The platform names the archive; it must match what
#       tools/try-pr.sh detects (darwin-arm64, linux-x64, ...).
#
# CI builds both for every pull request (.github/workflows/try-pr.yml). To try
# a local build without CI, unpack both archives and run
#   <web>/run.sh <sim>/chia-gaming-sim
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="$ROOT_DIR/deploy_try"
# From the repository root, wherever the script is run from: cargo finds the
# root crate there, and rustup reads rust-toolchain.toml from there.
cd "$ROOT_DIR"

usage() {
    echo "Usage: $0 web [--source-sha=<sha>] | simulator --platform=<os>-<arch>" >&2
    exit 1
}

# new_archive <dir> <pattern> <marker>: the one file matching pattern in dir
# that is newer than marker.
new_archive() {
    local found
    found=$(find "$1" -maxdepth 1 -name "$2" -newer "$3")
    [ -n "$found" ] && [ "$(printf '%s\n' "$found" | wc -l)" -eq 1 ] || {
        echo "Expected one new $2 in $1, found: ${found:-none}" >&2
        exit 1
    }
    printf '%s\n' "$found"
}

# The web build's work directory: the .started marker beside the bundle
# being staged. Global, for the EXIT trap.
WORK=""

# EXIT trap of a web build, also after a failure or interruption: removes the
# work directory and the dev archives the build wrote, which are newer than
# its marker. Left in place, they would sit beside a later production build's
# archives, and tools/verify-deploy-archives.mjs matches both by prefix.
clean_up_web() {
    [ -n "$WORK" ] || return 0
    find "$ROOT_DIR/deploy_player_app" "$ROOT_DIR/deploy_hub" -maxdepth 1 \
        \( -name 'chia-gaming-dev-*' -o -name 'chia-gaming-hub-dev-*' \) \
        -newer "$WORK/.started" -delete 2>/dev/null || true
    rm -rf "$WORK"
}

build_web() {
    local source_sha=$1
    [[ "$source_sha" =~ ^[0-9a-f]{40}$ ]] || usage

    WORK=$(mktemp -d)
    touch "$WORK/.started"
    trap clean_up_web EXIT
    "$SCRIPT_DIR/build-deploy.sh" --dev

    # The deploy directories may hold earlier builds, release archives
    # included. Take only this build's archives.
    local player_archive hub_archive
    player_archive=$(new_archive "$ROOT_DIR/deploy_player_app" 'chia-gaming-dev-*.tgz' "$WORK/.started")
    hub_archive=$(new_archive "$ROOT_DIR/deploy_hub" 'chia-gaming-hub-dev-*.tgz' "$WORK/.started")

    local stage="$WORK/bundle"
    mkdir -p "$stage/player" "$stage/hub"
    tar -xzf "$player_archive" -C "$stage/player"
    tar -xzf "$hub_archive" -C "$stage/hub"
    cp "$SCRIPT_DIR/try-bundle-run.sh" "$stage/run.sh"
    chmod +x "$stage/run.sh"
    echo "$source_sha" > "$stage/SOURCE_SHA"

    mkdir -p "$OUT_DIR"
    tar -czf "$OUT_DIR/chia-gaming-try-web.tgz" -C "$stage" .
    echo "=== Built $OUT_DIR/chia-gaming-try-web.tgz ==="
}

build_simulator() {
    local platform=$1
    [[ "$platform" =~ ^[a-z]+-[a-z0-9]+$ ]] || usage

    # build.rs reads the Rue outputs, as in run-local-demo.sh.
    "$SCRIPT_DIR/build-rue.sh"
    # A debug build, as run-local-demo.sh runs it.
    cargo build --locked --features sim-server --bin chia-gaming-sim

    local stage
    stage=$(mktemp -d)
    cp "${CARGO_TARGET_DIR:-$ROOT_DIR/target}/debug/chia-gaming-sim" "$stage/chia-gaming-sim"

    mkdir -p "$OUT_DIR"
    tar -czf "$OUT_DIR/chia-gaming-try-sim-$platform.tgz" -C "$stage" .
    rm -rf "$stage"
    echo "=== Built $OUT_DIR/chia-gaming-try-sim-$platform.tgz ==="
}

case "${1:-}" in
    web)
        if [ $# -eq 1 ]; then
            build_web "$(git -C "$ROOT_DIR" rev-parse HEAD)"
        elif [ $# -eq 2 ] && [[ "$2" == --source-sha=* ]]; then
            build_web "${2#--source-sha=}"
        else
            usage
        fi
        ;;
    simulator)
        [ $# -eq 2 ] && [[ "$2" == --platform=* ]] || usage
        build_simulator "${2#--platform=}"
        ;;
    *) usage ;;
esac
