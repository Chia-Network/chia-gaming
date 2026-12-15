#!/bin/bash
# Keep a pull request's "try it" comment in step with its bundle build. Run by
# .github/workflows/try-pr.yml.
#
# Usage: tools/try-pr-comment.sh <building|ready|failed|cancelled>
#
#   ready      creates the comment, or updates it, with the command to run the
#              bundle.
#   building   marks an existing comment as rebuilding. It creates none.
#   failed     marks an existing comment as failed. It creates none.
#   cancelled  marks an existing comment as cancelled. It creates none.
#
# Every state is skipped once the pull request has moved past HEAD_SHA, so a
# rerun or cancellation of an older run never overwrites the newer run's
# status.
#
# Environment: GH_REPO (owner/repo), PR_NUMBER, HEAD_SHA (the commit the
# bundle was built for), RUN_ID (this workflow run), and GH_TOKEN for gh.
# DRY_RUN=1 prints the comment instead of posting it.
set -euo pipefail

STATE="${1:?usage: $0 <building|ready|failed|cancelled>}"
: "${GH_REPO:?}" "${PR_NUMBER:?}" "${HEAD_SHA:?}" "${RUN_ID:?}"
[[ "$RUN_ID" =~ ^[0-9]+$ ]] || { echo "RUN_ID must be a number" >&2; exit 1; }
RUN_URL="https://github.com/$GH_REPO/actions/runs/$RUN_ID"
[[ "$PR_NUMBER" =~ ^[0-9]+$ ]] || { echo "PR_NUMBER must be a number" >&2; exit 1; }
[[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "HEAD_SHA must be a full commit SHA" >&2; exit 1; }

MARKER='<!-- try-pr-bundle -->'
SHORT_SHA="${HEAD_SHA:0:7}"

# A newer push supersedes this run: its own run owns the comment now.
if [ -z "${DRY_RUN:-}" ]; then
    current=$(gh pr view "$PR_NUMBER" --json headRefOid --jq .headRefOid)
    if [ "$current" != "$HEAD_SHA" ]; then
        echo "The pull request has moved on to $current; leaving the comment to its run."
        exit 0
    fi
fi

case "$STATE" in
    ready)
        # From the artifacts themselves: after a re-run of failed jobs, the
        # passing job's artifacts keep their first, earlier expiry.
        expires=$(gh api "repos/$GH_REPO/actions/runs/$RUN_ID/artifacts" \
            --jq '[.artifacts[].expires_at] | min')
        [ -n "$expires" ] && [ "$expires" != null ] || { echo "Run $RUN_ID has no artifacts" >&2; exit 1; }
        status="**Ready** for $SHORT_SHA ([build]($RUN_URL)). Available until ${expires%%T*}."
        ;;
    building)
        status="**Building** a bundle for $SHORT_SHA ([build]($RUN_URL)). The command offers to wait for it."
        ;;
    failed)
        status="**Failed** to build a bundle for $SHORT_SHA ([build]($RUN_URL))."
        ;;
    cancelled)
        status="**Cancelled** the bundle build for $SHORT_SHA ([build]($RUN_URL)). Re-run it to build the bundle."
        ;;
    *)
        echo "usage: $0 <building|ready|failed|cancelled>" >&2
        exit 1
        ;;
esac

body="$MARKER
### Try this pull request locally

$status

\`\`\`bash
bash <(curl -fsSL https://raw.githubusercontent.com/$GH_REPO/main/tools/try-pr.sh) https://github.com/$GH_REPO/pull/$PR_NUMBER
\`\`\`

This downloads the bundle CI built for the pull request's latest commit, merged with \`main\`. It runs the simulator, hub and development player app on your machine and opens a browser window per player. It needs Node.js 24 and the GitHub CLI (\`gh\`), and offers to install and log in to \`gh\` if needed. Bundles are built for Apple Silicon macOS and for x86-64 Linux with glibc 2.34 or later (Ubuntu 22.04, Debian 12, RHEL 9 or newer); on Windows, use WSL.

It runs this pull request's code with your permissions. Read the changes first if you don't know the author."

if [ -n "${DRY_RUN:-}" ]; then
    printf '%s\n' "$body"
    exit 0
fi

comment_id=$(gh api --paginate "repos/$GH_REPO/issues/$PR_NUMBER/comments" \
    --jq ".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"$MARKER\"))) | .id" |
    sed -n 1p)

if [ -n "$comment_id" ]; then
    gh api --method PATCH "repos/$GH_REPO/issues/comments/$comment_id" -f body="$body" > /dev/null
    echo "Updated comment $comment_id ($STATE)."
elif [ "$STATE" = ready ]; then
    gh api --method POST "repos/$GH_REPO/issues/$PR_NUMBER/comments" -f body="$body" > /dev/null
    echo "Posted the comment ($STATE)."
else
    echo "No comment to mark as $STATE yet."
fi
