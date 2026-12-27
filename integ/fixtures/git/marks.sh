#!/usr/bin/env bash
# Two branches that share a.txt. marks.json gives the entries of its index
# their marks, then names the lines Mirage and git are compared on.
set -euo pipefail
mkdir -p "$1"
cd "$1"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com
export GIT_COMMITTER_NAME=A GIT_COMMITTER_EMAIL=a@example.com
export GIT_AUTHOR_DATE=2024-01-01T00:00:00Z GIT_COMMITTER_DATE=2024-01-01T00:00:00Z
git init -q -b main --template=
git config maintenance.auto false
git config gc.auto 0
mkdir d
echo 1 | tee a.txt b.txt > d/c.txt
git add .
git commit -qm one
git switch -qc topic
echo topic | tee b.txt > d/c.txt
echo t > t.txt
git add .
git commit -qm two
git switch -q main
