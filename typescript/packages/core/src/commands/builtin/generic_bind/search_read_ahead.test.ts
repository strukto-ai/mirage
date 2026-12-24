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

import { describe, expect, it, vi } from 'vitest'
import {
  type FileEntry,
  type FileRead,
  FileStat,
  FileType,
  MountMode,
  type PathSpec,
} from '../../../types.ts'
import { mountedPath } from '../../../utils/key_prefix.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { Handed } from '../../../vfs/types.ts'
import { Mount } from '../../../workspace/mount/spec.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { ReadAhead } from './files.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const WIDTH = 8
// Where a serial search of 4,000 more hits stops once head is gone.
const SERIAL = 1805

interface Shape {
  /** Whether a search is answered at all. */
  indexed?: boolean
  /** Whether a file the answer leaves out needs no read. */
  covers?: boolean
  /** How many times each file repeats its line. */
  repeat?: number
  /** Whether a read cache keeps what is read, as an S3 mount's does. */
  cached?: boolean
  /** How many hits carry their bytes. */
  inline?: number
  /** Whether a hit names its size. */
  sized?: boolean
  /** Whether named files are read whole in one call. */
  batched?: boolean
  /** The one file a call for named files leaves out. */
  leavesOut?: string
  /** Whether hits need no size to be read ahead. */
  bounded?: boolean
  /** The folder whose search is not answered. */
  declines?: string
  /** Whether the older search hook answers in place of this one. */
  older?: boolean
  /** How many files are read at once. */
  width?: number
  /** How many more hits there are, named alike. */
  more?: number
  walkLimit?: number
}

