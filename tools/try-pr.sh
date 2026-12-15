#!/bin/bash
# Download a pull request's CI-built bundle and run it locally: the simulator,
# the hub, and the development player app, with a browser window per player.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/Chia-Network/chia-gaming/main/tools/try-pr.sh) 686
#   tools/try-pr.sh 686
#
# Options:
#   --yes        skip the confirmation prompt
#   --no-open    do not open browser windows
#   --clean      delete every downloaded bundle and exit
#
# Needs bash, curl, tar, Node.js 24+, and the GitHub CLI (gh), logged in: CI
# artifacts can only be downloaded by a signed-in GitHub user. The script
# offers to install and log in to gh when it can.
#
# The bundle comes from .github/workflows/try-pr.yml, built from the PR's
# head commit. It runs that PR's code on this machine with your permissions.
set -eo pipefail

REPO="${TRY_PR_REPO:-Chia-Network/chia-gaming}"
# The name: in .github/workflows/try-pr.yml.
WORKFLOW_NAME="Try PR bundle"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/chia-gaming-try"
# Field separator for gh templates. Not whitespace, so `read` keeps empty
# fields (a running job has no conclusion yet).
SEP=$'\x1f'

die() {
    echo "Error: $*" >&2
    exit 1
}

# has_tty: whether there is a terminal to talk to, even when stdin is a pipe.
has_tty() {
    { : < /dev/tty; } 2>/dev/null
}

# ask <question>: yes/no prompt on the terminal.
ask() {
    local reply
    has_tty || die "$1 (no terminal to ask on; rerun with --yes)"
    printf '%s [y/N] ' "$1" > /dev/tty
    read -r reply < /dev/tty
    [[ "$reply" =~ ^[Yy] ]]
}

PR=""
ASSUME_YES=0
RUN_ARGS=()
for arg in "$@"; do
    case "$arg" in
        --yes) ASSUME_YES=1 ;;
        --no-open) RUN_ARGS+=(--no-open) ;;
        --clean)
            rm -rf "$CACHE_ROOT"
            echo "Deleted $CACHE_ROOT"
            exit 0
            ;;
        -*) die "unknown option $arg" ;;
        *)
            [ -z "$PR" ] || die "give one pull request"
            PR="$arg"
            ;;
    esac
done
[ -n "$PR" ] || die "usage: try-pr.sh <pull-request-number-or-url> [--yes] [--no-open] | --clean"
# Accept https://github.com/<owner>/<repo>/pull/<n>[/...] as well as <n>.
if [[ "$PR" =~ ^https://github\.com/([^/]+/[^/]+)/pull/([0-9]+) ]]; then
    REPO="${BASH_REMATCH[1]}"
    PR="${BASH_REMATCH[2]}"
fi
[[ "$PR" =~ ^[0-9]+$ ]] || die "'$PR' is not a pull request number or URL"

# ── Platform ─────────────────────────────────────────────────────────

case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) PLATFORM=darwin-arm64 ;;
    Linux-x86_64) PLATFORM=linux-x64 ;;
    *) die "CI builds the simulator for Apple Silicon macOS and x86-64 Linux only, not $(uname -s) $(uname -m). On Windows, run this in WSL." ;;
esac

# ── Prerequisites ────────────────────────────────────────────────────

for tool in curl tar; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    echo "Node.js 24 or later is required (found: $(node --version 2>/dev/null || echo none))." >&2
    echo "Install it from https://nodejs.org, with nvm (nvm install 24), or with Homebrew (brew install node)." >&2
    exit 1
fi

if ! command -v gh >/dev/null 2>&1; then
    echo "The GitHub CLI (gh) is needed to download CI artifacts."
    if command -v brew >/dev/null 2>&1 && { [ "$ASSUME_YES" -eq 1 ] || ask "Install it with Homebrew (brew install gh)?"; }; then
        brew install gh
    else
        die "install gh (https://github.com/cli/cli#installation) and run this again"
    fi
fi

if ! gh auth status --hostname github.com >/dev/null 2>&1; then
    echo "The GitHub CLI is not logged in to github.com. GitHub only lets signed-in users download CI artifacts."
    if has_tty && { [ "$ASSUME_YES" -eq 1 ] || ask "Log in now (gh auth login)?"; }; then
        gh auth login --hostname github.com < /dev/tty
        gh auth status --hostname github.com >/dev/null 2>&1 || die "gh is still not logged in"
    else
        die "run 'gh auth login' and then run this again"
    fi
fi

