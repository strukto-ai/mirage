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

import { pbkdf2, randomUUID, scrypt } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { PolicyDenied } from '../../src/policy/errors.ts'
import { type FileEntry, FileStat, FileType, PathSpec } from '../../src/types.ts'
import { mountedPath } from '../../src/utils/key_prefix.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { sweep } from './checks.ts'
import { type Line, shellLines, simulate } from './driver.ts'
import { Gate } from './gate.ts'

// A sweep is 64 runs, which a busy machine makes slow. A hang fails on the virtual clock instead.
vi.setConfig({ testTimeout: 30_000 })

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

/** Hands a file out in two parts, as a store that pages does. */
class PagedRAM extends RAMVFS {
  override async *read(path: PathSpec): AsyncIterable<Uint8Array> {
    const bytes = this.store.files.get(path.virtual) ?? new Uint8Array()
    yield await Promise.resolve(bytes.slice(0, 2))
    yield bytes.slice(2)
  }
}

/** Names the files that hold a text, and lists a folder at a time, as a remote store does. */
class IndexedRAM extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number = 8

  override supports(name: string): boolean {
    return name !== 'read_tree' && name !== 'walk_tree' && super.supports(name)
  }

  override searchFiles(
    scope: PathSpec,
    query: Parameters<RAMVFS['searchFiles']>[1],
  ): Promise<AsyncIterable<FileEntry> | null> {
    return Promise.resolve(query.texts.length > 0 ? this.holding(scope, query.texts) : null)
  }

  private async *holding(scope: PathSpec, texts: readonly string[]): AsyncIterable<FileEntry> {
    for (const [key, bytes] of this.store.files) {
      const held = new TextDecoder().decode(bytes)
      if (!texts.some((text) => held.includes(text))) continue
      const name = key.slice(key.lastIndexOf('/') + 1)
      const stat = new FileStat({ name, type: FileType.FILE, size: bytes.byteLength })
      yield await Promise.resolve({ path: mountedPath(scope, key), stat })
    }
  }
}

function indexed(first: string): IndexedRAM {
  const text = 'ada\n'
  return fill(new IndexedRAM(), {
    '/d/a/1.txt': first,
    '/d/b/1.txt': text,
    '/d/c/1.txt': 'nothing\n',
    '/d/e/1.txt': text,
    '/d/f/1.txt': text,
  })
}

/** One page that notes when it is closed and says how long it is. */
class NotedPage implements AsyncIterableIterator<Uint8Array> {
  closed = false
  readonly #page = ENC.encode('ada\n')

