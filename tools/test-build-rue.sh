#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_ROOT=$(mktemp -d)
trap 'rm -rf "$TEST_ROOT"' EXIT

REPO="$TEST_ROOT/repo"
FAKE_BIN="$TEST_ROOT/bin"
LOG="$TEST_ROOT/cargo.log"
mkdir -p "$REPO/tools" "$REPO/clsp" "$REPO/games" "$REPO/puzzles" "$FAKE_BIN"
cp "$SCRIPT_DIR/build-rue.sh" "$REPO/tools/build-rue.sh"
printf '%s\n' '{}' > "$REPO/games/registry.json"
# Reject GNU-only find early-exit usage (unsupported on macOS BSD find).
if grep -E '(^|[[:space:]])-quit([[:space:]]|$)' "$REPO/tools/build-rue.sh" >/dev/null; then
    echo "build-rue.sh must not use find's GNU-only early-exit primary" >&2
    exit 1
fi
printf '%s\n' 'fn main() {}' > "$REPO/puzzles/example.rue"
printf '%s\n' '[compiler]' > "$REPO/Rue.toml"
printf '%s\n' 'fn main() {}' > "$REPO/build.rs"
printf '%s\n' '[package]' > "$REPO/Cargo.toml"
printf '%s\n' '# lock' > "$REPO/Cargo.lock"
git -C "$REPO" init -q

cat > "$FAKE_BIN/cargo" <<'EOF'
#!/bin/bash
set -e
: "${RUE_COMPILE:?build-rue.sh must explicitly request compilation}"
echo compile >> "$FAKE_CARGO_LOG"
git hash-object puzzles/example.rue > clsp/example.hex
printf '\200' > clsp/example.clvm.bin
printf 'debug:%s\n' "$(git hash-object puzzles/example.rue)" > clsp/example.debug.clvm.bin
EOF
chmod +x "$FAKE_BIN/cargo"

run_build() {
    (cd "$REPO" && GITHUB_ACTIONS='' RUE_OUTPUTS_RESTORED='' PATH="$FAKE_BIN:$PATH" FAKE_CARGO_LOG="$LOG" ./tools/build-rue.sh)
}

run_github_actions_build() {
    (cd "$REPO" && GITHUB_ACTIONS=true RUE_OUTPUTS_RESTORED='' PATH="$FAKE_BIN:$PATH" FAKE_CARGO_LOG="$LOG" ./tools/build-rue.sh)
}

run_github_actions_restored_build() {
    (cd "$REPO" && GITHUB_ACTIONS=true RUE_OUTPUTS_RESTORED=true PATH="$FAKE_BIN:$PATH" FAKE_CARGO_LOG="$LOG" ./tools/build-rue.sh)
}

compile_count() {
    if [ -f "$LOG" ]; then
        wc -l < "$LOG" | tr -d ' '
    else
        echo 0
    fi
}

assert_count() {
    local expected=$1
    local actual
    actual=$(compile_count)
    if [ "$actual" != "$expected" ]; then
        echo "expected $expected Rue puzzle build(s), got $actual" >&2
        exit 1
    fi
}

run_build
assert_count 1
[ -f "$REPO/clsp/example.clvm.bin" ] || {
    echo "build did not produce binary CLVM output" >&2
    exit 1
}
[ -f "$REPO/clsp/example.debug.clvm.bin" ] || {
    echo "build did not produce debug metadata sidecar" >&2
    exit 1
}

run_build
assert_count 1

run_github_actions_build
assert_count 2

# Outputs restored from CI's cache, still matching the state: skip.
run_github_actions_restored_build
assert_count 2

# Restored, but an output no longer matches the state: rebuild anyway.
printf '%s\n' corrupted > "$REPO/clsp/example.hex"
run_github_actions_restored_build
assert_count 3

# Restored, but an input changed: rebuild anyway.
printf '%s\n' '# lock v2' > "$REPO/Cargo.lock"
run_github_actions_restored_build
assert_count 4

printf '%s\n' 'fn main(x: Int) -> Int { x }' > "$REPO/puzzles/example.rue"
run_build
assert_count 5

rm "$REPO/clsp/example.hex"
run_build
assert_count 6

rm "$REPO/clsp/example.clvm.bin"
run_build
assert_count 7

rm "$REPO/clsp/example.debug.clvm.bin"
run_build
assert_count 8

printf '%s\n' corrupted > "$REPO/clsp/example.debug.clvm.bin"
run_build
assert_count 9

printf '%s\n' corrupted > "$REPO/clsp/example.hex"
run_build
assert_count 10

printf '%s\n' 'fn main() { println!("changed"); }' > "$REPO/build.rs"
run_build
assert_count 11

printf '%s\n' 'fn main() -> Int { 1 }' > "$REPO/puzzles/example.rue"
run_build
assert_count 12

printf '%s\n' 'fn helper() -> Int { 1 }' > "$REPO/puzzles/helper.rue"
run_build
assert_count 13

printf '%s\n' '[compiler]' 'entrypoint = "puzzles"' > "$REPO/Rue.toml"
run_build
assert_count 14

echo "build-rue regression tests passed"
