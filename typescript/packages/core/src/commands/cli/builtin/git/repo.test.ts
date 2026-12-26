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
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GITLINK_MODE } from './constants.ts'
import { GIT } from './index.ts'
import { filePatch } from './patch.ts'
import { Abbreviator, addShallow, openRepo, readConfig, uniqueWidth } from './repo.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'

const DEC = new TextDecoder()

function native(root: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { encoding: 'utf8', stdio: 'pipe' },
  )
}

async function load(ws: Workspace, root: string, relative = ''): Promise<void> {
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await ws.shell(`mkdir -p /repo/${name}`)
      await load(ws, root, name)
    } else await ws.dispatch('write', `/repo/${name}`, [readFileSync(join(root, name))])
  }
}

it('preserves repeated config values before command-line overrides', async () => {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const top = PathSpec.fromStrPath('/repo')
    const gitdir = top.join('.git')
    await ws.shell('mkdir /repo/.git')
    const text = '[VersionSort]\n\tsuffix = -rc\n\tsuffix = -pre\n'
    await ws.dispatch('write', '/repo/.git/config', [new TextEncoder().encode(text)])
    const cfg = await readConfig(ws.vfs, {
      gitdir,
      commondir: gitdir,
      worktree: top,
      mountRoot: top,
      overrides: [
        ['versionsort.suffix', '-test'],
        ['diff.noprefix', null],
      ],
    })
    expect(cfg.get('versionsort.suffix')).toEqual(['-rc', '-pre', '-test'])
    expect(cfg.get('diff.noprefix')).toEqual(['true'])
  } finally {
    await ws.close()
  }
})

