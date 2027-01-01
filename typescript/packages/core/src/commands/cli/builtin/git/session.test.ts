// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { NamespaceReader } from '../../../../workspace/dispatcher/reader.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { answers, type Answer } from '../../../../../tests/fixtures/git_lines.ts'
import { GIT } from './index.ts'

const BUILDER = fileURLToPath(
  new URL('../../../../../../../../integ/fixtures/git/build.sh', import.meta.url),
)
const DEC = new TextDecoder()

let fixture: string

beforeAll(() => {
  fixture = join(mkdtempSync(join(tmpdir(), 'mirage-git-session-')), 'repo')
  execFileSync('bash', [BUILDER, fixture], { stdio: 'ignore' })
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(dirname(fixture), { recursive: true, force: true })
})

async function load(ws: Workspace, root: string, relative = ''): Promise<void> {
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await ws.shell(`mkdir -p /repo/${name}`)
      await load(ws, root, name)
    } else await ws.dispatch('write', `/repo/${name}`, [readFileSync(join(root, name))])
  }
}

it('keeps the error of a read-only work tree', async () => {
  const repo = new RAMVFS()
  const tree = new RAMVFS()
  const writer = new Workspace({ '/repo': repo, '/tree': tree }, { mode: MountMode.WRITE })
  await load(writer, fixture)
  await writer.shell("printf 'edited\\n' > /tree/letters.txt")
  const ws = new Workspace({ '/repo': [repo, MountMode.WRITE], '/tree': [tree, MountMode.READ] })
  ws.registerCli('git', GIT)
  const result = await ws.shell(
    'git --git-dir=/repo/.git --work-tree=/tree restore --source=HEAD~1 letters.txt',
  )
  const err = DEC.decode(result.stderr)
  expect(result.exitCode).toBe(1)
  expect(err).toContain('/tree/')
  expect(err).not.toContain('index.lock')
})

// A checkout whose second commit adds files named HEAD, a bare copy, a git
// directory of another name, a submodule's and a linked worktree's, the last
// two at the first commit.
const PLACES = String.raw`
git init -q -b main /repo/w && cd /repo/w &&
export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com &&
echo 1 > f && git add f && git commit -qm c1 &&
mkdir d && echo 2 > f && echo x > HEAD && echo x > d/HEAD &&
git add . && git commit -qm c2 &&
cp -r .git ../b.git && rm ../b.git/index &&
sed 's/bare = false/bare = true/' .git/config > ../b.git/config &&
cp -r .git ../meta && mkdir .git/modules && cp -r ../meta .git/modules/sub &&
echo '	worktree = ../../../d' >> .git/modules/sub/config &&
rm .git/modules/sub/index && mkdir -p .git/worktrees/side/logs &&
git rev-parse HEAD~1 | tee .git/modules/sub/HEAD > .git/worktrees/side/HEAD &&
echo ../.. > .git/worktrees/side/commondir
`
const NO_WORK_TREE = ['b.git', 'b.git/refs', 'w/.git', 'w/.git/refs']

type Asked = readonly [where: string, line: string, exit: number, words: string, error: string]

/** Run git lines, each in one folder of PLACES, and compare their answers. */
async function told(asked: readonly Asked[]): Promise<void> {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const made = await ws.shell(PLACES)
  expect([made.exitCode, DEC.decode(made.stderr)]).toEqual([0, ''])
  const got: Asked[] = []
  for (const [where, line] of asked) {
    const done = await ws.shell(`cd /repo/${where} && git ${line}`)
    const words = DEC.decode(done.stdout).split(/\s+/).filter(Boolean)
    got.push([where, line, done.exitCode, words.join(' '), DEC.decode(done.stderr)])
  }
  await ws.close()
  expect(got).toEqual(asked)
}

