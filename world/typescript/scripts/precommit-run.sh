#!/usr/bin/env bash
set -euo pipefail

tool="$1"
shift

# Leading dash args are tool flags; the rest are repo-relative files from
# pre-commit, rebased to the world/typescript/ package root. This is the twin
# of integ/scripts/precommit-run.sh: the package is its own ESLint base path
# and its own formatter root, so the trees cannot share one runner.
args=()
for a in "$@"; do
  if [[ "$a" == -* ]]; then
    args+=("$a")
  else
    args+=("${a#world/typescript/}")
  fi
done

cd "$(dirname "$0")/.."
# The installed bin, not `pnpm exec`: this package.json pins no pnpm, so
# corepack's default pnpm 11 runs it, treats the folder as its own workspace
# root and cannot resolve the workspace:* dependencies.
exec "node_modules/.bin/$tool" "${args[@]}"