it('reads a shallow commit parentless and keeps its raw parent line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-shallow-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    native(root, ['init', '-q', '-b', 'main'])
    for (const subject of ['first', 'second', 'third'])
      native(root, ['commit', '-q', '--allow-empty', '-m', subject])
    const second = native(root, ['rev-parse', 'HEAD~1']).trim()
    await load(ws, root)
    await ws.dispatch('write', '/repo/.git/shallow', [new TextEncoder().encode(`${second}\n`)])
    const log = await ws.shell('git -C /repo log --format=%s/%P/%D')
    expect(log.exitCode).toBe(0)
    const rows = DEC.decode(log.stdout).trimEnd().split('\n')
    expect(rows).toHaveLength(2)
    expect(rows[1]).toBe('second//grafted')
    const raw = await ws.shell(`git -C /repo cat-file -p ${second}`)
    expect(DEC.decode(raw.stdout)).toContain('\nparent ')
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps every cut when two shallow updates run side by side', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-shallow-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    native(root, ['init', '-q', '-b', 'main'])
    native(root, ['commit', '-q', '--allow-empty', '-m', 'first'])
    await load(ws, root)
    const top = PathSpec.fromStrPath('/repo')
    const gitdir = top.join('.git')
    const repo = await openRepo(ws.vfs, {
      gitdir,
      commondir: gitdir,
      worktree: top,
      mountRoot: top,
    })
    const [first, second] = ['1'.repeat(40), '2'.repeat(40)]
    await Promise.all([addShallow(repo, [first]), addShallow(repo, [second])])
    const shallow = await ws.dispatch('read', '/repo/.git/shallow')
    expect(DEC.decode(shallow as Uint8Array)).toBe(`${first}\n${second}\n`)
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('holds up no other repository behind a stalled shallow update', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-shallow-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    native(root, ['init', '-q', '-b', 'main'])
    native(root, ['commit', '-q', '--allow-empty', '-m', 'first'])
    await load(ws, root)
    const top = PathSpec.fromStrPath('/repo')
    const gitdir = top.join('.git')
    const repo = await openRepo(ws.vfs, {
      gitdir,
      commondir: gitdir,
      worktree: top,
      mountRoot: top,
    })
    const elsewhere = PathSpec.fromStrPath('/elsewhere/.git')
    const stalled = {
      ...repo,
      vfs: { read: () => new Promise<never>(() => undefined) } as unknown as typeof repo.vfs,
      location: { ...repo.location, commondir: elsewhere },
    }
    void addShallow(stalled, ['1'.repeat(40)])
    await addShallow(repo, ['2'.repeat(40)])
    const shallow = await ws.dispatch('read', '/repo/.git/shallow')
    expect(DEC.decode(shallow as Uint8Array)).toBe(`${'2'.repeat(40)}\n`)
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('answers branch -d in a shallow repository without reading past the cut', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-shallow-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    native(root, ['init', '-q', '-b', 'main'])
    for (const subject of ['first', 'second', 'third'])
      native(root, ['commit', '-q', '--allow-empty', '-m', subject])
    native(root, ['checkout', '-q', '-b', 'side', 'HEAD~1'])
    native(root, ['commit', '-q', '--allow-empty', '-m', 'side'])
    native(root, ['checkout', '-q', 'main'])
    const second = native(root, ['rev-parse', 'HEAD~1']).trim()
    const first = native(root, ['rev-parse', 'HEAD~2']).trim()
    rmSync(join(root, '.git', 'objects', first.slice(0, 2), first.slice(2)))
    await load(ws, root)
    await ws.dispatch('write', '/repo/.git/shallow', [new TextEncoder().encode(`${second}\n`)])
    const refused = await ws.shell('git -C /repo branch -d side')
    expect(DEC.decode(refused.stderr)).toContain("error: the branch 'side' is not fully merged")
    expect(refused.exitCode).toBe(1)
    native(root, ['branch', 'merged', 'HEAD~1'])
    await ws.dispatch('write', '/repo/.git/refs/heads/merged', [
      new TextEncoder().encode(`${second}\n`),
    ])
    const deleted = await ws.shell('git -C /repo branch -d merged')
    expect(deleted.exitCode).toBe(0)
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

const A1 = `d04348a1${'0'.repeat(32)}`
const A2 = `d04348a2${'0'.repeat(32)}`
const FAR = `d0ffff${'0'.repeat(34)}`

it.each([
  [A1, 7, 8],
  [A2, 4, 8],
  [FAR, 4, 4],
  [`d04348a3${'0'.repeat(32)}`, 4, 8],
  [A1, 12, 12],
  [A1, 40, 40],
])('grows %s from %i past the neighbours it shares', (oid, width, expected) => {
  expect(uniqueWidth(oid, width, [A1, A2, FAR].sort(compareCodePoints))).toBe(expected)
})

it('keeps the width of an id alone in its bucket', () => {
  expect(uniqueWidth(A1, 4, [])).toBe(4)
})

// Two blobs whose ids share their first seven digits (51d2738), which git
// prints with eight wherever it abbreviates them.
const CLASHING = ['4827\n', '11742\n']

it.each([
  'diff --raw HEAD~1 HEAD',
  'diff HEAD~1 HEAD',
  'diff --raw --abbrev=4 HEAD~1 HEAD',
  'show --format=%h --raw HEAD',
  'ls-files -s --abbrev',
])('lengthens ids that share a prefix as git does: %s', async (command) => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-abbrev-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    native(root, ['init', '-q', '-b', 'main'])
    native(root, ['commit', '-q', '--allow-empty', '-m', 'first'])
    CLASHING.forEach((text, index) => {
      writeFileSync(join(root, `f${String(index)}`), text)
    })
    native(root, ['add', '.'])
    native(root, ['commit', '-q', '-m', 'second'])
    await load(ws, root)
    const run = await ws.shell(`git -C /repo ${command}`)
    expect(DEC.decode(run.stdout)).toBe(native(root, command.split(' ')))
    expect(DEC.decode(run.stdout)).toContain('51d2738')
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('cuts only ids it learned, and the null id and a whole id without reading', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-abbrev-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    native(root, ['init', '-q', '-b', 'main'])
    native(root, ['commit', '-q', '--allow-empty', '-m', 'first'])
    const head = native(root, ['rev-parse', 'HEAD']).trim()
    await load(ws, root)
    const top = PathSpec.fromStrPath('/repo')
    const repo = await openRepo(ws.vfs, {
      gitdir: top.join('.git'),
      commondir: top.join('.git'),
      worktree: top,
      mountRoot: top,
    })
    const ids = new Abbreviator(repo)
    expect(ids.cut('0'.repeat(40), 7)).toBe('0000000')
    expect(ids.cut(head, 40)).toBe(head)
    expect(() => ids.cut(head, 7)).toThrow(/before learning/)
    await ids.learn([head])
    expect(ids.cut(head, 7)).toBe(head.slice(0, 7))
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// A submodule whose commit id clashes, with changes of its own: the index line
// lengthens the commit's id as git does, without the `-dirty` the work tree adds.
it('lengthens a dirty gitlink id without its suffix', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-abbrev-'))
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    native(root, ['init', '-q', '-b', 'main'])
    CLASHING.forEach((text, index) => {
      writeFileSync(join(root, `f${String(index)}`), text)
    })
    native(root, ['add', '.'])
    native(root, ['commit', '-q', '-m', 'clashing'])
    const first = native(root, ['hash-object', 'f0']).trim()
    const second = native(root, ['hash-object', 'f1']).trim()
    await load(ws, root)
    const top = PathSpec.fromStrPath('/repo')
    const repo = await openRepo(ws.vfs, {
      gitdir: top.join('.git'),
      commondir: top.join('.git'),
      worktree: top,
      mountRoot: top,
    })
    const patch = await filePatch(
      repo,
      new Abbreviator(repo),
      'sub',
      'sub',
      { mode: GITLINK_MODE, oid: first },
      { mode: GITLINK_MODE, oid: `${second}-dirty` },
      null,
      7,
    )
    expect(patch).toContain(`index ${first.slice(0, 8)}..${second.slice(0, 8)} 160000\n`)
    expect(patch).toContain(`+Subproject commit ${second}-dirty\n`)
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})
