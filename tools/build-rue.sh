#!/bin/bash
set -e

cd "$(dirname "${BASH_SOURCE[0]}")/.."
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

STATE_FILE=".build-rue.state"
CURRENT_STATE=$(mktemp)
trap 'rm -f "$CURRENT_STATE"' EXIT

# GNU find errors if a named root is missing. Only search directories that exist.
find_puzzle_files() {
    local dirs=()
    [ -d clsp ] && dirs+=(clsp)
    [ -d games ] && dirs+=(games)
    [ -d puzzles ] && dirs+=(puzzles)
    if [ ${#dirs[@]} -eq 0 ]; then
        return 0
    fi
    find "${dirs[@]}" "$@"
}

puzzle_build_inputs() {
    {
        find_puzzle_files -type f -name '*.rue' -print
        find_puzzle_files -type f -name 'factory_args.clvm.bin' -print
        for file in \
            build.rs Cargo.toml Cargo.lock Rue.toml \
            games/registry.json \
            tools/build-rue.sh
        do
            [ -f "$file" ] && printf '%s\n' "$file"
        done
    } | LC_ALL=C sort
}

clsp_hex() {
    find_puzzle_files -type f -name '*.hex' -print | LC_ALL=C sort
}

clsp_binary() {
    clsp_hex | while IFS= read -r file; do
        binary="${file%.hex}.clvm.bin"
        [ -f "$binary" ] && printf '%s\n' "$binary"
    done
}

clsp_debug() {
    {
        clsp_binary
        find_puzzle_files -type f -name 'factory_prepared.clvm.bin' -print
    } | while IFS= read -r file; do
        debug="${file%.clvm.bin}.debug.clvm.bin"
        [ -f "$debug" ] && printf '%s\n' "$debug"
    done | LC_ALL=C sort
}

prepared_packages() {
    find_puzzle_files -type f -name 'factory_prepared.clvm.bin' -print | LC_ALL=C sort
    [ -f games/package_manifest.json ] && printf '%s\n' games/package_manifest.json
}

write_state() {
    local destination=$1
    {
        echo "version 4"
        puzzle_build_inputs | while IFS= read -r file; do
            printf 'input %s  %s\n' "$(git hash-object "$file")" "$file"
        done
        clsp_hex | while IFS= read -r file; do
            printf 'output %s  %s\n' "$(git hash-object "$file")" "$file"
        done
        clsp_binary | while IFS= read -r file; do
            printf 'output %s  %s\n' "$(git hash-object "$file")" "$file"
        done
        clsp_debug | while IFS= read -r file; do
            printf 'output %s  %s\n' "$(git hash-object "$file")" "$file"
        done
        prepared_packages | while IFS= read -r file; do
            printf 'output %s  %s\n' "$(git hash-object "$file")" "$file"
        done
    } > "$destination"
}

echo "=== Building Rue puzzles (via cargo build.rs) ==="

write_state "$CURRENT_STATE"
# CI forces a build unless the workflow restored these exact outputs from a
# cache keyed on every build.rs input (RUE_OUTPUTS_RESTORED=true). Even then
# the state comparison below must still match, outputs included.
if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ "${RUE_OUTPUTS_RESTORED:-}" != "true" ]; then
    echo "GitHub Actions detected; forcing Rue puzzle build"
elif [ -f "$STATE_FILE" ] && cmp -s "$CURRENT_STATE" "$STATE_FILE"; then
    echo "Rue puzzles are up to date (skipping build)"
    exit 0
fi

SECONDS=0
prepared_packages | while IFS= read -r file; do
    rm -f "$file"
done
find_puzzle_files -type f -name '*.clvm.bin' ! -name 'factory_args.clvm.bin' -delete
find_puzzle_files -name '*.hex' -delete

# RUE_COMPILE is deliberately unique. Cargo tracks it as a build-script
# input, so this forces one Rue puzzle compile without deleting Cargo's package
# cache. Ordinary cargo commands leave it unset and never compile Rue puzzles.
RUE_COMPILE="$(date +%s)-$$-${RANDOM:-0}" cargo build --locked --features sim-server

if [ -z "$(find_puzzle_files -type f -name '*.hex' -print)" ]; then
    echo "Error: Rue puzzle build produced no .hex files" >&2
    exit 1
fi

if [ -z "$(clsp_binary)" ]; then
    echo "Error: Rue puzzle build produced no binary CLVM files" >&2
    exit 1
fi

{
    clsp_binary
    find_puzzle_files -type f -name 'factory_prepared.clvm.bin' -print
} | while IFS= read -r file; do
    debug="${file%.clvm.bin}.debug.clvm.bin"
    if [ ! -f "$debug" ]; then
        echo "Error: missing Rue debug sidecar $debug" >&2
        exit 1
    fi
done

write_state "$CURRENT_STATE"
mv "$CURRENT_STATE" "$STATE_FILE"
echo "Build took: ${SECONDS} seconds"
