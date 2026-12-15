#!/bin/bash
# Build all deployable artifacts and package them into tarballs.
#
# Outputs (in the repo root):
#   chia-gaming-YYYYMMDD-HASH.tgz/.zip       — player app (static files)
#   chia-gaming-hub-YYYYMMDD-HASH.tgz/.zip — hub frontend + service
#
# --dev packages the development player bundle instead (simulator wallet and
# local hub shortcut included), tagged chia-gaming-dev-*. tools/build-try-bundle.sh
# uses it; releases never do.
#
# The player-app bundle itself is produced by tools/build-player-bundle.sh,
# shared with tools/build-electron.sh.
#
# See DEVELOPMENT.md for the full build/deploy guide.
set -e

SELF="$(basename "$0")"
ARGS="$*"
ABORTED=1
on_exit() {
    if [ "$ABORTED" -eq 1 ]; then
        echo "$SELF aborted."
    else
        echo "$SELF $ARGS complete."
    fi
}
trap on_exit EXIT

PLATFORM=""
RELEASE_VERSION=""
DEV_BUILD=0
BUNDLE_ARGS=()
for arg in "$@"; do
    case "$arg" in
        --debug) set -x; BUNDLE_ARGS+=(--debug) ;;
        --dev) DEV_BUILD=1; BUNDLE_ARGS+=(--dev) ;;
        --platform=*) PLATFORM="${arg#--platform=}" ;;
        --release-version=*) RELEASE_VERSION="${arg#--release-version=}" ;;
        *) echo "Unknown argument: $arg"; exit 1 ;;
    esac
done

