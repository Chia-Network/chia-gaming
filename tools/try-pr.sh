#!/bin/bash
# Download a pull request's CI-built bundle and run it locally: the simulator,
# the hub, and the development player app, with a browser window per player.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/Chia-Network/chia-gaming/main/tools/try-pr.sh) 686
#   tools/try-pr.sh 686
#
# Options:
#   --yes        answer yes to setup questions (installing or logging in
#                to gh, waiting for a build)
#   --no-open    do not open browser windows
#
# Needs bash, curl, tar, Node.js 24+, and the GitHub CLI (gh), logged in: CI
# artifacts can only be downloaded by a signed-in GitHub user. The script
# offers to install and log in to gh when it can.
#
# The bundle comes from .github/workflows/try-pr.yml, built from the PR's
# head commit. It runs that PR's code on this machine with your permissions.
set -eo pipefail

# Bash reads a script as it runs it. Wrapping the body in a group makes it
# parse the whole file first, so editing or replacing the file mid-run (a
# checkout or pull while a prompt waits) can't break the run.
{

DEFAULT_REPO="${TRY_PR_REPO:-Chia-Network/chia-gaming}"
REPO="$DEFAULT_REPO"
# The name: in .github/workflows/try-pr.yml.
WORKFLOW_NAME="Try PR bundle"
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

# ask <question>: yes/no prompt on the terminal. Enter means yes; anything
# starting with n or N means no.
ask() {
    local reply
    has_tty || die "$1 (no terminal to ask on; rerun with --yes)"
    printf '%s [Y/n] ' "$1" > /dev/tty
    read -r reply < /dev/tty
    ! [[ "$reply" =~ ^[Nn] ]]
}

PR=""
ASSUME_YES=0
RUN_ARGS=()
for arg in "$@"; do
    case "$arg" in
        --yes) ASSUME_YES=1 ;;
        --no-open) RUN_ARGS+=(--no-open) ;;
        -*) die "unknown option $arg" ;;
        *)
            [ -z "$PR" ] || die "give one pull request"
            PR="$arg"
            ;;
    esac
done
[ -n "$PR" ] || die "usage: try-pr.sh <pull-request-number-or-url> [--yes] [--no-open]"
# Accept https://github.com/<owner>/<repo>/pull/<n>[/...] as well as <n>.
if [[ "$PR" =~ ^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([0-9]+) ]]; then
    REPO="${BASH_REMATCH[1]}"
    PR="${BASH_REMATCH[2]}"
fi
[[ "$PR" =~ ^[0-9]+$ ]] || die "'$PR' is not a pull request number or URL"

# ── Platform ─────────────────────────────────────────────────────────

# A Rosetta shell on Apple Silicon reports x86_64; the hardware decides.
MACHINE=$(uname -m)
if [ "$(uname -s)" = Darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ]; then
    MACHINE=arm64
