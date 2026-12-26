import { expect } from 'vitest'
import { GIT } from '../../src/commands/cli/builtin/git/index.ts'
import { MountMode } from '../../src/types.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { Workspace } from '../../src/workspace/workspace/workspace.ts'

/**
 * A merge of two one-file changes with a commit on top, a branch with no history
 * in common, a tag naming a blob, and a file named as a branch.
 */
export const TOPIC = String.raw`
git init -q -b scratch /repo && cd /repo && mkdir d &&
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com &&
tree() {
  echo $1 > m && echo $2 > d/h && git add . && git commit -qm x &&
  git rev-parse 'HEAD^{tree}'
} &&
commit() {
  name=$1 at="A <a@example.com> 170000000$2 +0000" tree=$3 && shift 3 &&
  { echo tree $tree; for p in "$@"; do echo parent $p; done
    printf 'author %s\ncommitter %s\n\n%s\n' "$at" "$at" "$name"
  } | git hash-object -w -t commit --stdin
} &&
c1=$(commit c1 1 $(tree 1 1)) &&
c2=$(commit c2 2 $(tree 2 1) $c1) &&
t1=$(commit t1 3 $(tree 1 2) $c1) &&
mg=$(commit mg 4 $(tree 2 2) $c2 $t1) &&
commit c3 5 $(tree 3 2) $mg > .git/refs/heads/main &&
echo $t1 > .git/refs/heads/topic &&
commit alone 6 $(git rev-parse $t1^{tree}) > .git/refs/heads/alone &&
commit again 7 $(git rev-parse $mg^{tree}) $t1 $c2 > .git/refs/heads/again &&
mkdir -p .git/refs/remotes/origin &&
echo $c2 > .git/refs/remotes/origin/main && echo $c1 > .git/refs/tags/v1 &&
git rev-parse $c1:m > .git/refs/tags/blob &&
git symbolic-ref HEAD refs/heads/main && rm .git/refs/heads/scratch &&
echo x > topic && echo x > d/new
`

// One commit of the same names in several folders, most of them changed since,
// beside untracked files: what pathspecs are told apart by.
export const FOLDERS = String.raw`
git init -q -b main /repo && cd /repo && mkdir -p d/e K u/v &&
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com &&
export GIT_COMMITTER_NAME=A GIT_COMMITTER_EMAIL=a@example.com &&
for p in a.txt b.md d/a.txt d/b.md d/e/a.txt K/A.TXT 'q*.txt' q1.txt; do
  echo one > "$p"
done &&
git add . && git commit -qm one &&
for p in a.txt b.md d/a.txt d/e/a.txt K/A.TXT; do echo two > $p; done &&
echo new > new.txt && echo new > u/n.txt && echo new > u/v/n.md
`.trim()

export type Answer = [number, string, string]

/** git's refusal of a word that names neither a revision nor a path. */
export function ambiguous(word: string): string {
  return (
    `fatal: ambiguous argument '${word}': unknown revision or path not in the working tree.\n` +
    "Use '--' to separate paths from revisions, like this:\n" +
    "'git <command> [<revision>...] -- [<file>...]'\n"
  )
}

/**
 * The exit code, the words printed and the error of git lines run in a folder of
 * the repository a shell line builds.
 *
 * @param setup the shell line, which builds it at /repo
 * @param lines the lines, less the leading `git`
 * @param folder where the lines run
 */
export async function answers(
  setup: string,
  lines: readonly string[],
  folder = '/repo',
): Promise<Record<string, Answer>> {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const run = async (line: string): Promise<Answer> => {
    const done = await ws.shell(line)
    const text = new TextDecoder()
    const words = text.decode(done.stdout).split(/\s+/).filter(Boolean)
    return [done.exitCode, words.join(' '), text.decode(done.stderr)]
  }
  expect(await run(setup)).toEqual([0, '', ''])
  const told: Record<string, Answer> = {}
  for (const line of lines) told[line] = await run(`cd ${folder} && git ${line}`)
  await ws.close()
  return told
}

/**
 * Check that git lines answer as given in the repository a shell line builds.
 *
 * @param setup the shell line, which builds it at /repo
 * @param asked what each line answers; the words alone when it prints them and
 *   exits 0
 * @param folder where the lines run
 */
export async function tells(
  setup: string,
  asked: Readonly<Record<string, string | Answer>>,
  folder = '/repo',
): Promise<void> {
  const right = Object.entries(asked).map(([line, answer]) => [
    line,
    typeof answer === 'string' ? [0, answer, ''] : answer,
  ])
  expect(await answers(setup, Object.keys(asked), folder)).toEqual(Object.fromEntries(right))
}

/**
 * What a git line that writes answers in a repository of its own, what it leaves
 * staged, and which files still differ from the index.
 *
 * @param setup the shell line that builds the repository at /repo
 * @param line the line, less the leading `git`
 */
export async function written(setup: string, line: string): Promise<[Answer, string, string]> {
  const lines = [line, 'diff --cached --name-status', 'diff --name-only']
  const [told, staged, left] = Object.values(await answers(setup, lines))
  if (told === undefined || staged === undefined || left === undefined) throw new Error(line)
  return [told, staged[1], left[1]]
}
