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

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { SessionProfile } from '../../../../policy/profile.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { ensureDir } from './io.ts'

const DEC = new TextDecoder()
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Ada',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
}

const SEALED: Record<string, SessionProfile> = {
  sealed: SessionProfile({
    commands: { '*': { decision: 'deny', reason: 'sealed', paths: ['/repo/a.txt'] } },
  }),
}

let tmp: string
let repoPath: string
let ws: Workspace

function walk(root: string, base = root): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root)) {
    const full = join(root, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

function native(args: readonly string[]): [number, string, string] {
  const done = spawnSync('git', args, { cwd: repoPath, env: ENV, encoding: 'utf8' })
  return [done.status ?? -1, done.stdout, done.stderr]
}

async function run(line: string): Promise<[number, string, string]> {
  const result = await ws.shell(`git -C /repo ${line}`)
  return [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]
}

async function mounted(profiles: Record<string, SessionProfile> = {}): Promise<Workspace> {
  const workspace = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE, profiles })
  for (const rel of walk(repoPath)) {
    const target = `/repo/${rel}`
    await ensureDir(workspace.vfs, PathSpec.fromStrPath(target).parent)
    await workspace.dispatch('write', target, [new Uint8Array(readFileSync(join(repoPath, rel)))])
  }
  workspace.registerCli('git', GIT)
  return workspace
}

function commit(name: string, text: string, message: string): void {
  writeFileSync(join(repoPath, name), text)
  native(['add', name])
  native(['commit', '-q', '-m', message])
}

function history(): void {
  repoPath = mkdtempSync(join(tmp, 'repo-'))
  native(['init', '-q', '-b', 'main'])
  commit('a.txt', 'one\n', 'first')
  commit('b.txt', 'two\n', 'second')
  commit('a.txt', 'one changed\n', 'third')
}

function conflicted(): void {
  history()
  native(['checkout', '-q', '-b', 'side', 'HEAD~1'])
  commit('a.txt', 'one side\n', 'side')
  native(['checkout', '-q', 'main'])
  native(['merge', '-q', 'side'])
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mirage-git-'))
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('trees that swap a file for a directory beside an untouched subtree', () => {
  beforeAll(async () => {
    repoPath = mkdtempSync(join(tmp, 'repo-'))
    native(['init', '-q', '-b', 'main'])
    mkdirSync(join(repoPath, 'deep', 'x'), { recursive: true })
    writeFileSync(join(repoPath, 'deep', 'x', 'y.txt'), 'kept\n')
    commit('a', 'a file\n', 'first')
    commit('m.txt', 'mode\n', 'second')
    rmSync(join(repoPath, 'a'))
    mkdirSync(join(repoPath, 'a'))
    writeFileSync(join(repoPath, 'a', 'b.txt'), 'now a directory\n')
    chmodSync(join(repoPath, 'm.txt'), 0o755)
    native(['add', '-A'])
    native(['commit', '-q', '-m', 'third'])
    ws = await mounted()
  })

  it.each([
    'diff --name-status HEAD~1 HEAD',
    'diff -R -z --name-status HEAD~1 HEAD',
    'diff --name-status --name-only HEAD~1 HEAD',
    'diff --name-only -s -p HEAD~1 HEAD',
    'diff --patch-with-stat --stat-width=36 -R HEAD~1 HEAD',
    'diff --patch-with-raw -U0 HEAD~1 HEAD',
    'diff -U HEAD~1 HEAD m.txt',
    'diff --raw HEAD~1 HEAD',
    'diff --stat HEAD~2 HEAD',
    'diff -p HEAD HEAD~1',
    'diff --name-only HEAD~1 HEAD -- a',
    'show --format= --name-status HEAD',
    'show --format= --stat HEAD~1',
    'diff-tree -r --name-status HEAD',
    'diff-tree -r -R --name-status HEAD~1 HEAD',
    'diff-tree -R --quiet --diff-filter=A HEAD~1 HEAD -- m.txt',
    'diff-tree -r --root --name-only HEAD~2',
    'log --format=%s --name-status',
  ])('matches git: %s', async (command) => {
    expect(await run(command)).toEqual(native(command.split(' ')))
  })
})

describe('a commit changing only whitespace', () => {
  beforeAll(async () => {
    history()
    commit('a.txt', 'one  changed \r\n', 'spacing')
    ws = await mounted()
  })

  it.each([
    'diff -b --exit-code HEAD~1 HEAD',
    'diff -w --quiet --name-only HEAD~1 HEAD',
    'diff --ignore-space-at-eol --numstat HEAD~1 HEAD',
    'diff-tree -r -w --quiet HEAD~1 HEAD',
    'diff-tree -r -w -p --exit-code HEAD',
    'show -w --format= --numstat HEAD',
    'log -1 -b --format= --stat',
    'log -1 --ignore-cr-at-eol --format= --numstat',
  ])('matches git: %s', async (command) => {
    expect(await run(command)).toEqual(native(command.split(' ')))
  })

  // Git 2.50.1 still lists whitespace-only changes in these modes. Git 2.56 omits them.
  it('keeps the raw row but uses the empty stat for the exit code', async () => {
    expect(await run('diff -w --raw --stat --exit-code HEAD~1 HEAD')).toEqual(
      native(['diff', '--raw', 'HEAD~1', 'HEAD']),
    )
  })

  it.each([
    ['diff -w --name-status --exit-code HEAD~1 HEAD', 'M\ta.txt\n'],
    ['diff-tree -r -w --no-commit-id --name-only --exit-code HEAD', 'a.txt\n'],
  ])('reports named changes with exit 1: %s', async (command, names) => {
    expect(await run(command)).toEqual([1, names, ''])
  })
})

describe('a merge stopped on a conflict', () => {
  beforeAll(async () => {
    conflicted()
    ws = await mounted()
  })

  it.each([
    'diff-files',
    'diff-files -R',
    'diff -R --raw',
    'diff-files --name-status',
    'diff-files --stat',
    'diff-files --numstat',
    'diff-files -p',
  ])('matches git: %s', async (command) => {
    expect(await run(command)).toEqual(native(command.split(' ')))
  })
})

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  'matches a modify/delete conflict with local deletion %s and edit %s',
  async (deletedHere, edited) => {
    history()
    native(['checkout', '-q', '-b', 'drop', 'HEAD~1'])
    native(['rm', '-q', 'a.txt'])
    native(['commit', '-q', '-m', 'drop'])
    if (!deletedHere) native(['checkout', '-q', 'main'])
    expect(native(['merge', '-q', deletedHere ? 'main' : 'drop'])[0]).toBe(1)
    if (edited) writeFileSync(join(repoPath, 'a.txt'), 'one changed\nadded \n')
    ws = await mounted()
    for (const line of ['diff', 'diff-files -p', 'diff --check', 'diff --check --exit-code']) {
      expect(await run(line)).toEqual(native(line.split(' ')))
    }
    await ws.close()
  },
)