// Such a folder holds a file named HEAD, and git looks for none there (git
// 2.50.1).
it('reads words and paths from the top where there is no work tree', async () => {
  const lines = {
    'log --format=%s HEAD': 'c2 c1',
    'log --format=%s HEAD -- f': 'c2 c1',
    'log --format=%s HEAD -- d': 'c2',
    'rev-list --count HEAD': '2',
    'shortlog -s HEAD': '2 A',
    'diff --name-only HEAD~1 HEAD': 'HEAD d/HEAD f',
    'diff-tree --name-only HEAD~1 HEAD -- f': 'f',
    'show --format=%s --name-only HEAD -- f': 'c2 f',
    'ls-tree --name-only HEAD': 'HEAD d f',
    'ls-tree --name-only HEAD f': 'f',
    'grep -n 2 HEAD': 'HEAD:f:1:2',
  }
  await told([
    ...NO_WORK_TREE.flatMap((where) =>
      Object.entries(lines).map(([line, words]): Asked => [where, line, 0, words, '']),
    ),
    // The file has to be there for a word that is no revision.
    ['b.git', 'log HEAD config', 0, '', ''],
    ['w/.git', 'ls-files', 0, 'HEAD d/HEAD f', ''],
  ])
})

it('refuses a line that needs a work tree and has none', async () => {
  const lines = ['diff', 'diff HEAD', 'grep 2', 'ls-files -o', 'stash list']
  const error = 'fatal: this operation must be run in a work tree\n'
  await told([
    ...NO_WORK_TREE.flatMap((where) => lines.map((line): Asked => [where, line, 128, '', error])),
    ['w', '--work-tree=/repo/none diff', 128, '', error],
  ])
})

// Not the checkout's around it, whose HEAD is another commit (git 2.50.1).
it('takes the git directory a line stands in', async () => {
  const side = 'w/.git/worktrees/side'
  const sub = 'w/.git/modules/sub'
  const error = 'fatal: this operation must be run in a work tree\n'
  await told([
    [side, 'log --format=%s HEAD', 0, 'c1', ''],
    [`${side}/logs`, 'log --format=%s HEAD -- f', 0, 'c1', ''],
    [side, 'rev-parse --git-dir --git-common-dir', 0, '. /repo/w/.git', ''],
    [sub, 'log --format=%s HEAD', 0, 'c1', ''],
    [`${sub}/refs`, 'ls-tree --name-only HEAD', 0, 'f', ''],
    ['meta', 'log --format=%s HEAD', 0, 'c2 c1', ''],
    ['meta/refs', 'rev-parse --git-dir', 0, '/repo/meta', ''],
    // The config names a work tree, so the line has one.
    [sub, 'rev-parse --show-toplevel --show-cdup', 0, '/repo/w/d /repo/w/d', ''],
    [`${sub}/refs`, 'status --short', 0, 'D f ?? HEAD', ''],
    [side, 'status', 128, '', error],
    ['meta', 'status', 128, '', error],
  ])
})

it('ends every verb at a core.bare git cannot read', async () => {
  const error = "fatal: bad boolean config value 'maybe' for 'core.bare'\n"
  const verbs = ['log', 'status', 'branch', 'rev-parse HEAD', 'ls-files']
  await told([
    ...verbs.map((verb): Asked => ['w', `-c core.bare=maybe ${verb}`, 128, '', error]),
    ['b.git', '-c core.bare=maybe log', 128, '', error],
  ])
})

it('refuses a revision that names a file in the work tree', async () => {
  const error =
    "fatal: ambiguous argument 'HEAD': both revision and filename\n" +
    "Use '--' to separate paths from revisions, like this:\n" +
    "'git <command> [<revision>...] -- [<file>...]'\n"
  // A line that names the git directory has the folder it runs in for its work
  // tree.
  await told([
    ['w', 'log HEAD', 128, '', error],
    ['w/d', 'rev-list HEAD', 128, '', error],
    ['w/.git', '--git-dir=. log HEAD', 128, '', error],
    ['w/.git', '--work-tree=.. log HEAD', 128, '', error],
    ['w', '--git-dir=../b.git log --format=%s HEAD', 0, 'c2 c1', ''],
  ])
})

