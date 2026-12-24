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

import { afterEach, describe, expect, it, vi } from 'vitest'

import { type FileEntry, FileStat, FileType, MountMode, type PathSpec } from '../../../types.ts'
import { mountedPath } from '../../../utils/key_prefix.ts'
import { compareComponents } from '../../../utils/sort.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { Handed } from '../../../vfs/types.ts'
import { type FileBatch, SearchCursor } from '../../../workspace/dispatcher/search_batch.ts'
import { Mount } from '../../../workspace/mount/spec.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type * as LookAhead from '../look_ahead.ts'
import type { NextReads } from '../look_ahead.ts'
import { ReadAhead } from './files.ts'

const known = vi.hoisted(() => ({ readsAhead: true, ended: (): void => undefined }))
vi.mock('../look_ahead.ts', async (load) => {
  const { lookAhead } = await load<typeof LookAhead>()
  const heard = (next: NextReads | null): NextReads | null =>
    next && {
      ...next,
      ended: () => {
        next.ended()
        known.ended()
      },
    }
  return {
    lookAhead: ((walk, next, ...rest) =>
      lookAhead(walk, known.readsAhead ? heard(next) : null, ...rest)) as typeof lookAhead,
  }
})

// Eleven rows a page, so a few files span many pages of an index's answer.
vi.mock('../../../workspace/planner/constants.ts', async (original) => ({
  ...(await original<object>()),
  WALK_ROWS: 11,
}))

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const FILES = 150

/** An index that hands over small pages and leaves most files to their own read. */
class PagedStore extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number = 8
  override readonly searchCoversTree = true
  override readonly searchInWalkOrder = true
  override readonly cachesReads: boolean = false
  readonly reads: string[] = []
  running = 0
  peak = 0
  onRead: ((name: string) => void) | undefined

  /** The row the index fails at, -1 for none. */
  failsAt = -1

  constructor(
    readonly inline = 0,
    each = 7,
  ) {
    super()
    for (let i = 0; i < FILES; i++) {
      const folder = `/d${String(Math.floor(i / each)).padStart(2, '0')}`
      this.store.dirs.add(folder)
      const text = i % 5 === 4 ? 'nothing\n' : `needle ${String(i)}\n`
      this.store.files.set(`${folder}/f${String(i).padStart(3, '0')}`, ENC.encode(text))
    }
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<Uint8Array> {
    this.reads.push(path.vfsPath)
    this.running += 1
    this.peak = Math.max(this.peak, this.running)
    try {
      this.onRead?.(path.vfsPath)
      await new Promise((resolve) => setImmediate(resolve))
      return (await super.read(path, handed, offset, size)) as Uint8Array
    } finally {
      this.running -= 1
    }
  }

  override async *searchFiles(scope: PathSpec): AsyncIterable<FileEntry> {
    let at = 0
    const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
    for (const [key, data] of [...this.store.files].sort(([a], [b]) => compareComponents(a, b))) {
      if (!key.startsWith(below)) continue
      if (at === this.failsAt) throw new Error('index went away')
      const stat = new FileStat({
        name: key.slice(key.lastIndexOf('/') + 1),
        type: FileType.FILE,
        size: data.byteLength,
      })
      const held = this.inline > 0 && at % this.inline === 0
      at += 1
      yield await Promise.resolve({
        path: mountedPath(scope, key),
        stat,
        ...(held ? { content: data } : {}),
      })
    }
  }
}

/** Notes the page of each file named, and of each file the command reaches. */
class PageWatch {
  private readonly order = new Map<FileBatch, number>()
  private reached = 0
  span = 1

  constructor() {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const { batchFor } = SearchCursor.prototype
    const numbered = (batch: FileBatch): number => {
      const seen = this.order.get(batch)
      if (seen !== undefined) return seen
      const page = this.order.size
      this.order.set(batch, page)
      const { read } = batch
      vi.spyOn(batch, 'read').mockImplementation((...args) => {
        this.reached = page
        return read(...args)
      })
      return page
    }
    const named = (batch: FileBatch): void =>
      void (this.span = Math.max(this.span, numbered(batch) - this.reached + 1))
    vi.spyOn(SearchCursor.prototype, 'batchFor').mockImplementation(function (
      this: SearchCursor,
      path,
    ) {
      const batch = batchFor.call(this, path)
      if (batch !== null) named(batch)
      return batch
    })
  }

  get pages(): number {
    return this.order.size
  }
}