/** A remote store whose index names the files that hold a text. */
class IndexedStore extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number
  override readonly searchCoversTree: boolean
  override readonly cachesReads: boolean
  override readonly boundedReadAhead: boolean
  /** Runs as each read starts. */
  onRead: (() => void) | null = null
  readonly reads: string[] = []
  readonly together: string[][] = []
  peak = 0
  running = 0
  private readonly shape: Required<Shape>

  constructor(shape: Shape = {}) {
    super()
    this.shape = {
      indexed: true,
      covers: true,
      repeat: 1,
      cached: false,
      inline: 0,
      sized: true,
      batched: false,
      leavesOut: '',
      bounded: false,
      declines: '-',
      older: false,
      width: WIDTH,
      more: 0,
      walkLimit: -1,
      ...shape,
    }
    this.searchCoversTree = this.shape.covers
    this.concurrentReads = this.shape.width
    this.cachesReads = this.shape.cached
    this.boundedReadAhead = this.shape.bounded
    this.walkLimit = this.shape.walkLimit
    this.store.dirs.add('/sub')
    for (let i = 0; i < 100; i++) {
      const folder = i % 2 === 0 ? '' : '/sub'
      this.store.files.set(
        `${folder}/f${String(i).padStart(3, '0')}.txt`,
        ENC.encode((i % 4 < 2 ? `needle ${String(i)}\n` : 'nothing\n').repeat(this.shape.repeat)),
      )
    }
    for (let i = 0; i < this.shape.more; i++)
      this.store.files.set(`/sub/more-${String(i).padStart(24, '0')}`, ENC.encode('needle\n'))
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<Uint8Array> {
    this.reads.push(path.vfsPath)
    this.onRead?.()
    this.running += 1
    this.peak = Math.max(this.peak, this.running)
    const read = async (): Promise<Uint8Array> => {
      try {
        // Reads sent together are all under way before the first one ends.
        await new Promise((resolve) => setImmediate(resolve))
        return (await super.read(path, handed, offset, size)) as Uint8Array
      } finally {
        this.running -= 1
      }
    }
    return read()
  }

  override windowedBatchesOnly(): boolean {
    return !this.shape.batched
  }

  override supports(name: string): boolean {
    if (name === 'readMany') return this.shape.batched
    if (name === 'filesContaining') return this.shape.older
    return super.supports(name)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async *readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    this.together.push(paths.map((path) => path.vfsPath))
    for (const path of paths) {
      const data = this.store.files.get(`/${path.vfsPath}`)
      if (data !== undefined && path.vfsPath !== this.shape.leavesOut) yield { path, data }
    }
  }

  override filesContaining(scope: PathSpec, text: string): Promise<PathSpec[] | null> {
    if (!this.shape.older) return Promise.resolve(null)
    const found = [...this.store.files].filter(([, data]) => DEC.decode(data).includes(text))
    return Promise.resolve(found.map(([key]) => mountedPath(scope, key)))
  }

  override searchFiles(
    scope: PathSpec,
    query: Parameters<RAMVFS['searchFiles']>[1],
  ): Promise<AsyncIterable<FileEntry> | null> {
    const answers = this.shape.indexed && scope.vfsPath !== this.shape.declines
    return Promise.resolve(answers ? this.hits(scope, query.texts) : null)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async *hits(scope: PathSpec, texts: readonly string[]): AsyncIterable<FileEntry> {
    if (scope.vfsPath === '')
      yield {
        path: mountedPath(scope, '/sub'),
        stat: new FileStat({ name: 'sub', type: FileType.DIRECTORY }),
      }
    let inline = this.shape.inline
    const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
    for (const [key, data] of [...this.store.files]) {
      if (!key.startsWith(below)) continue
      const body = DEC.decode(data)
      if (!texts.some((text) => body.includes(text))) continue
      yield {
        path: mountedPath(scope, key),
        ...(this.shape.sized
          ? {
              stat: new FileStat({
                name: key.slice(key.lastIndexOf('/') + 1),
                type: FileType.FILE,
                size: data.byteLength,
              }),
            }
          : {}),
        ...(inline-- > 0 ? { content: data } : {}),
      }
    }
  }
}

async function shell(
  vfs: IndexedStore,
  line: string,
  before?: (ws: Workspace) => unknown,
): Promise<[string, string, number]> {
  const ws = new Workspace(
    { '/m': new Mount(vfs, { mode: MountMode.WRITE }) },
    vfs.cachesReads ? { cache: {} } : {},
  )
  try {
    await before?.(ws)
    const out = await ws.shell(line)
    return [DEC.decode(out.stdout), DEC.decode(out.stderr), out.exitCode]
  } finally {
    await ws.close()
  }
}

/**
 * Files were read together, within the mount's limit. How many are depends on
 * how far the walk had got when the first was read, so on the speed of the
 * machine.
 */
function together(vfs: IndexedStore): void {
  expect(vfs.peak).toBeGreaterThan(1)
  expect(vfs.peak).toBeLessThanOrEqual(vfs.concurrentReads)
}

const once = (vfs: IndexedStore): void => {
  expect(new Set(vfs.reads).size).toBe(vfs.reads.length)
}

describe('files a search index names', () => {
  it.each([
    ['grep -rl needle /m', true, 50],
    ['grep -rn needle /m', true, 50],
    ['rg -l needle /m', true, 50],
    ['rg -c needle /m', true, 50],
    ['grep -Rl needle /m', true, 50],
    ['grep -rl needle /m/sub /m/f000.txt', true, 26],
    ['grep -rl needle /m', false, 100],
    ['rg -l needle /m', false, 100],
  ])('are read together: %s (index covers the tree: %s)', async (line, covers, reads) => {
    const indexed = new IndexedStore({ covers })
    expect(await shell(indexed, line)).toEqual(
      await shell(new IndexedStore({ indexed: false }), line),
    )
    once(indexed)
    expect(indexed.reads.length).toBe(reads)
    together(indexed)
  })

  it.each([true, false])('are read together into a read cache (covers: %s)', async (covers) => {
    const indexed = new IndexedStore({ covers, cached: true })
    await shell(indexed, 'grep -rl needle /m')
    once(indexed)
    together(indexed)
  })

  it('are left alone when their bytes came with the answer', async () => {
    const indexed = new IndexedStore({ inline: 20 })
    const [out] = await shell(indexed, 'grep -rl needle /m')
    expect(out.trimEnd().split('\n').length).toBe(50)
    once(indexed)
    expect(indexed.reads.length).toBe(30)
    together(indexed)
  })

  it.each([true, false])('are fetched once by a mount that reads batches (%s)', async (covers) => {
    const indexed = new IndexedStore({ batched: true, covers })
    const [out] = await shell(indexed, 'grep -rl needle /m')
    expect(out.trimEnd().split('\n').length).toBe(50)
    const fetched = [...indexed.together.flat(), ...indexed.reads]
    expect(new Set(fetched).size).toBe(fetched.length)
  })

  it.each([true, false])('spare an ignore file fetched with a named file (%s)', async (covers) => {
    const indexed = new IndexedStore({ batched: true, covers })
    // rg enters this folder before it comes to the file named first.
    indexed.store.dirs.add('/a')
    indexed.store.files.set('/a/.ignore', ENC.encode('# needle\nskip\n'))
    indexed.store.files.set('/a/f.txt', ENC.encode('needle\n'))
    await shell(indexed, 'rg -l needle /m/f000.txt /m')
    const fetched = [...indexed.together.flat(), ...indexed.reads]
    expect(fetched.filter((name) => name === 'a/.ignore')).toHaveLength(1)
  })

  it.each([true, false])('spare an ignore file a batch fetches a read (%s)', async (covers) => {
    const indexed = new IndexedStore({ batched: true, covers })
    for (const name of ['a', 'b', 'c']) {
      indexed.store.dirs.add(`/sub/${name}`)
      const add = (file: string, text: string): void => {
        indexed.store.files.set(`/sub/${name}/${file}`, ENC.encode(text))
      }
      add('.ignore', '# needle\nskip\n')
      add('skip', 'needle\n')
      add('f.txt', 'needle\n')
    }
    const [out, err, code] = await shell(indexed, 'rg -l needle /m/sub')
    expect([err, code]).toEqual(['', 0])
    expect(out.trimEnd().split('\n').length).toBe(28)
    const fetched = [...indexed.together.flat(), ...indexed.reads]
    // The walk reads the first folder's before the batch is asked for.
    for (const name of ['sub/b/.ignore', 'sub/c/.ignore'])
      expect(fetched.filter((read) => read === name)).toEqual([name])
    // The files a partial answer leaves out come in calls of many too.
    expect(indexed.reads.length).toBe(1)
    expect(indexed.together.length).toBeLessThanOrEqual(10)
  })

  // grep and rg print 2,000 lines at most. What is read ahead of the last one,
  // or of a reader that leaves, is no more than the reads under way.
  it.each([
    ['grep -rn needle /m', 11],
    ['rg -n needle /m', 11],
    ['head -1 <(grep -rn needle /m)', 1],
    ['head -1 <(rg -n needle /m)', 1],
  ])('cost the reads under way when output is cut short: %s', async (line, needed) => {
    const indexed = new IndexedStore({ repeat: 200 })
    expect(await shell(indexed, line)).toEqual(
      await shell(new IndexedStore({ indexed: false, repeat: 200 }), line),
    )
    once(indexed)
    expect(indexed.reads.length).toBeLessThanOrEqual(needed + WIDTH)
  })

  it('are held within the read-ahead allowance by the sizes the answer gave', async () => {
    // 400 KB each, so a 1 MiB batch takes two.
    const indexed = new IndexedStore({ repeat: 41_000 })
    const [out] = await shell(indexed, 'grep -rl needle /m')
    expect(out.trimEnd().split('\n').length).toBe(50)
    once(indexed)
    expect(indexed.reads.length).toBe(50)
    expect(indexed.peak).toBeLessThanOrEqual(4)
  })

  it('are each read once when the answer gives no sizes and they are large', async () => {
    const indexed = new IndexedStore({ repeat: 110_000, sized: false })
    const [out, err] = await shell(indexed, 'grep -rl needle /m')
    expect(err).toBe('')
    expect(out.trimEnd().split('\n').length).toBe(50)
    once(indexed)
  })

  it.each([true, false])('are not read past the walk limit (covers: %s)', async (covers) => {
    const line = 'grep -rl needle /m'
    const indexed = new IndexedStore({ covers, walkLimit: 10 })
    const [, err, code] = await shell(indexed, line)
    expect(code).toBe(2)
    expect(err).toContain('walk_limit')
    expect(indexed.reads.length).toBeLessThanOrEqual(10)
  })

  it.each([
    'rg -l needle /m | wc -l',
    'rg -n needle /m | wc -l',
    'rg -n needle /m | sort',
    'rg -n needle /m | sort -u',
    'rg -l needle /m | head -5',
    'grep -rc needle /m/sub | head -5',
  ])('are read together for a pipe that takes them all: %s', async (line) => {
    const indexed = new IndexedStore()
    expect(await shell(indexed, line)).toEqual(
      await shell(new IndexedStore({ indexed: false }), line),
    )
    once(indexed)
    together(indexed)
  })

  it.each([
    'grep -rn needle /m | head -1',
    'rg needle /m | head -5',
    'grep -rq needle /m',
    'rg -q needle /m',
  ])('are read no further than the reader goes: %s', async (line) => {
    const indexed = new IndexedStore({ repeat: 4000 })
    await shell(indexed, line)
    expect(indexed.reads.length).toBe(1)
  })

  it('are no more reads than there were when head takes the first names', async () => {
    const indexed = new IndexedStore({ width: 64, more: 532 })
    expect((await shell(indexed, 'rg -l needle /m | head -5'))[0].split('\n').length).toBe(6)
    once(indexed)
    expect(indexed.reads.length).toBe(582)
    together(indexed)
  })

  it.each([4000, 8000])('stop within two batches of head closing: %i hits', async (more) => {
    const indexed = new IndexedStore({ width: 64, more })
    const [out, err, code] = await shell(indexed, 'rg -l needle /m | head -5')
    expect([out.split('\n').length, err, code]).toEqual([6, '', 0])
    once(indexed)
    expect(indexed.running).toBe(0)
    const reads = indexed.reads.length
    // One at a time, the names fill the pipe's 64 KB and head is gone at SERIAL reads.
    expect(reads).toBeGreaterThanOrEqual(SERIAL)
    expect(reads).toBeLessThanOrEqual(SERIAL + 128)
    await new Promise((resolve) => setImmediate(resolve))
    expect(indexed.reads.length).toBe(reads)
  })

  it('of the older hook are still read together for a pipe', async () => {
    const older = new IndexedStore({ indexed: false, older: true, covers: false })
    await shell(older, 'rg -n needle /m | sort')
    together(older)
  })

  it.each(["rg -l -g '*0.txt' needle /m", "grep -rl --include='*0.txt' needle /m"])(
    'are read together past a name filter: %s',
    async (line) => {
      const indexed = new IndexedStore()
      const [out] = await shell(indexed, line)
      expect(out.trimEnd().split('\n').length).toBe(5)
      expect([...indexed.reads].sort()).toEqual(
        out
          .trimEnd()
          .split('\n')
          .map((name) => name.slice('/m/'.length))
          .sort(),
      )
      together(indexed)
    },
  )

  it.each([
    ["rg -l -g '*.txt' needle /m", '/.hid'],
    ['rg -l --max-depth 2 needle /m', '/.hid'],
    ["rg -l -g '!skip' needle /m", '/skip'],
    ['grep -rl --exclude-dir=skip needle /m', '/skip'],
  ])('are not read in a folder the walk leaves out: %s', async (line, folder) => {
    const indexed = new IndexedStore()
    indexed.store.dirs.add(folder)
    for (let i = 0; i < 20; i++)
      indexed.store.files.set(`${folder}/s${String(i)}.txt`, ENC.encode('needle\n'))
    const [out] = await shell(indexed, line)
    expect(out.trimEnd().split('\n').length).toBe(50)
    once(indexed)
    expect(indexed.reads.length).toBe(50)
    together(indexed)
  })

  it('are read past a name filter below a folder whose search the mount declines', async () => {
    const indexed = new IndexedStore({ declines: 'other' })
    indexed.store.dirs.add('/other')
    for (let i = 0; i < 40; i++)
      indexed.store.files.set(
        `/other/g${String(i)}.${i % 2 ? 'md' : 'txt'}`,
        ENC.encode('needle\n'),
      )
    const [out] = await shell(indexed, "rg -l -g '*.md' -g 'f*' needle /m/other /m/sub")
    expect(out.trimEnd().split('\n').length).toBe(45)
    once(indexed)
    expect(indexed.reads.length).toBe(45)
    together(indexed)
  })

  it.each([
    ["grep -rl --include='*0.txt' needle /m/*", 10],
    ["grep -rl --exclude='*[1-9].txt' needle /m/*", 10],
    ['grep -rn needle /m/* | head -3', 75],
  ])('are read ahead without the files named on the line: %s', async (line, reads) => {
    const indexed = new IndexedStore()
    const plain = new IndexedStore({ indexed: false })
    expect(await shell(indexed, line)).toEqual(await shell(plain, line))
    once(indexed)
    expect(indexed.reads.length).toBe(reads)
    expect(indexed.peak).toBe(1)
  })

  it.each(['-', 'sub'])('inside another operand are read together: %s', async (declines) => {
    const indexed = new IndexedStore({ declines })
    const [out] = await shell(indexed, 'grep -rl needle /m /m/sub')
    const names = new Set(
      out
        .trimEnd()
        .split('\n')
        .map((name) => name.slice('/m/'.length)),
    )
    expect(names.size).toBe(50)
    expect(indexed.reads.filter((name) => !names.has(name))).toEqual([])
    together(indexed)
  })

  it('stay within the ceiling when long names fill the pipe early', async () => {
    const line = 'rg -l needle /m/long | head -5'
    const reads: number[] = []
    for (const width of [1, 64]) {
      const indexed = new IndexedStore({ width })
      const folder = `/long/${'d'.repeat(120)}`
      indexed.store.dirs.add('/long')
      indexed.store.dirs.add(folder)
      for (let i = 0; i < 3000; i++)
        indexed.store.files.set(`${folder}/${String(i).padStart(20, '0')}`, ENC.encode('needle\n'))
      await shell(indexed, line)
      once(indexed)
      reads.push(indexed.reads.length)
    }
    const [serial = 0, together = 0] = reads
    expect(serial).toBeLessThan(600)
    expect(together).toBeLessThanOrEqual(serial + 128)
  })

  it.each(['-c', '-C'])(
    'are read one at a time for a sort that can stop early: %s',
    async (flag) => {
      const indexed = new IndexedStore()
      await shell(indexed, `rg -n needle /m | sort ${flag}`)
      expect(indexed.peak).toBe(1)
    },
  )

  it('are judged by a policy added during the walk', async () => {
    const indexed = new IndexedStore()
    const [out, err, code] = await shell(indexed, 'grep -rl needle /m', (ws) => {
      indexed.onRead = () => {
        if (indexed.reads.length !== 1) return
        ws.policies.add({
          preVfs: (ctx) =>
            ctx.path.virtual === '/m/sub/f097.txt' ? { kind: 'deny', reason: 'sealed\n' } : null,
        })
      }
    })
    expect(code).toBe(2)
    expect(err).toContain('f097.txt')
    expect(out.trimEnd().split('\n').length).toBe(49)
    expect(indexed.reads).not.toContain('sub/f097.txt')
  })

  it('are asked for no more often when a batch leaves one out', async () => {
    const indexed = new IndexedStore({ batched: true, bounded: true, leavesOut: 'f004.txt' })
    const [out] = await shell(indexed, 'grep -rl needle /m')
    expect(out.trimEnd().split('\n').length).toBe(50)
    // Once among the files after it, once as the file being read.
    expect(indexed.together.flat().filter((name) => name === 'f004.txt').length).toBe(2)
    expect(indexed.reads).toEqual(['f004.txt'])
  })

  it.each([true, false])('leave folders the answer names out (covers: %s)', async (covers) => {
    const indexed = new IndexedStore({ bounded: true, sized: false, covers })
    // A depth limit has the walk list each folder by itself.
    const [, err] = await shell(indexed, 'rg -l --max-depth 5 needle /m')
    expect(err).toBe('')
    expect(indexed.reads).not.toContain('sub')
    together(indexed)
  })

  it('are read together in a folder walked beside one the index prunes', async () => {
    const indexed = new IndexedStore({ inline: 10 })
    indexed.store.dirs.add('/other')
    for (let i = 0; i < 40; i++)
      indexed.store.files.set(`/other/g${String(i)}`, ENC.encode(i % 2 ? 'needle\n' : 'nothing\n'))
    // A link below a folder has the walk list it.
    const [out, err] = await shell(indexed, 'grep -rl needle /m/other /m/sub', (ws) =>
      ws.shell('ln -s g1 /m/other/link'),
    )
    expect(err).toBe('')
    expect(out.trimEnd().split('\n').length).toBe(45)
    once(indexed)
    // 20 + 25 hits, less 10 that came with their bytes in each folder's answer.
    expect(indexed.reads.length).toBe(25)
    together(indexed)
  })

  it('are read together however many there are', async () => {
    const indexed = new IndexedStore()
    for (let i = 0; i < 5000; i++)
      indexed.store.files.set(`/sub/n${String(i)}`, ENC.encode('needle\n'))
    expect((await shell(indexed, 'grep -rl needle /m | wc -l'))[0].trim()).toBe('5050')
    once(indexed)
    expect(indexed.reads.length).toBe(5050)
    together(indexed)
  })

  it('are read together below every one of many folders', async () => {
    const indexed = new IndexedStore()
    indexed.store.files.clear()
    const peaks: number[] = []
    for (let d = 0; d < 20; d++) {
      indexed.store.dirs.add(`/d${String(d)}`)
      for (let i = 0; i < 20; i++)
        indexed.store.files.set(`/d${String(d)}/f${String(i)}`, ENC.encode('needle\n'))
    }
    indexed.onRead = () => {
      const folder = Number(/^d(\d+)/.exec(indexed.reads.at(-1) ?? '')?.[1])
      peaks[folder] = Math.max(peaks[folder] ?? 0, indexed.running + 1)
    }
    await shell(indexed, 'grep -rl needle /m/d*')
    once(indexed)
    expect(indexed.reads.length).toBe(400)
    expect(peaks.length).toBe(20)
    expect(peaks.every((peak) => peak > 1 && peak <= WIDTH)).toBe(true)
  })

  it('reach the command as a write during the walk left them', async () => {
    const indexed = new IndexedStore()
    const writes: Promise<unknown>[] = []
    const [out, err] = await shell(indexed, 'grep -rl needle /m', (ws) => {
      indexed.onRead = () => {
        if (writes.length === 0) writes.push(ws.shell('echo gone > /m/sub/f097.txt'))
      }
    })
    await Promise.all(writes)
    expect(err).toBe('')
    expect(out).toContain('/m/sub/f001.txt')
    expect(out).not.toContain('/m/sub/f097.txt')
  })

  it('that rg passes over are not read ahead', async () => {
    const indexed = new IndexedStore()
    indexed.store.dirs.add('/sub/.hid')
    for (let i = 0; i < 20; i++) {
      indexed.store.files.set(`/sub/.h${String(i)}`, ENC.encode('needle\n'))
      indexed.store.files.set(`/sub/.hid/h${String(i)}`, ENC.encode('needle\n'))
    }
    await shell(indexed, 'rg -l needle /m')
    expect(indexed.reads.filter((name) => name.includes('.h'))).toEqual([])
  })

  it.each([true, false])('leave out the file the command writes (%s)', async (covers) => {
    const indexed = new IndexedStore({ covers })
    const [, err] = await shell(indexed, 'grep -rn needle /m >> /m/sub/f097.txt')
    expect(err).toContain('/m/sub/f097.txt: input file is also the output')
    expect(indexed.reads).not.toContain('sub/f097.txt')
    together(indexed)
  })

  it('are named to read ahead without the folders among them', async () => {
    const readsNext = vi.spyOn(ReadAhead.prototype, 'readsNext')
    try {
      const indexed = new IndexedStore({ bounded: true, sized: false })
      await shell(indexed, 'grep -rl needle /m')
      const named = readsNext.mock.calls.map(([path]) => path.virtual)
      expect(named).toHaveLength(50)
      expect(named).not.toContain('/m/sub')
    } finally {
      readsNext.mockRestore()
    }
  })

  it.each([true, false])('are not read ahead beside an older hook: covers %s', async (covers) => {
    const indexed = new IndexedStore({ older: true, declines: 'other', covers })
    indexed.store.dirs.add('/other')
    for (let i = 0; i < 20; i++)
      indexed.store.files.set(`/other/g${String(i)}`, ENC.encode('needle\n'))
    const [out] = await shell(indexed, 'grep -rl needle /m/other /m/sub')
    expect(out.trimEnd().split('\n')).toHaveLength(45)
    expect(indexed.peak).toBe(1)
  })
})