fi
case "$(uname -s)-$MACHINE" in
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
# GitHub's REST API through `gh api`, here and below, rather than newer gh
# subcommand flags: Linux distributions ship old gh releases.
# A deleted fork leaves head.repo null.
PR_FIELDS=$(gh api "repos/$REPO/pulls/$PR" --jq '[
    .head.sha, .state, .user.login,
    ((.head.repo.owner.login // "(deleted)") + ":" + .head.ref),
    (.head.repo.full_name != .base.repo.full_name | tostring),
    .html_url, .title
] | join("\u001f")')
IFS="$SEP" read -r SHA STATE AUTHOR HEAD FROM_FORK PR_URL TITLE <<< "$PR_FIELDS"
# The title and branch come from the pull request's author and are shown
# right before asking to run their code: drop control characters, so escape
# sequences cannot hide the fork warning or rewrite the lines above it.
# C1 controls (U+0080 to U+009F, two bytes in UTF-8) act as escapes too.
strip_controls() {
    printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177' | LC_ALL=C sed $'s/\xc2[\x80-\x9f]//g'
}
TITLE=$(strip_controls "$TITLE")
HEAD=$(strip_controls "$HEAD")
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "could not read the head commit of $REPO#$PR"

# This commit's runs of the workflow, newest first, one per line. Matched by
# name, which also finds the workflow before it reaches the default branch.
RUNS=$(gh api "repos/$REPO/actions/runs?head_sha=$SHA&per_page=100" --jq "
    .workflow_runs | map(select(.name == \"$WORKFLOW_NAME\")) | sort_by(.created_at) | reverse
    | .[] | [(.id | tostring), .status, (.conclusion // \"\"), .html_url] | join(\"\\u001f\")")
[ -n "$RUNS" ] || die "no \"$WORKFLOW_NAME\" run for $SHA yet. CI may not have started; check $PR_URL/checks"

# Pick, in order: the newest successful run that still has this platform's
# artifacts, so a later cancelled or failed run for the same commit (a
# manual cancel, a reopened pull request) does not hide a working bundle;
# else the newest run still going, to wait for; else report expiry if a
# successful run's bundle expired; else the newest run, to report its result.
RUN_FIELDS=""
RUNNING_FIELDS=""
EXPIRED=0
while IFS= read -r run; do
    IFS="$SEP" read -r RUN_ID RUN_STATUS RUN_CONCLUSION RUN_URL <<< "$run"
    if [ "$RUN_CONCLUSION" = success ]; then
        # Not in a condition, so set -e stops on an API error rather than
        # reading it as a missing bundle.
        artifacts=$(gh api "repos/$REPO/actions/runs/$RUN_ID/artifacts" --jq \
            "[.artifacts[] | select(.expired | not) | .name
              | select(. == \"chia-gaming-try-web\" or . == \"chia-gaming-try-sim-$PLATFORM\")] | unique | length")
        if [ "$artifacts" = 2 ]; then
            RUN_FIELDS=$run
            break
        fi
        EXPIRED=1
    elif [ "$RUN_STATUS" != completed ] && [ -z "$RUNNING_FIELDS" ]; then
        RUNNING_FIELDS=$run
    fi
done <<< "$RUNS"
if [ -z "$RUN_FIELDS" ]; then
    if [ -n "$RUNNING_FIELDS" ]; then
        RUN_FIELDS=$RUNNING_FIELDS
    elif [ "$EXPIRED" -eq 1 ]; then
        die "the bundle for $SHA ($PLATFORM) is no longer available; bundles expire after 14 days. Re-run the \"$WORKFLOW_NAME\" workflow, or push a commit, to build a new one: $PR_URL/checks"
    else
        RUN_FIELDS=$(printf '%s\n' "$RUNS" | sed -n 1p)
    fi
fi
IFS="$SEP" read -r RUN_ID RUN_STATUS RUN_CONCLUSION RUN_URL <<< "$RUN_FIELDS"

if [ "$RUN_STATUS" != completed ]; then
    echo "The bundle for $SHA is still building ($RUN_URL)."
    [ "$ASSUME_YES" -eq 1 ] || ask "Wait for it?" || exit 1
    gh run watch "$RUN_ID" --repo "$REPO" > /dev/null
    RUN_CONCLUSION=$(gh api "repos/$REPO/actions/runs/$RUN_ID" --jq '.conclusion // ""')
fi
case "$RUN_CONCLUSION" in
    success) ;;
    cancelled) die "the bundle build for $SHA was cancelled ($RUN_URL). If the pull request has new commits, run this again for the latest one." ;;
    *) die "the bundle build for $SHA ended with '$RUN_CONCLUSION': $RUN_URL" ;;
esac

# ── Pull request summary ─────────────────────────────────────────────

echo ""
echo "  $TITLE"
echo "  $PR_URL ($STATE)"
echo "  Author: $AUTHOR    Branch: $HEAD"
echo "  Commit: $SHA"
# A PR URL can name any repository, whose own branches are not forks.
if [ "$(echo "$REPO" | tr '[:upper:]' '[:lower:]')" != "$(echo "$DEFAULT_REPO" | tr '[:upper:]' '[:lower:]')" ]; then
    echo ""
    echo "  This pull request is in $REPO, not $DEFAULT_REPO. Its bundle is built"
    echo "  and published by that repository."
fi
if [ "$FROM_FORK" = true ]; then
    echo ""
    echo "  This pull request comes from a fork."
fi
echo ""
echo "  This runs the pull request's code on your machine, with your user's permissions."

# ── Download ─────────────────────────────────────────────────────────

# A fresh directory per run, deleted on exit. Bundles are small to download,
# and a cache in the system temp directory could lose single files to the
# OS's cleanup of old temporary files. Hardened systems mount /tmp noexec,
# where neither run.sh nor the simulator could start; there the directory
# goes under the user's cache directory instead.
can_exec_in() {
    local probe="$1/.exec-probe"
    printf '#!/bin/sh\nexit 0\n' > "$probe" && chmod +x "$probe" && "$probe" 2>/dev/null
}
BUNDLE="$(mktemp -d "${TMPDIR:-/tmp}/chia-gaming-try.XXXXXX")"
trap 'rm -rf "$BUNDLE"' EXIT
if ! can_exec_in "$BUNDLE"; then
    rm -rf "$BUNDLE"
    CACHE_PARENT="${XDG_CACHE_HOME:-$HOME/.cache}/chia-gaming-try"
    mkdir -p "$CACHE_PARENT"
    BUNDLE="$(mktemp -d "$CACHE_PARENT/run.XXXXXX")"
    can_exec_in "$BUNDLE" || die "cannot run programs from ${TMPDIR:-/tmp} or $CACHE_PARENT"
fi
rm -f "$BUNDLE/.exec-probe"

echo "=== Downloading the bundle for $SHA ($PLATFORM) ==="
gh run download "$RUN_ID" --repo "$REPO" \
    --name chia-gaming-try-web \
    --name "chia-gaming-try-sim-$PLATFORM" \
    --dir "$BUNDLE/download"
mkdir "$BUNDLE/web" "$BUNDLE/sim"
tar -xzf "$BUNDLE/download/chia-gaming-try-web/chia-gaming-try-web.tgz" -C "$BUNDLE/web"
tar -xzf "$BUNDLE/download/chia-gaming-try-sim-$PLATFORM/chia-gaming-try-sim-$PLATFORM.tgz" -C "$BUNDLE/sim"
[ "$(cat "$BUNDLE/web/SOURCE_SHA")" = "$SHA" ] || die "the downloaded bundle was not built from $SHA"

# ── Run ──────────────────────────────────────────────────────────────

# Not exec: this shell stays to delete the bundle when run.sh exits. run.sh
# runs in the background so a signal to this shell reaches the trap at once
# and is passed on, rather than waiting for run.sh to exit on its own. Job
# control puts it in its own process group: Ctrl-C then reaches only this
# shell, which stops run.sh in order, instead of also killing its services
# under it. The traps go in first, so no signal falls between the start of
# run.sh and its traps.
#
# stop_run ignores further signals while run.sh stops its services: a second
# Ctrl-C would otherwise end this wait early and delete the bundle under them.
RUN_PID=""
# shellcheck disable=SC2329 # called from the traps below
stop_run() {
    trap '' INT TERM HUP
    # $! covers a signal between starting run.sh and recording RUN_PID: this
    # shell starts no other background job.
    RUN_PID=${RUN_PID:-$!}
    if [ -n "$RUN_PID" ]; then
        kill -TERM "$RUN_PID" 2>/dev/null || true
        # Resumes it if the terminal stopped it, so it can act on the TERM.
        kill -CONT "$RUN_PID" 2>/dev/null || true
        while kill -0 "$RUN_PID" 2>/dev/null; do
            wait "$RUN_PID" || true
        done
    fi
    exit "$1"
}
trap 'stop_run 130' INT
trap 'stop_run 143' TERM
trap 'stop_run 129' HUP
# A background group writing to a terminal set to `stty tostop` is stopped
# by SIGTTOU. run.sh inherits it ignored and writes anyway; its services log
# to files.
trap '' TTOU
set -m
"$BUNDLE/web/run.sh" "$BUNDLE/sim/chia-gaming-sim" "${RUN_ARGS[@]}" &
RUN_PID=$!
set +m
wait "$RUN_PID"
exit
}
