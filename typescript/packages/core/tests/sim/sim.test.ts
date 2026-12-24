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

import { describe, expect, it } from 'vitest'
import { PolicyDenied } from '../../src/policy/errors.ts'
import { PathSpec } from '../../src/types.ts'
import { mountedPath } from '../../src/utils/key_prefix.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { sweep } from './checks.ts'
import { type Line, shellLines, simulate } from './driver.ts'
import { Gate } from './gate.ts'

const ENC = new TextEncoder()

function fill<V extends RAMVFS>(vfs: V, files: Record<string, string>): V {
  for (const [path, text] of Object.entries(files)) {
    const names = path.split('/').slice(1, -1)
    names.forEach((_, i) => vfs.store.dirs.add(`/${names.slice(0, i + 1).join('/')}`))
    vfs.store.files.set(path, ENC.encode(text))
  }
  return vfs
}

function tree(): RAMVFS {
  return fill(new RAMVFS(), {
    '/d/a/1.txt': 'ada one\n',
    '/d/a/x/2.txt': 'plain\nada two\n',
    '/d/b/3.txt': 'ada three\n',
    '/d/b/4.txt': 'nothing\n',
    '/d/c/5.txt': 'ada five\n',
  })
}

/** A rule denies the search of `/d/a`, the index fails for `/d/b` and answers for `/d/c`. */
class MixedIndexRAM extends RAMVFS {
  override filesContaining(scope: PathSpec): Promise<PathSpec[]> {
    if (scope.virtual === '/d/a') throw new PolicyDenied('Permission denied', scope.virtual)
    if (scope.virtual === '/d/b') throw new Error('index went away')
    return Promise.resolve([mountedPath(scope, '/d/c/1.txt')])
  }
}

function mixedIndex(): MixedIndexRAM {
  const text = 'ada\n'
  return fill(new MixedIndexRAM(), { '/d/a/1.txt': text, '/d/b/1.txt': text, '/d/c/1.txt': text })
}

const MATCHES =
  '/d/a/1.txt:ada one\n/d/a/x/2.txt:ada two\n/d/b/3.txt:ada three\n/d/c/5.txt:ada five\n'

const ORDINARY: [string[], Line[]][] = [
  [['grep -r ada /d/a /d/b /d/c'], [[MATCHES, '', 0]]],
  [['rg ada /d/a /d/b /d/c'], [[MATCHES, '', 0]]],
  [['grep -rl ada /d | sort'], [['/d/a/1.txt\n/d/a/x/2.txt\n/d/b/3.txt\n/d/c/5.txt\n', '', 0]]],
  [['cat /d/a/1.txt /d/b/3.txt /d/c/5.txt'], [['ada one\nada three\nada five\n', '', 0]]],
  [
    ['cp -r /d/a /d/z', 'ls -R /d/z'],
    [
      ['', '', 0],
      ['/d/z:\n1.txt\nx\n\n/d/z/x:\n2.txt\n', '', 0],
    ],
  ],
  [['echo one > /d/n.txt; echo two >> /d/n.txt; cat /d/n.txt'], [['one\ntwo\n', '', 0]]],
  [
    ['grep -r ada /d/a > /d/out.txt & wait; cat /d/out.txt'],
    [['/d/a/1.txt:ada one\n/d/a/x/2.txt:ada two\n', '', 0]],
  ],
]