async function shell(
  store: PagedStore,
  line: string,
  before?: (ws: Workspace) => void,
): Promise<[string, string, number]> {
  const ws = new Workspace({ '/m': new Mount(store, { mode: MountMode.WRITE }) }, {})
  try {
    before?.(ws)
    const out = await ws.shell(line)
    for (let i = 0; i < 100 && store.running > 0; i++)
      await new Promise((resolve) => setImmediate(resolve))
    expect(store.running).toBe(0)
    return [DEC.decode(out.stdout), DEC.decode(out.stderr), out.exitCode]
  } finally {
    await ws.close()
  }
}

/** What a line answers one file at a time, and the store it read. */
async function oneByOne(
  make: () => PagedStore,
  line: string,
): Promise<[[string, string, number], PagedStore]> {
  const store = make()
  known.readsAhead = false
  try {
    return [await shell(store, line), store]
  } finally {
    known.readsAhead = true
  }
}

describe('files named across the pages of a search', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    'rg -l needle /m',
    'rg -n needle /m',
    'rg -c needle /m',
    'rg -l --sort path needle /m',
    'rg -l -g "*[02468]" needle /m',
    'grep -rl needle /m',
    'grep -rn needle /m',
  ])('are read together, at most two pages held: %s', async (line) => {
    for (const inline of [0, 3]) {
      const make = (): PagedStore => new PagedStore(inline)
      const [expected, serial] = await oneByOne(make, line)
      const watch = new PageWatch()
      const store = make()
      expect(await shell(store, line)).toEqual(expected)
      expect([...store.reads].sort()).toEqual([...serial.reads].sort())
      expect(serial.peak).toBe(1)
      expect(store.peak).toBeGreaterThan(1)
      expect(watch.pages).toBeGreaterThan(10)
      expect(watch.span).toBe(2)
      vi.restoreAllMocks()
    }
  })

  it.each(['rg -n -g f000 needle /m', 'grep -rn --include=f000 needle /m'])(
    'are no more pages once the command has ended: %s',
    async (line) => {
      const store = new PagedStore()
      // The one file the filter leaves in fills the output.
      store.store.files.set('/d00/f000', ENC.encode('needle\n'.repeat(3000)))
      const rows = store.searchFiles.bind(store)
      let sent = 0
      let atEnd = -1
      const ended = new Promise<void>((resolve) => {
        known.ended = () => {
          atEnd = sent
          resolve()
        }
      })
      store.searchFiles = async function* (scope) {
        for await (const row of rows(scope)) {
          sent += 1
          if (sent === 30) await ended
          yield row
        }
      }
      try {
        await shell(store, line)
      } finally {
        known.ended = () => undefined
      }
      // The page it was on, of eleven files, is all that still comes.
      expect(sent).toBeLessThanOrEqual(atEnd + 11)
    },
  )

  // Seven files a folder make one page, and forty make four.
  it.each([
    [7, 'rg -l needle /m/d00 /m/d01 /m/d02 /m/d03'],
    [7, 'grep -rn needle /m/d00 /m/d01 /m/d02 /m/d03'],
    [7, 'rg -c needle /m/d02 /m/d00/f003 /m/d00 /m/d01'],
    [7, 'grep -rl needle /m/d02/f015 /m/d02 /m/d01'],
    [7, 'rg -l needle /m/d00 /m/d00 /m/d01'],
    [7, 'rg -l needle /m/d00 /m/d01 /m/d00'],
    [7, 'rg -l --sort path needle /m/d01 /m/d00 /m/d02'],
    [40, 'rg -l needle /m/d00 /m/d01 /m/d02 /m/d03'],
    [40, 'grep -rl needle /m/d00 /m/d01 /m/d02 /m/d03'],
    [40, 'rg -n needle /m/d02 /m/d00 /m/d01'],
  ])('of several folders, %i files each, are read together: %s', async (each, line) => {
    for (const inline of [0, 3]) {
      const make = (): PagedStore => new PagedStore(inline, each)
      const [expected, serial] = await oneByOne(make, line)
      const watch = new PageWatch()
      const store = make()
      expect(await shell(store, line)).toEqual(expected)
      // A file named beside its folder can come with the folder's answer.
      const besides = [...store.reads]
      for (const name of serial.reads)
        if (besides.includes(name)) besides.splice(besides.indexOf(name), 1)
      expect(besides).toEqual([])
      expect(store.peak).toBeGreaterThan(1)
      expect(watch.pages).toBeGreaterThan(1)
      expect(watch.span).toBeLessThanOrEqual(2)
      vi.restoreAllMocks()
    }
  })

  it.each([
    [5, 'rg -l needle /m/d00 /m/d01 /m/d02'],
    [5, 'grep -rl needle /m/d00 /m/d01 /m/d02'],
    [7, 'rg -c needle /m/d00 /m/d01 /m/d02'],
  ])('of several folders stop at a limit of %i each: %s', async (limit, line) => {
    const make = (): PagedStore => {
      const store = new PagedStore(0, 40)
      store.searchLimit = limit
      return store
    }
    const [expected, serial] = await oneByOne(make, line)
    const store = make()
    expect(await shell(store, line)).toEqual(expected)
    expect(expected[2]).toBe(2)
    expect([...store.reads].sort()).toEqual([...serial.reads].sort())
  })

  it.each(['rg -q needle /m', 'rg needle /m -m1 | head -1', 'grep -rq needle /m'])(
    'are read no sooner by a search that may stop: %s',
    async (line) => {
      const [expected, serial] = await oneByOne(() => new PagedStore(), line)
      const store = new PagedStore()
      expect(await shell(store, line)).toEqual(expected)
      expect(store.reads).toEqual(serial.reads)
    },
  )

  it.each([
    [10, 'rg -l needle /m'],
    [11, 'rg -l needle /m'],
    [12, 'grep -rl needle /m'],
    [30, 'grep -rn needle /m'],
  ])('stop at a limit of %i as one read at a time does: %s', async (limit, line) => {
    const make = (): PagedStore => {
      const store = new PagedStore()
      store.searchLimit = limit
      return store
    }
    const [expected, serial] = await oneByOne(make, line)
    const store = make()
    expect(await shell(store, line)).toEqual(expected)
    expect(expected[2]).toBe(2)
    expect([...store.reads].sort()).toEqual([...serial.reads].sort())
  })

  it.each(
    ['rg -n', 'grep -rn'].flatMap((command) => [11, 25, 60].map((at) => [command, at] as const)),
  )('before a failed page are searched first: %s, row %i', async (command, at) => {
    const make = (): PagedStore => Object.assign(new PagedStore(), { failsAt: at })
    const line = `${command} needle /m`
    const [expected] = await oneByOne(make, line)
    expect(await shell(make(), line)).toEqual(expected)
    const [out, err, code] = expected
    expect(out.split('\n').length).toBeGreaterThan(8)
    expect(err).toBe(`${command.split(' ')[0] ?? ''}: /m: index went away\n`)
    expect(code).toBe(2)
  })

  it('stay few among those named, however many there are', async () => {
    let most = 0
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const { readsNext } = ReadAhead.prototype
    vi.spyOn(ReadAhead.prototype, 'readsNext').mockImplementation(function (
      this: ReadAhead,
      path,
      stat,
    ) {
      readsNext.call(this, path, stat)
      const { next, stats } = this as unknown as {
        next: { names: string[] }
        stats: Map<string, FileStat>
      }
      most = Math.max(most, next.names.length, stats.size)
    })
    const store = new PagedStore()
    for (let i = 0; i < 400; i++)
      store.store.files.set(`/d00/n${String(i).padStart(5, '0')}`, ENC.encode('needle\n'))
    const [out, err, code] = await shell(store, 'rg -l needle /m')
    expect([err, code]).toEqual(['', 0])
    expect(out.trimEnd().split('\n').length).toBe(400 + FILES * 0.8)
    expect(store.peak).toBeGreaterThan(1)
    // A file is let go within a batch of the command passing it.
    expect(most).toBeLessThanOrEqual(96 + 2 * 64)
  })

  // The walk is a page on by the time the command reaches these files.
  const LATER = ['d01/f009', 'd01/f010', 'd01/f011', 'd01/f012']

  it('are judged by a policy added while their page is held', async () => {
    const store = new PagedStore()
    const [out, err, code] = await shell(store, 'grep -rl needle /m', (ws) => {
      store.onRead = (name) => {
        if (name !== 'd00/f000') return
        ws.policies.add({
          preVfs: (ctx) =>
            LATER.some((late) => ctx.path.virtual === `/m/${late}`)
              ? { kind: 'deny', reason: 'sealed\n' }
              : null,
        })
      }
    })
    expect(code).toBe(2)
    for (const late of LATER) {
      expect(out).not.toContain(late)
      expect(store.reads).not.toContain(late)
    }
    expect(err).toContain('d01/f010')
  })

  it('reach the command as a write left them while their page is held', async () => {
    const store = new PagedStore()
    let written: Promise<unknown> = Promise.resolve()
    const [out, err, code] = await shell(store, 'grep -rn needle /m', (ws) => {
      store.onRead = (name) => {
        if (name !== 'd00/f000') return
        written = ws.shell('echo needle changed > /m/d01/f011')
      }
    })
    await written
    expect([err, code]).toEqual(['', 0])
    expect(out).toContain('/m/d01/f011:1:needle changed\n')
    expect(out).not.toContain('needle 11\n')
    expect(out.trimEnd().split('\n').length).toBe(FILES * 0.8)
  })
})