it('ignores spacing in combined hunks before and after committing a resolution', async () => {
  conflicted()
  writeFileSync(join(repoPath, 'a.txt'), 'one  changed \n')
  ws = await mounted()
  expect(await run('diff-files -p -w')).toEqual(native(['diff-files', '-p', '-w']))
  await ws.close()
  native(['add', 'a.txt'])
  native(['commit', '-q', '-m', 'merge'])
  ws = await mounted()
  for (const line of ['show --format= --cc -w HEAD', 'show --format= -c -b HEAD']) {
    expect(await run(line)).toEqual(native(line.split(' ')))
  }
  await ws.close()
})

describe('a merge that resolved a conflict', () => {
  beforeAll(async () => {
    conflicted()
    commit('a.txt', 'resolved\n', 'merge')
    ws = await mounted()
  })

  it.each([
    'diff-tree -c HEAD',
    'diff-tree --cc HEAD',
    'diff-tree -c --full-index HEAD',
    'diff-tree -c --diff-filter=M HEAD',
    'diff-tree -c --diff-filter=A HEAD',
    'diff-tree -c --diff-filter=m HEAD',
    'show --format= --cc --no-prefix HEAD',
    'show --format= --cc --full-index HEAD',
  ])('matches git: %s', async (command) => {
    expect(await run(command)).toEqual(native(command.split(' ')))
  })
})

describe('a conflict whose file is gone', () => {
  beforeAll(async () => {
    conflicted()
    rmSync(join(repoPath, 'a.txt'))
    ws = await mounted(SEALED)
    ws.createSession('sealed', { profile: 'sealed' })
  })

  it('keeps its saved stages behind the rules', async () => {
    const result = await ws.shell('git -C /repo diff-files -p', { sessionId: 'sealed' })
    expect([result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]).toEqual([
      1,
      '',
      'git diff-files: /repo/a.txt: Permission denied\n',
    ])
  })
})

describe.each([
  ['stopped on a conflict', conflicted],
  ['with a clean index', history],
])('a file holding the bytes of a denied path, %s', (_name, build) => {
  beforeAll(async () => {
    build()
    writeFileSync(join(repoPath, 'b.txt'), 'one changed\n')
    ws = await mounted(SEALED)
    ws.createSession('sealed', { profile: 'sealed' })
  })

  it.each(['diff-files -p -- b.txt', 'diff -- b.txt', 'diff-index -p HEAD -- b.txt'])(
    'still shows: %s',
    async (command) => {
      const result = await ws.shell(`git -C /repo ${command}`, { sessionId: 'sealed' })
      expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([0, ''])
      expect(DEC.decode(result.stdout)).toContain('+one changed\n')
    },
  )
})

const SUBMODULE = [
  'git init -q -b main sub',
  'echo 1 > sub/f',
  'git -C sub add f',
  'git -C sub commit -qm one',
  'git init -q -b main .',
  'git -c advice.addEmbeddedRepo=false add sub 2> /dev/null',
  'git commit -qm base',
].join(' && ')

it.each([
  'echo new > sub/new',
  'echo 2 > sub/f',
  'echo 2 > sub/f && git -C sub commit -qam two',
  'rm -r sub && echo file > sub',
])('leaves a submodule out as git does after %s', async (change) => {
  repoPath = mkdtempSync(join(tmp, 'sub-'))
  spawnSync('bash', ['-c', `${SUBMODULE} && ${change}`], { cwd: repoPath, env: ENV })
  ws = await mounted()
  try {
    for (const line of [
      'diff',
      'diff --name-only --ignore-submodules',
      'diff --name-only --ignore-submodules=dirty',
      'diff --name-only --ignore-submodules=untracked',
      'diff --name-only --ignore-submodules=none',
      'diff --ignore-submodules=all --ignore-submodules=none --stat',
      'diff-files --name-only',
      'status --short',
      'status --short --ignore-submodules',
      'status --short --ignore-submodules=dirty',
      'status --short --ignore-submodules=untracked',
    ])
      expect([line, ...(await run(line))]).toEqual([line, ...native(line.split(' '))])
  } finally {
    await ws.close()
  }
})