describe('shell lines, whatever the order of answers', () => {
  it.each(ORDINARY)('%j', async (lines, expected) => {
    const { outcomes, faults } = await sweep(shellLines(tree, ...lines))
    expect(faults).toEqual([])
    expect(outcomes).toEqual([expected])
  })

  it.each(['grep -r', 'rg'])(
    '%s over a denied folder, a failing one and one that answers',
    async (command) => {
      const { outcomes, faults } = await sweep(
        shellLines(mixedIndex, `${command} ada /d/a /d/b /d/c`),
      )
      expect(faults).toEqual([])
      const failure = `${command.split(' ')[0] ?? ''}: /d/b: index went away\n`
      expect(outcomes).toEqual([[['/d/a/1.txt:ada\n/d/c/1.txt:ada\n', failure, 2]]])
    },
  )

  it('prints two background jobs in the order they finish', async () => {
    const jobs = shellLines(tree, 'cat /d/a/1.txt & cat /d/b/3.txt & wait')
    const { outcomes, faults } = await sweep(jobs, { orderMatters: true })
    expect(faults).toEqual([])
    expect(outcomes).toHaveLength(2)
    expect(outcomes).toContainEqual([['ada one\nada three\n', '', 0]])
    expect(outcomes).toContainEqual([['ada three\nada one\n', '', 0]])
  })
})

describe('the checks', () => {
  const [one, two] = ['/d/a/1.txt', '/d/b/3.txt'].map((path) => PathSpec.fromStrPath(path)) as [
    PathSpec,
    PathSpec,
  ]

  it('report a request nobody waits for', async () => {
    const { faults } = await sweep((gate) => {
      void gate.around(tree()).stat(one)
      return Promise.resolve('done')
    })
    expect(faults).toEqual([expect.stringContaining('something left behind: 32 of 32 seeds')])
  })

  it('report a request a line leaves behind, though it ends during the next line', async () => {
    const { runs, faults } = await sweep(shellLines(tree, 'cat /d/a/1.txt &', 'wait'))
    expect(faults).toEqual([expect.stringContaining('something left behind: 32 of 32 seeds')])
    expect(runs[0]?.left).toEqual({ byLines: 1, requests: 0, laterRequests: 0, timers: 0 })
  })

  it('report a timer nobody waits for, but not one already due', async () => {
    const leaveTimer = (ms: number) => () => {
      setTimeout(() => undefined, ms)
      return Promise.resolve('done')
    }
    const { faults } = await sweep(leaveTimer(1))
    expect(faults).toEqual([expect.stringContaining('something left behind: 32 of 32 seeds')])
    const due = await sweep(leaveTimer(0))
    expect(due.faults).toEqual([])
    expect(due.runs[0]?.dueTimers).toBe(1)
  })

  it('report an outcome that depends on which answer comes first', async () => {
    const { faults } = await sweep(async (gate) => {
      const store = gate.around(tree())
      const order: string[] = []
      const ask = (path: PathSpec) => store.stat(path).then(() => order.push(path.virtual))
      await Promise.all([ask(one), ask(two)])
      return order
    })
    expect(faults).toEqual([expect.stringContaining('more than one outcome')])
  })

  it('report a seed that does not repeat', async () => {
    let runs = 0
    const { faults } = await sweep(() => Promise.resolve((runs += 1)), { orderMatters: true })
    expect(faults).toEqual([expect.stringContaining('same seed, another run: 32 of 32 seeds')])
  })

  it('report a deadlock with its seed and give the real clock back', async () => {
    const real = setTimeout
    const stuck = simulate(7, async (gate) => {
      await gate.around(tree()).stat(one)
      await new Promise(() => undefined)
    })
    await expect(stuck).rejects.toThrow(/^seed 7: Error: deadlock.*\n.* stat \/d\/a\/1\.txt$/)
    expect(setTimeout).toBe(real)
  })
})

it('leaves what a store says about its own methods unchanged', () => {
  const store = tree()
  const gated = new Gate(0).around(store)
  expect(gated.supports('files_containing')).toBe(false)
  expect(gated.supports('read_tree')).toBe(true)
  expect(gated.listingStatVersion()).toBe(store.listingStatVersion())
  expect(Reflect.get(gated, 'loadState')).toBe(Reflect.get(store, 'loadState'))
  expect(gated.commands()).toBe(store.commands())
  expect(Reflect.get(gated, 'stat')).toBe(Reflect.get(gated, 'stat'))
})