if [ -n "$RELEASE_VERSION" ] && ! [[ "$RELEASE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
    echo "Invalid release version: $RELEASE_VERSION"
    exit 1
fi

if [ "$DEV_BUILD" -eq 1 ] && [ -n "$RELEASE_VERSION" ]; then
    echo "--dev and --release-version are mutually exclusive: releases ship the production bundle"
    exit 1
fi

if ! command -v node &>/dev/null; then
    if [ -f ~/.nvm/nvm.sh ]; then
        # shellcheck source=/dev/null # user's nvm install, outside the repo
        source ~/.nvm/nvm.sh
        nvm install 24
        nvm use 24
    else
        echo "Error: node not found and nvm not available"
        exit 1
    fi
fi

if ! command -v pnpm &>/dev/null; then
    corepack enable
    corepack prepare pnpm@10.33.0 --activate
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
FE_DIR="$ROOT_DIR/front-end"
HUB_DIR="$ROOT_DIR/hub"
HUB_FRONTEND_DIR="$HUB_DIR/hub-frontend"
HUB_SERVICE_DIR="$HUB_DIR/hub-service"

DATE=$(date +%Y%m%d)
HASH=$(git -C "$ROOT_DIR" rev-parse --short=6 HEAD)
TAG="${RELEASE_VERSION:-${PLATFORM:+${PLATFORM}-}${DATE}-${HASH}}"
PLAYER_BUNDLE_DIR="$FE_DIR/dist/app"
if [ "$DEV_BUILD" -eq 1 ]; then
    TAG="dev-$TAG"
    PLAYER_BUNDLE_DIR="$FE_DIR/dist/app-dev"
fi
GAME_TARBALL="chia-gaming-${TAG}.tgz"
GAME_ZIP="chia-gaming-${TAG}.zip"
HUB_TARBALL="chia-gaming-hub-${TAG}.tgz"
HUB_ZIP="chia-gaming-hub-${TAG}.zip"

# Create zip archive if the `zip` command is available; otherwise warn and skip.
# The tarball is always created and is sufficient for deployment.
function maybe_zip() {
    local src_dir=$1
    local out_zip=$2
    if command -v zip >/dev/null 2>&1; then
        rm -f "$out_zip"
        (cd "$src_dir" && zip -rq "$out_zip" .)
    else
        echo "Warning: 'zip' command not found, skipping $out_zip"
    fi
}

# ── 1. Player app bundle ─────────────────────────────────────────────

"$SCRIPT_DIR/build-player-bundle.sh" "${BUNDLE_ARGS[@]}"

# ── 2. Hub frontend ────────────────────────────────────────────────

echo "=== Building hub frontend ==="
pnpm --dir "$ROOT_DIR" --filter chia-gaming-hub-frontend run build:deploy

# ── 3. Hub service ─────────────────────────────────────────────────

echo "=== Building hub service ==="
pnpm --dir "$ROOT_DIR" --filter chia-gaming-hub-service run build

# ── Assemble player app staging tree ─────────────────────────────────

BUILD_NONCE=$(date +%s%3N)
echo "=== Assembling player app (nonce: $BUILD_NONCE) ==="

GAME_STAGE=$(mktemp -d)
NONCE_DIR="$GAME_STAGE/app/$BUILD_NONCE"
mkdir -p "$NONCE_DIR"

# Relocatable bundle: verbatim copy of the clean dir produced by `pnpm run bundle`.
cp -r "$PLAYER_BUNDLE_DIR/." "$NONCE_DIR/"

# Framing files at the staging root (small, fixed, structural set).
cp "$FE_DIR/public/index.html" "$GAME_STAGE/index.html"
mkdir -p "$GAME_STAGE/oauth/callback"
cp "$FE_DIR/public/index.html" "$GAME_STAGE/oauth/callback/index.html"
cp "$ROOT_DIR/static-server.js" "$GAME_STAGE/static-server.js"
echo "{\"basePath\":\"/app/$BUILD_NONCE/\"}" > "$GAME_STAGE/build-meta.json"

node "$ROOT_DIR/tools/verify-stage.mjs" "$GAME_STAGE"

echo "=== Creating $GAME_TARBALL and $GAME_ZIP ==="
mkdir -p "$ROOT_DIR/deploy_player_app"
tar -czf "$ROOT_DIR/deploy_player_app/$GAME_TARBALL" -C "$GAME_STAGE" .
maybe_zip "$GAME_STAGE" "$ROOT_DIR/deploy_player_app/$GAME_ZIP"
rm -rf "$GAME_STAGE"

# ── Assemble hub staging tree ──────────────────────────────────────

echo "=== Assembling hub (nonce: $BUILD_NONCE) ==="

HUB_STAGE=$(mktemp -d)
HUB_NONCE_DIR="$HUB_STAGE/app/$BUILD_NONCE"
mkdir -p "$HUB_NONCE_DIR"

# Relocatable bundle: verbatim copy of the clean dir produced by build:deploy.
cp -r "$HUB_FRONTEND_DIR/dist/app/." "$HUB_NONCE_DIR/"

# Framing/root files: page shell, generated nonce, and the node service.
cp "$HUB_FRONTEND_DIR/public/index.html" "$HUB_STAGE/index.html"
cp "$FE_DIR/public/favicon.svg" "$HUB_NONCE_DIR/favicon.svg"
echo "{\"basePath\":\"/app/$BUILD_NONCE/\"}" > "$HUB_STAGE/build-meta.json"
cp "$HUB_SERVICE_DIR/dist/index-rollup.cjs"  "$HUB_STAGE/service.js"

node "$ROOT_DIR/tools/verify-stage.mjs" "$HUB_STAGE"

echo "=== Creating $HUB_TARBALL and $HUB_ZIP ==="
mkdir -p "$ROOT_DIR/deploy_hub"
tar -czf "$ROOT_DIR/deploy_hub/$HUB_TARBALL" -C "$HUB_STAGE" .
maybe_zip "$HUB_STAGE" "$ROOT_DIR/deploy_hub/$HUB_ZIP"
rm -rf "$HUB_STAGE"

# ── Done ─────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════════════"
echo "  Artifacts:"
echo "    $ROOT_DIR/deploy_player_app/$GAME_TARBALL"
[ -f "$ROOT_DIR/deploy_player_app/$GAME_ZIP" ] && echo "    $ROOT_DIR/deploy_player_app/$GAME_ZIP"
echo "    $ROOT_DIR/deploy_hub/$HUB_TARBALL"
[ -f "$ROOT_DIR/deploy_hub/$HUB_ZIP" ] && echo "    $ROOT_DIR/deploy_hub/$HUB_ZIP"
echo "════════════════════════════════════════════════════════"

ABORTED=0
