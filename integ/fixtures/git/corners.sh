#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$1"
cd "$1"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@example.com
export GIT_COMMITTER_NAME=Ada GIT_COMMITTER_EMAIL=ada@example.com
at() { export GIT_AUTHOR_DATE="$1" GIT_COMMITTER_DATE="$1"; }
at 2001-01-01T12:00:00Z
git init -q -b main
git config maintenance.auto false
git config gc.auto 0
# A submodule whose one change is an untracked file.
git init -q -b main sub
echo one > sub/one
git -C sub add .
git -C sub commit -qm one
# A folder whose name is a pattern beside one it matches, files named as a
# commit with its parents, and lines for grep -P -o.
mkdir -p 'a*/sub' ab/sub docs
echo x > 'a*/sub/x.txt'
echo x > ab/sub/x.txt
echo d > docs/d
echo one > file
echo caret > 'file^!'
echo at > 'file^@'
echo minus > 'file^-1'
printf 'abc\nabcdef\nababa\n' > perl.txt
printf 'foobar\nabab-ab\na-  b\n_x-y z1\n' > words.txt
echo 'Mapped <mapped@example.com> <ada@example.com>' > .mailmap
printf 'ig/\n*.o\n' > .gitignore
git add . 2>/dev/null
git commit -qm one
at 2003-03-03T12:00:00Z
echo two >> file
git commit -qam two
# A branch that only another checkout of this repository is on.
git branch feature
git update-ref refs/heads/other "$(git commit-tree 'HEAD^{tree}' -p HEAD -m elsewhere)"
mkdir -p .git/worktrees/linked
echo 'ref: refs/heads/other' > .git/worktrees/linked/HEAD
echo ../.. > .git/worktrees/linked/commondir
echo "$1-linked/.git" > .git/worktrees/linked/gitdir
mkdir .git/worktrees/linked/logs
printf '%040d %s Ada <ada@example.com> 1049371200 +0000\tcheckout: moved\n' \
  0 "$(git rev-parse other)" > .git/worktrees/linked/logs/HEAD
# Moves made long after the commits they are to.
at 2025-05-05T12:00:00Z
git reset -q --hard HEAD~1
at 2025-06-06T12:00:00Z
git reset -q --hard main@{1}
echo new > sub/new
mkdir -p ig/deep mix only u/private v
echo a > ig/a
echo b > ig/b.c
echo c > ig/deep/c
echo o > mix/a.o
echo t > mix/b.txt
echo o > only/a.o
echo s > u/private/secret.txt
echo v > v/a
echo y >> 'a*/sub/x.txt'
echo y >> ab/sub/x.txt
echo z > 'a*/z.txt'
git stash store -m kept "$(git stash create)"
# Tags of a commit, a tree and a file.
git tag -a -m heavy heavy HEAD~1
git tag -a -m folder folder 'HEAD^{tree}'
git tag tree 'HEAD^{tree}'
git tag blob HEAD:file