  size(): number {
    return this.#page.byteLength
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    return Promise.resolve({ done: false, value: this.#page })
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    this.closed = true
    return Promise.resolve({ done: true, value: undefined })
  }

  [Symbol.asyncIterator](): this {
    return this
  }
}

class NotedPageRAM extends RAMVFS {
  constructor(private readonly page: NotedPage) {
    super()
  }

  override read(): Promise<NotedPage> {
    return Promise.resolve(this.page)
  }
}

const MATCHES =
  '/d/a/1.txt:ada one\n/d/a/x/2.txt:ada two\n/d/b/3.txt:ada three\n/d/c/5.txt:ada five\n'

const ORDINARY: [string[], Line[]][] = [
  [['grep -r ada /d/a /d/b /d/c'], [[MATCHES, '', 0]]],
  [['rg ada /d/a /d/b /d/c'], [[MATCHES, '', 0]]],
  [['grep -rl ada /d | sort'], [['/d/a/1.txt\n/d/a/x/2.txt\n/d/b/3.txt\n/d/c/5.txt\n', '', 0]]],
  [['cat /d/a/1.txt /d/b/3.txt /d/c/5.txt'], [['ada one\nada three\nada five\n', '', 0]]],
  [
    ['cp -r /d/a /d/z', 'ls -R /d/z', 'cat /d/z/1.txt /d/z/x/2.txt'],
    [
      ['', '', 0],
      ['/d/z:\n1.txt\nx\n\n/d/z/x:\n2.txt\n', '', 0],
      ['ada one\nplain\nada two\n', '', 0],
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

  it.each(['grep -r', 'rg', 'grep -rm 1', 'rg -m 1'])(
    '%s over a store with an index',
    async (command) => {
      const search = shellLines(() => indexed('ada\n'), `${command} ada /d`)
      const { outcomes, faults } = await sweep(search)
      expect(faults).toEqual([])
      const found = ['a', 'b', 'e', 'f'].map((folder) => `/d/${folder}/1.txt:ada\n`).join('')
      expect(outcomes).toEqual([[[found, '', 0]]])
    },
  )

  it.each(['grep -rq', 'rg -q'])('%s, which ends at the first match', async (command) => {
    const { outcomes, faults } = await sweep(
      shellLines(() => indexed('ada\n'), `${command} ada /d`),
    )
    expect(faults).toEqual([])
    expect(outcomes).toEqual([[['', '', 0]]])
  })

  it('a search whose first file fills its output, with the walk already past it', async () => {
    const long = () => indexed('ada\n'.repeat(2100))
    const { outcomes, faults } = await sweep(shellLines(long, 'grep -r ada /d'))
    expect(faults).toEqual([])
    const [stdout, stderr] = outcomes[0]?.[0] ?? ['', '']
    expect(outcomes).toHaveLength(1)
    expect(stdout).toBe('/d/a/1.txt:ada\n'.repeat(2000))
    expect(stderr).toContain('output truncated')
  })

  it('cat over a store that streams its files', async () => {
    const paged = () => fill(new PagedRAM(), { '/d/1.txt': 'ada one\n', '/d/2.txt': 'ada two\n' })
    const { runs, outcomes, faults } = await sweep(shellLines(paged, 'cat /d/1.txt /d/2.txt'))
    expect(faults).toEqual([])
    expect(outcomes).toEqual([[['ada one\nada two\n', '', 0]]])
    const pulls = runs[0]?.answers.filter(({ op }) => op === 'read pull').map(({ path }) => path)
    expect(pulls?.sort()).toEqual(['/d/1.txt', '/d/2.txt'].flatMap((path) => [path, path, path]))
  })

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

  it('report a pull of a stream nobody waits for', async () => {
    const { runs, faults } = await sweep(async (gate) => {
      const store: RAMVFS = gate.around(new PagedRAM())
      const parts = (await store.read(one)) as AsyncIterable<unknown>
      void parts[Symbol.asyncIterator]().next()
    })
    expect(faults).toEqual([expect.stringContaining('something left behind: 32 of 32 seeds')])
    expect(runs[0]?.left.requests).toEqual(['read pull /d/a/1.txt'])
  })

  it('report a request a line leaves behind, though it ends during the next line', async () => {
    const { runs, faults } = await sweep(shellLines(tree, 'cat /d/a/1.txt &', 'wait'))
    expect(faults).toEqual([expect.stringContaining('something left behind: 32 of 32 seeds')])
    expect(runs[0]?.left).toEqual({
      byLines: ['stat /d/a/1.txt'],
      requests: [],
      laterRequests: [],
      timers: 0,
    })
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

  it('close a stream at once, though nothing was pulled or a pull is under way', async () => {
    const closing = (pulled: boolean) => async (gate: Gate) => {
      const page = new NotedPage()
      const parts = (await gate.around(new NotedPageRAM(page)).read())[Symbol.asyncIterator]()
      const pull = pulled ? parts.next() : undefined
      const asked = performance.now()
      await parts.return()
      const waited = performance.now() - asked
      await pull
      return { closed: page.closed, waited }
    }
    for (const pulled of [false, true]) {
      const { outcome } = await simulate(0, closing(pulled))
      expect(outcome).toEqual({ closed: true, waited: 0 })
    }
  })

  it('keep what a streamed answer offers besides its pulls', async () => {
    const { outcome, answers } = await simulate(0, async (gate) => {
      const page = await gate.around(new NotedPageRAM(new NotedPage())).read()
      return [page.size(), (await page.next()).done]
    })
    expect(outcome).toEqual([4, false])
    expect(answers.map(({ op }) => op)).toEqual(['read', 'read pull'])
  })

  it('refuse a scenario that reads the disk, name the kind of wait and still clean up', async () => {
    let closed = false
    const reads = simulate(0, async (gate, afterwards) => {
      afterwards(async () => {
        await gate.around(tree()).stat(one)
        closed = true
      })
      await readFile(import.meta.filename, 'utf8')
    })
    await expect(reads).rejects.toThrow(/^seed 0: Error: a real wait.*: FSREQ[A-Z]+\n/)
    expect(closed).toBe(true)
  })

  it.each([
    ['PBKDF2REQUEST', () => promisify(pbkdf2)('word', 'salt', 1, 8, 'sha256')],
    ['SCRYPTREQUEST', () => promisify(scrypt)('word', 'salt', 8)],
    ['UDPWRAP', () => Promise.resolve(createSocket('udp4').close())],
  ])('refuse %s', async (kind, wait) => {
    await expect(simulate(0, wait)).rejects.toThrow(`cannot order: ${kind}\n`)
  })

  it('allow random bytes, which are there at once', async () => {
    const { outcome } = await simulate(0, () => Promise.resolve(randomUUID().length))
    expect(outcome).toBe(36)
  })

  it('refuse a real wait that begins after the scenario ended, behind its own failure', async () => {
    const readLater = () => {
      setTimeout(() => void readFile(import.meta.filename, 'utf8'), 1)
    }
    const returned = simulate(0, () => {
      readLater()
      return Promise.resolve('done')
    })
    await expect(returned).rejects.toThrow('a real wait')
    const failed = simulate(0, () => {
      readLater()
      return Promise.reject(new Error('scenario failed'))
    })
    await expect(failed).rejects.toThrow('scenario failed')
  })

  it('name a module loaded on first use as a reason to be stuck', async () => {
    const loads = simulate(0, () => import('../fixtures/never_loads.ts'))
    await expect(loads).rejects.toThrow('a module loaded on first use')
  })

  it('refuse nothing that runs outside the scenario', async () => {
    const running = simulate(0, () => Promise.resolve('done'))
    const outside = readFile(import.meta.filename, 'utf8')
    await expect(running).resolves.toMatchObject({ outcome: 'done' })
    await outside
  })

  it('run every cleanup of a failed scenario and report the first failure', async () => {
    const closed: string[] = []
    const failed = simulate(7, async (gate, afterwards) => {
      afterwards(() => {
        throw new Error('cleanup failed at once')
      })
      afterwards(() => Promise.reject(new Error('cleanup failed')))
      afterwards(async () => {
        await gate.around(tree()).stat(one)
        closed.push('second')
      })
      await gate.around(tree()).stat(two)
      throw new Error('scenario failed')
    })
    await expect(failed).rejects.toThrow('seed 7: Error: scenario failed')
    expect(closed).toEqual(['second'])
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