# ── Pull request and CI run ──────────────────────────────────────────

echo "=== Looking up $REPO#$PR ==="
PR_FIELDS=$(gh pr view "$PR" --repo "$REPO" \
    --json headRefOid,title,url,state,author,headRefName,headRepositoryOwner,isCrossRepository \
    --template '{{.headRefOid}}{{"\x1f"}}{{.state}}{{"\x1f"}}{{.author.login}}{{"\x1f"}}{{.headRepositoryOwner.login}}:{{.headRefName}}{{"\x1f"}}{{.isCrossRepository}}{{"\x1f"}}{{.url}}{{"\x1f"}}{{.title}}')
IFS="$SEP" read -r SHA STATE AUTHOR HEAD FROM_FORK PR_URL TITLE <<< "$PR_FIELDS"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "could not read the head commit of $REPO#$PR"

# Matched by name rather than with --workflow, which only finds workflows
# that are already on the default branch.
find_run() {
    gh run list --repo "$REPO" --commit "$SHA" --limit 100 \
        --json databaseId,status,conclusion,url,workflowName \
        --jq "map(select(.workflowName == \"$WORKFLOW_NAME\")) | first | select(.)
              | [(.databaseId | tostring), .status, .conclusion, .url] | join(\"\\u001f\")"
}

RUN_FIELDS=$(find_run)
[ -n "$RUN_FIELDS" ] || die "no \"$WORKFLOW_NAME\" run for $SHA yet. CI may not have started; check $PR_URL/checks"
IFS="$SEP" read -r RUN_ID RUN_STATUS RUN_CONCLUSION RUN_URL <<< "$RUN_FIELDS"

if [ "$RUN_STATUS" != completed ]; then
    echo "The bundle for $SHA is still building ($RUN_URL)."
    [ "$ASSUME_YES" -eq 1 ] || ask "Wait for it?" || exit 1
    gh run watch "$RUN_ID" --repo "$REPO" --exit-status || die "the build failed: $RUN_URL"
    RUN_CONCLUSION=success
fi
[ "$RUN_CONCLUSION" = success ] || die "the bundle build for $SHA ended with '$RUN_CONCLUSION': $RUN_URL"

# ── Confirm ──────────────────────────────────────────────────────────

echo ""
echo "  $TITLE"
echo "  $PR_URL ($STATE)"
echo "  Author: $AUTHOR    Branch: $HEAD"
echo "  Commit: $SHA"
if [ "$FROM_FORK" = true ]; then
    echo ""
    echo "  This pull request comes from a fork. Read its changes before running it."
fi
echo ""
echo "  This runs the pull request's code on your machine, with your user's permissions."
if [ "$ASSUME_YES" -eq 0 ]; then
    ask "Download and run it?" || exit 1
fi

# ── Download ─────────────────────────────────────────────────────────

BUNDLE="$CACHE_ROOT/$SHA-$PLATFORM"
if [ -f "$BUNDLE/.complete" ]; then
    echo "=== Using the bundle downloaded earlier: $BUNDLE ==="
else
    echo "=== Downloading the bundle for $SHA ($PLATFORM) ==="
    mkdir -p "$CACHE_ROOT"
    rm -rf "$BUNDLE"
    PARTIAL="$(mktemp -d "$CACHE_ROOT/.partial.XXXXXX")"
    trap 'rm -rf "$PARTIAL"' EXIT
    gh run download "$RUN_ID" --repo "$REPO" \
        --name chia-gaming-try-web \
        --name "chia-gaming-try-sim-$PLATFORM" \
        --dir "$PARTIAL/download"
    mkdir "$PARTIAL/web" "$PARTIAL/sim"
    tar -xzf "$PARTIAL/download/chia-gaming-try-web/chia-gaming-try-web.tgz" -C "$PARTIAL/web"
    tar -xzf "$PARTIAL/download/chia-gaming-try-sim-$PLATFORM/chia-gaming-try-sim-$PLATFORM.tgz" -C "$PARTIAL/sim"
    rm -rf "$PARTIAL/download"
    [ "$(cat "$PARTIAL/web/SOURCE_SHA")" = "$SHA" ] || die "the downloaded bundle was not built from $SHA"
    touch "$PARTIAL/.complete"
    mv "$PARTIAL" "$BUNDLE"
    trap - EXIT
fi

# ── Run ──────────────────────────────────────────────────────────────

exec "$BUNDLE/web/run.sh" "$BUNDLE/sim/chia-gaming-sim" "${RUN_ARGS[@]}"
