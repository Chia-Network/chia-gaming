#!/bin/bash
# Build the archives that tools/try-pr.sh downloads and runs.
#
#   tools/build-try-bundle.sh web
#       deploy_try/chia-gaming-try-web.tgz: the development player app, the
#       hub, and run.sh. It is the same on every platform.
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

usage() {
    echo "Usage: $0 web | simulator --platform=<os>-<arch>" >&2
    exit 1
}

build_web() {
    rm -rf "$ROOT_DIR/deploy_player_app" "$ROOT_DIR/deploy_hub"
    "$SCRIPT_DIR/build-deploy.sh" --dev

    local stage
    stage=$(mktemp -d)
    mkdir "$stage/player" "$stage/hub"
    tar -xzf "$ROOT_DIR"/deploy_player_app/chia-gaming-dev-*.tgz -C "$stage/player"
    tar -xzf "$ROOT_DIR"/deploy_hub/chia-gaming-hub-dev-*.tgz -C "$stage/hub"
    cp "$SCRIPT_DIR/try-bundle-run.sh" "$stage/run.sh"
    chmod +x "$stage/run.sh"
    git -C "$ROOT_DIR" rev-parse HEAD > "$stage/SOURCE_SHA"

    mkdir -p "$OUT_DIR"
    tar -czf "$OUT_DIR/chia-gaming-try-web.tgz" -C "$stage" .
    rm -rf "$stage"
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
        [ $# -eq 1 ] || usage
        build_web
        ;;
    simulator)
        [ $# -eq 2 ] && [[ "$2" == --platform=* ]] || usage
        build_simulator "${2#--platform=}"
        ;;
    *) usage ;;
esac
