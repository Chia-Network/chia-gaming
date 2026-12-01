#!/usr/bin/env bash
# Run ShellCheck on every tracked shell script: *.sh files, plus extensionless
# files whose shebang names sh or bash. Extra arguments go to shellcheck.
#
# Usage: tools/shellcheck-all.sh   (also: pnpm run lint:sh)
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

if ! command -v shellcheck >/dev/null; then
    echo "shellcheck is not installed (macOS: brew install shellcheck; Debian/Ubuntu: apt install shellcheck)" >&2
    exit 1
fi

scripts=()
while IFS= read -r -d '' file; do
    # Match on the file's own name, so dotted directories (.github/) don't
    # hide extensionless scripts inside them.
    case "${file##*/}" in
        *.sh) scripts+=("$file") ;;
        *.*) ;;
        *)
            if head -n 1 "$file" 2>/dev/null | grep -qE '^#!.*(/|env )(ba)?sh( |$)'; then
                scripts+=("$file")
            fi ;;
    esac
done < <(git ls-files -z)

shellcheck --version | sed -n 2p
shellcheck -x "$@" "${scripts[@]}"
echo "ShellCheck: ${#scripts[@]} scripts clean"