// In the git directory, bare, in the work tree (git 2.50.1).
it('tells where a line stands with rev-parse', async () => {
  const line = 'rev-parse --is-inside-git-dir --is-bare-repository --is-inside-work-tree'
  const states: [string, string, string][] = [
    ['w', '', 'false false true'],
    ['w/d', '', 'false false true'],
    ['w', '-c core.bare=true ', 'false false true'],
    ['w/.git', '', 'true false false'],
    ['w/.git', '-c core.bare=true ', 'true true false'],
    ['w/.git', '--git-dir=. ', 'false false true'],
    ['w/.git', '--work-tree=.. ', 'false false true'],
    ['b.git', '', 'true true false'],
    ['b.git', '-c core.bare=false ', 'true false false'],
    ['b.git', '--git-dir=. ', 'false true false'],
    ['b.git', '--work-tree=. ', 'false false true'],
    ['b.git', '--work-tree=../w ', 'false false false'],
    ['w', '--git-dir=../b.git ', 'false true false'],
  ]
  await told([
    ...states.map(([where, options, words]): Asked => [where, options + line, 0, words, '']),
    ['w/.git', '--work-tree=.. rev-parse --show-cdup', 0, '../', ''],
    ['b.git', '--work-tree=../w rev-parse --show-cdup', 0, '/repo/w', ''],
    ['w/.git', '--work-tree=.. rev-parse --show-toplevel', 0, '/repo/w', ''],
  ])
})

it('refuses --output on a read-only mount', async () => {
  const repo = new RAMVFS()
  await load(new Workspace({ '/repo': repo }, { mode: MountMode.WRITE }), fixture)
  const ws = new Workspace({ '/repo': repo }, { mode: MountMode.READ })
  ws.registerCli('git', GIT)
  for (const line of ['log --output=out', 'reflog --output=out']) {
    const got = await ws.shell(`cd /repo && git ${line}`)
    expect([got.exitCode, got.stdoutText, got.stderrText]).toEqual([
      128,
      '',
      "fatal: could not open 'out' for writing: Read-only file system\n",
    ])
  }
})

it('opens an --output file as Linux does', async () => {
  const [folder, missing] = ['Is a directory', 'No such file or directory']
  const setup =
    'git init -q /repo && cd /repo && mkdir d && echo kept > f && git add f && git commit -qm one'
  const top = {
    'f/': ['f/', folder],
    'none/': ['none/', folder],
    d: ['d', folder],
    'f/.': ['f/.', 'Not a directory'],
    'f/x/y': ['f/x/y', 'Not a directory'],
    'none/x': ['none/x', missing],
    'none/../out': ['none/../out', missing],
    '': ['', missing],
  }
  // git names a file from the top of the work tree.
  const below = {
    'x/': ['d/x/', folder],
    'none/x': ['d/none/x', missing],
    '../f/x': ['d/../f/x', 'Not a directory'],
    '/none/x': ['/none/x', missing],
    '': ['d/', folder],
  }
  for (const [where, words] of [
    ['/repo', top],
    ['/repo/d', below],
  ] as const)
    for (const verb of ['log', 'diff --cached']) {
      const asked = Object.entries(words).map(([word, [name = '', why = '']]): [string, Answer] => [
        `${verb} --output='${word}'`,
        [128, '', `fatal: could not open '${name}' for writing: ${why}\n`],
      ])
      const lines = asked.map(([line]) => line)
      expect(await answers(setup, lines, where)).toEqual(Object.fromEntries(asked))
    }
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const kept = await ws.shell(`${setup} && git log --output=f/; cat f`)
  expect(kept.stdoutText).toBe('kept\n')
  // A link is followed before the dots after it are read.
  await ws.shell('mkdir -p /repo/o/deep && ln -s /repo/o/deep /repo/d/link')
  for (const [where, word] of [
    ['', 'd/link/../new'],
    ['d', 'link/../new'],
  ] as const) {
    const line = `git log --format=%s --output=${word} && cat /repo/o/new`
    const got = await ws.shell(`cd /repo/${where} && rm -f /repo/o/new; ${line}`)
    expect(got.stdoutText).toBe('one\n')
  }
  await ws.close()
})

/** Files whose first write to a path that matches `gate` waits to be let on. */
class HeldRAM extends RAMVFS {
  gate: RegExp | null = null
  letOn = (): void => undefined
  private arrive = (): void => undefined
  readonly arrived = new Promise<void>((resolve) => {
    this.arrive = resolve
  })

  override async write(...args: Parameters<RAMVFS['write']>): Promise<void> {
    if (this.gate?.test(args[0].virtual) === true) {
      this.gate = null
      this.arrive()
      await new Promise<void>((resolve) => {
        this.letOn = resolve
      })
    }
    return super.write(...args)
  }
}

async function heldRepo(lines: string): Promise<{ ws: Workspace; files: HeldRAM }> {
  const files = new HeldRAM()
  const ws = new Workspace({ '/r': files }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const made = await ws.shell(
    `cd /r; git init -q -b main; echo old > f; git add f; git commit -qm base; ${lines}`,
  )
  expect(made.stderrText).toBe('')
  return { ws, files }
}

const OBJECT = /objects\/[0-9a-f]{2}\//

/**
 * Start `line`, and go on once it has come to its repository's queue, whose
 * name it asks for as it does. Gives what the line comes to.
 */
async function queued(ws: Workspace, line: string, options: { cwd: string; signal?: AbortSignal }) {
  const named = vi.spyOn(NamespaceReader.prototype, 'storageKey')
  const over = ws.shell(line, options)
  await vi.waitFor(
    () => {
      expect(named).toHaveBeenCalled()
    },
    { interval: 1 },
  )
  named.mockRestore()
  return { over }
}

/**
 * Give what is in the queue the time that `line` takes twice in `theirs`, where
 * nothing waits: it would end by then, if it didn't.
 */
async function letRun(theirs: Workspace, line: string): Promise<void> {
  for (let run = 0; run < 2; run++)
    expect((await theirs.shell(line, { cwd: '/r' })).exitCode).toBe(0)
}

/**
 * Stop `line` in `ws` as its write is held, and let the time pass that a
 * stopped line is given to end. Timers stand still from then on.
 */
async function stopHeld(ws: Workspace, files: HeldRAM, line: string): Promise<void> {
  const stop = new AbortController()
  const stopped = expect(ws.shell(line, { cwd: '/r', signal: stop.signal })).rejects.toThrow(
    'aborted',
  )
  await files.arrived
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  stop.abort()
  await vi.advanceTimersByTimeAsync(1_000)
  await stopped
}

it.each([
  {
    beside: 'the commit of a tracked change',
    lines: 'echo new > f; echo b > b; git add b',
    gate: /\.git\/index$/,
    first: 'git commit -qam A',
    second: 'git commit -q --allow-empty -m B',
    seen: 'git log --format=%s; git show HEAD:f HEAD:b; git status --short',
    left: 'B\nA\nbase\nnew\nb\n',
  },
  {
    beside: 'another',
    lines: '',
    gate: OBJECT,
    first: 'git commit -q --allow-empty -m A',
    second: 'git commit -q --allow-empty -m B',
    seen: 'git log --format=%s',
    left: 'B\nA\nbase\n',
  },
  {
    beside: 'a switch',
    lines: 'git branch other',
    gate: /\.git\/HEAD$/,
    first: 'git switch -q other',
    second: 'git commit -q --allow-empty -m B',
    seen: 'git log --format=%s other; git log --format=%s main',
    left: 'B\nbase\nbase\n',
  },
  {
    beside: 'the commit of a detached HEAD',
    lines: 'git checkout -q --detach',
    gate: OBJECT,
    first: 'git commit -q --allow-empty -m A',
    second: 'git switch -q main && git commit -q --allow-empty -m B',
    seen: 'git branch --show-current; git log --format=%s main',
    left: 'main\nB\nbase\n',
  },
  {
    beside: 'an add',
    lines: 'echo a > a; echo b > b',
    gate: /\.git\/index$/,
    first: 'git add a',
    second: 'git add b',
    seen: 'git status --short',
    left: 'A  a\nA  b\n',
  },
])('starts from what $beside left, when run beside it', async (at) => {
  const { ws, files } = await heldRepo(at.lines)
  const { ws: theirs } = await heldRepo(at.lines)
  try {
    files.gate = at.gate
    const first = ws.shell(at.first, { cwd: '/r' })
    await files.arrived
    const second = await queued(ws, at.second, { cwd: '/r' })
    await letRun(theirs, at.second)
    files.letOn()
    for (const { exitCode, stderrText } of await Promise.all([first, second.over]))
      expect([exitCode, stderrText]).toEqual([0, ''])
    expect((await ws.shell(at.seen, { cwd: '/r' })).stdoutText).toBe(at.left)
  } finally {
    await ws.close()
    await theirs.close()
  }
})

it.each([
  { other: 'another install of git', git: 'git2', cwd: '/r' },
  { other: 'a link to it', git: 'git', cwd: '/r/link' },
  { other: 'another workspace with its store', git: 'git', cwd: '/other' },
])('starts from what one that came to the repository by $other left', async ({ git, cwd }) => {
  const { ws, files } = await heldRepo('ln -s /r /r/link')
  const { ws: theirs } = await heldRepo('')
  const beside = new Workspace({ '/other': files }, { mode: MountMode.WRITE })
  const commit = (said: string) => `git commit -q --allow-empty -m ${said}`
  try {
    ws.registerCli('git2', GIT)
    beside.registerCli('git', GIT)
    files.gate = OBJECT
    const first = ws.shell(commit('A'), { cwd: '/r' })
    await files.arrived
    const at = cwd === '/other' ? beside : ws
    const second = await queued(at, commit('B').replace('git', git), { cwd })
    await letRun(theirs, commit('B'))
    files.letOn()
    for (const { exitCode, stderrText } of await Promise.all([first, second.over]))
      expect([exitCode, stderrText]).toEqual([0, ''])
    expect((await ws.shell('git log --format=%s', { cwd: '/r' })).stdoutText).toBe('B\nA\nbase\n')
  } finally {
    await beside.close()
    await ws.close()
    await theirs.close()
  }
})

it('waits for what a stopped one was writing, which would undo its own', async () => {
  const { ws, files } = await heldRepo('echo a > a; echo b > b')
  const { ws: theirs } = await heldRepo('echo a > a; echo b > b')
  const beside = new Workspace({ '/other': files }, { mode: MountMode.WRITE })
  try {
    beside.registerCli('git', GIT)
    files.gate = /\.git\/index$/
    await stopHeld(ws, files, 'git add a')
    vi.useRealTimers()
    const second = await queued(beside, 'git add b', { cwd: '/other' })
    await letRun(theirs, 'git add b')
    files.letOn()
    expect((await second.over).exitCode).toBe(0)
    expect((await ws.shell('git status --short', { cwd: '/r' })).stdoutText).toBe('A  a\nA  b\n')
  } finally {
    await beside.close()
    await ws.close()
    await theirs.close()
  }
})

it('waits for a stopped one no longer than a write may take', async () => {
  const { ws, files } = await heldRepo('')
  const commit = (said: string) => `git commit -q --allow-empty -m ${said}`
  try {
    files.gate = OBJECT
    await stopHeld(ws, files, commit('A'))
    const second = ws.shell(commit('B'), { cwd: '/r' })
    await vi.advanceTimersByTimeAsync(30_000)
    vi.useRealTimers()
    expect((await second).exitCode).toBe(0)
    files.letOn()
    expect((await ws.shell('git log --format=%s', { cwd: '/r' })).stdoutText).toBe('B\nbase\n')
  } finally {
    await ws.close()
  }
})

it('still waits for the first when one between them is cancelled', async () => {
  const { ws, files } = await heldRepo('')
  const { ws: theirs } = await heldRepo('')
  const commit = (said: string) => `git commit -q --allow-empty -m ${said}`
  try {
    files.gate = OBJECT
    const first = ws.shell(commit('A'), { cwd: '/r' })
    await files.arrived
    const stop = new AbortController()
    const second = await queued(ws, commit('B'), { cwd: '/r', signal: stop.signal })
    stop.abort()
    await expect(second.over).rejects.toThrow('aborted')
    const third = await queued(ws, commit('C'), { cwd: '/r' })
    await letRun(theirs, commit('C'))
    files.letOn()
    for (const { exitCode, stderrText } of await Promise.all([first, third.over]))
      expect([exitCode, stderrText]).toEqual([0, ''])
    expect((await ws.shell('git log --format=%s', { cwd: '/r' })).stdoutText).toBe('C\nA\nbase\n')
  } finally {
    await ws.close()
    await theirs.close()
  }
})

it('waits for no other repository, nor for one at its path in another workspace', async () => {
  const { ws, files } = await heldRepo('git init -q -b main other')
  const { ws: theirs } = await heldRepo('')
  const commit = 'git commit -q --allow-empty -m B'
  try {
    files.gate = OBJECT
    const first = ws.shell('git commit -q --allow-empty -m A', { cwd: '/r' })
    await files.arrived
    expect((await ws.shell(commit, { cwd: '/r/other' })).exitCode).toBe(0)
    expect((await theirs.shell(commit, { cwd: '/r' })).exitCode).toBe(0)
    files.letOn()
    expect((await first).exitCode).toBe(0)
  } finally {
    await ws.close()
    await theirs.close()
  }
})
