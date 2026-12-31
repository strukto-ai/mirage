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

import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import { callerSignal } from '../../context/session_context.ts'
import {
  type FileEntry,
  type FileRead,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
} from '../../types.ts'
import { mountedPath, underPath } from '../../utils/key_prefix.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { Handed } from '../../vfs/types.ts'
import { Mount } from '../../workspace/mount/spec.ts'
import type * as Constants from '../../workspace/planner/constants.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import type * as LookAhead from './look_ahead.ts'
import { lookAhead } from './look_ahead.ts'
import type { NextReads } from './types.ts'
import { compareComponents } from '../../stdlib/str.ts'
import { abortable } from '../../stdlib/asyncio.ts'

const known = vi.hoisted(() => ({
  readsAhead: true,
  ended: (): void => undefined,
  pageRows: null as number | null,
}))
vi.mock('../../workspace/planner/constants.ts', async (load) => {
  const constants = await load<typeof Constants>()
  return {
    ...constants,
    get WALK_ROWS() {
      return known.pageRows ?? constants.WALK_ROWS
    },
  }
})
vi.mock('./look_ahead.ts', async (load) => {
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

interface Shape {
  /** Whether a file the answer leaves out needs no read. */
  covers: boolean
  /** Whether the index answers in the order of a walk, so a page at a time. */
  ordered?: boolean
  /** Whether a read cache keeps what is read. */
  cached?: boolean
  /** How many hits a walk reads. */
  search_limit?: number
  /** How many other files a walk reads. */
  walk_limit?: number
  /** Whether the workspace links into the mount. */
  links?: boolean
  /** Whether a listing, and the answer, give sizes. */
  sized?: boolean
  /** Files the read cache holds already. */
  read_before?: string[]
  /** Whether one request reads many files. */
  batches?: boolean
}

// Every search below runs with read ahead on and off, here and in Python.
const CASES = JSON.parse(
  readFileSync(
    new URL('../../../../../../integ/fixtures/search/read_ahead.json', import.meta.url),
    'utf8',
  ),
) as {
  files: Record<string, { text: string; modified: string }>
  links: Record<string, string>
  mounts: Record<string, Shape>
  operands: string[]
  'beside a folder': {
    searches: string[]
    mounts: string[]
    limited: string[]
    operands: string[]
  }
  'flag operands': string[]
  'flag mounts': string[]
  tails: string[]
  searches: { 'every mount': string[]; 'every flag': string[] }
  together: string[]
  answers: { search: string; mount: string; stdout: string; stderr: string; code: number }[]
}
const ENC = new TextEncoder()
const DEC = new TextDecoder()
const WIDTH = 8
// The rows of a page, where the index answers a page at a time.
const PAGE_ROWS = 3
// --stats and --json print how long the search took.
const ELAPSED = /\d+\.\d+ seconds|"elapsed(_total)?":\{[^}]*\}/g

/** A remote store with an index, which counts its reads. */
class RecordingStore extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number = WIDTH
  override readonly searchCoversTree: boolean
  override readonly searchInWalkOrder: boolean
  override readonly cachesReads: boolean
  readonly reads = new Map<string, number>()
  requests = 0
  running = 0
  peak = 0

  constructor(private readonly shape: Shape) {
    super()
    this.searchCoversTree = shape.covers
    this.searchInWalkOrder = shape.ordered ?? false
    this.cachesReads = shape.cached ?? false
    this.searchLimit = shape.search_limit ?? null
    this.walkLimit = shape.walk_limit ?? -1
    for (const [path, file] of Object.entries(CASES.files)) {
      for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1))
        this.store.dirs.add(path.slice(0, cut))
      this.store.files.set(path, ENC.encode(file.text))
      this.store.modified.set(path, file.modified)
    }
  }

  private row(stat: FileStat): FileStat {
    if (this.shape.sized !== false || stat.type !== FileType.FILE) return stat
    const { name, type, modified } = stat
    return new FileStat({ name, type, modified, size: null })
  }

  override async stat(...args: Parameters<RAMVFS['stat']>): Promise<FileStat> {
    return this.row(await super.stat(...args))
  }

  override async readdir(...args: Parameters<RAMVFS['readdir']>): Promise<FileStat[]> {
    return (await super.readdir(...args)).map((row) => this.row(row))
  }

  override async readTree(
    ...args: Parameters<RAMVFS['readTree']>
  ): Promise<Map<string, FileStat> | null> {
    const rows = await super.readTree(...args)
    return rows === null ? null : new Map([...rows].map(([key, row]) => [key, this.row(row)]))
  }

  override supports(name: string): boolean {
    return (this.shape.batches === true || name !== 'readMany') && super.supports(name)
  }

  override async *readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    this.requests += 1
    for (const path of paths) {
      this.count(path)
      await new Promise((resolve) => setImmediate(resolve))
      yield { path, data: this.store.files.get(`/${path.vfsPath}`) ?? new Uint8Array() }
    }
  }

  private count(path: PathSpec): void {
    this.reads.set(path.vfsPath, (this.reads.get(path.vfsPath) ?? 0) + 1)
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<Uint8Array> {
    this.requests += 1
    this.count(path)
    this.running += 1
    this.peak = Math.max(this.peak, this.running)
    try {
      // Reads sent together are all under way before the first one ends.
      await new Promise((resolve) => setImmediate(resolve))
      return (await super.read(path, handed, offset, size)) as Uint8Array
    } finally {
      this.running -= 1
    }
  }

  override searchFiles(
    scope: PathSpec,
    query: Parameters<RAMVFS['searchFiles']>[1],
  ): Promise<AsyncIterable<FileEntry> | null> {
    return Promise.resolve(query.texts.length > 0 ? this.hits(scope, query) : null)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  protected async *hits(
    scope: PathSpec,
    query: Parameters<RAMVFS['searchFiles']>[1],
  ): AsyncIterable<FileEntry> {
    const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
    const named = (key: string): string => key.slice(key.lastIndexOf('/') + 1)
    for (const folder of this.searchInWalkOrder ? [] : [...this.store.dirs].sort()) {
      if (!folder.startsWith(below) || folder === below) continue
      const stat = new FileStat({ name: named(folder), type: FileType.DIRECTORY })
      yield { path: mountedPath(scope, folder), stat }
    }
    const cased = (text: string): string => (query.ignoreCase ? text.toLowerCase() : text)
    const files = [...this.store.files]
    if (this.searchInWalkOrder) files.sort(([a], [b]) => compareComponents(a, b))
    for (const [key, data] of files) {
      const held = cased(DEC.decode(data))
      // An answer in place of the walk names the ignore files too.
      const ignores = this.searchCoversTree && key.endsWith('/.ignore')
      const matches = query.texts.some((text) => held.includes(cased(text)))
      if (!key.startsWith(below) || !(ignores || matches)) continue
      const stat = new FileStat({
        name: named(key),
        type: FileType.FILE,
        size: this.shape.sized === false ? null : data.byteLength,
        modified: this.store.modified.get(key) ?? null,
      })
      yield { path: mountedPath(scope, key), stat }
    }
  }
}

async function run(line: string, shape: Shape): Promise<[string, RecordingStore]> {
  known.pageRows = shape.ordered === true ? PAGE_ROWS : null
  const vfs = new RecordingStore(shape)
  const ws = new Workspace(
    { '/m': new Mount(vfs, { mode: MountMode.WRITE }) },
    vfs.cachesReads ? { cache: {} } : {},
  )
  try {
    if (shape.links === true)
      for (const [link, target] of Object.entries(CASES.links))
        await ws.shell(`ln -s ${target} ${link}`)
    if (shape.read_before !== undefined) {
      await ws.shell(`cat ${shape.read_before.join(' ')}`)
      vfs.reads.clear()
      vfs.requests = 0
    }
    const out = await ws.shell(line)
    for (let i = 0; i < 100 && vfs.running > 0; i++)
      await new Promise((resolve) => setImmediate(resolve))
    expect(vfs.running, `${line}: a read outlived the command`).toBe(0)
    const printed = DEC.decode(out.stdout).replaceAll(ELAPSED, '')
    return [JSON.stringify([printed, DEC.decode(out.stderr), out.exitCode]), vfs]
  } finally {
    known.pageRows = null
    await ws.close()
  }
}

async function differences(lines: readonly (readonly [string, string])[]): Promise<string[]> {
  const found: string[] = []
  for (const [line, mount] of lines) {
    const shape = CASES.mounts[mount]
    if (shape === undefined) throw new Error(`no mount ${mount}`)
    known.readsAhead = false
    const [expected, serial] = await run(line, shape).finally(() => (known.readsAhead = true))
    const [answer, ahead] = await run(line, shape)
    if (answer !== expected) found.push(`${line} (${mount}): ${answer} != ${expected}`)
    for (const [name, reads] of ahead.reads) {
      const extra = reads - (serial.reads.get(name) ?? 0)
      if (extra > 0) found.push(`${line} (${mount}): reads ${name} ${String(extra)} times besides`)
    }
    if (ahead.requests > serial.requests)
      found.push(
        `${line} (${mount}): ${String(ahead.requests)} requests, not ${String(serial.requests)}`,
      )
  }
  return found
}

/**
 * Every fourth of `items`, starting one further on each `turn`: over the turns
 * each of them meets every search and every mount.
 */
function everyFourth(items: readonly string[], turn: number): string[] {
  return items.filter((_, at) => at % 4 === turn % 4)
}

describe('read ahead of the files an index names', () => {
  it.each(
    CASES.searches['every mount'].flatMap((searched, search) =>
      Object.keys(CASES.mounts).map((mount, at) => [searched, mount, search + at] as const),
    ),
  )('reads only what the walk reads: %s, %s', async (searched, mount, turn) => {
    const rests = [...CASES.operands, ...CASES.tails.map((tail) => `/m${tail}`)]
    const lines = everyFourth(rests, turn).map((rest) => [`${searched} ${rest}`, mount] as const)
    expect(await differences(lines)).toEqual([])
  })

  const beside = CASES['beside a folder']
  it.each(beside.mounts)(
    'reads a file named beside a folder as the walk found it: %s',
    async (mount) => {
      const lines = beside.searches.flatMap((searched) =>
        beside.operands.map((operands) => [`${searched} ${operands}`, mount] as const),
      )
      expect(await differences(lines)).toEqual([])
    },
  )

  it.each(
    beside.operands.flatMap((operands) =>
      beside.searches.map((searched) => [searched, operands] as const),
    ),
  )('reads no file more often than the walk meets it: %s %s', async (searched, operands) => {
    const shape = CASES.mounts['covers, in order']
    if (shape === undefined) throw new Error('no such mount')
    const [, vfs] = await run(`${searched} ${operands}`, shape)
    // rg reads an ignore file for its rules, wherever the walk is.
    vfs.reads.delete('sub/.ignore')
    for (const [file, reads] of vfs.reads) {
      const met = operands.split(' ').filter((operand) => underPath(`/m/${file}`, operand))
      expect(reads, file).toBeLessThanOrEqual(met.length)
    }
  })

  it.each(
    beside.limited.flatMap((mount) =>
      beside.searches.map((searched) => [searched, mount] as const),
    ),
  )('a named file brings no more than the limit of its folder: %s, %s', async (searched, mount) => {
    const shape = CASES.mounts[mount] ?? { covers: true }
    const limit = Math.max(shape.search_limit ?? 0, shape.walk_limit ?? 0)
    const leftOut = shape.covers ? 0 : limit - 1
    for (const operands of ['/m/sub/b5.txt /m/sub', '/m/sub /m/sub/b5.txt']) {
      const [, vfs] = await run(`${searched} ${operands}`, shape)
      const files = [...vfs.reads.values()].reduce((sum, reads) => sum + reads, 0)
      expect(files).toBeLessThanOrEqual(limit + (limit + 2) + leftOut)
    }
  })

  it.each(CASES.searches['every flag'].map((searched, turn) => [searched, turn] as const))(
    'reads no more with %s',
    async (searched, turn) => {
      const lines = CASES['flag mounts'].flatMap((mount, at) =>
        everyFourth(CASES['flag operands'], turn + at).map(
          (operands) => [`${searched} ${operands}`, mount] as const,
        ),
      )
      expect(await differences(lines)).toEqual([])
    },
  )

  it.each(CASES.answers)(
    'leaves out no file the walk reached: $search, $mount',
    async ({ search, mount, stdout, stderr, code }) => {
      const [answer] = await run(search, CASES.mounts[mount] ?? { covers: true })
      expect(JSON.parse(answer)).toEqual([stdout, stderr, code])
    },
  )

  it.each(['grep -rl', 'rg -l'])(
    'counts a changed hit where the walk found it: %s',
    async (command) => {
      const vfs = new RecordingStore({ covers: true, search_limit: 500, walk_limit: 0 })
      const ws = new Workspace({ '/m': new Mount(vfs, { mode: MountMode.WRITE }) })
      // Another line writes a hit as the first one is read.
      const read = vfs.read.bind(vfs)
      vi.spyOn(vfs, 'read').mockImplementation(async (...args) => {
        if (args[0].vfsPath === 'sub/b0.md') await ws.shell('echo needle > /m/sub/b3.txt')
        return await read(...args)
      })
      try {
        const out = await ws.shell(`${command} needle /m/sub`)
        expect([DEC.decode(out.stderr), out.exitCode]).toEqual(['', 0])
        expect(DEC.decode(out.stdout)).toContain('/m/sub/b3.txt\n')
      } finally {
        await ws.close()
      }
    },
  )

  // A file without a size may be too large for a batch to keep, so none is
  // read ahead where there are no sizes.
  const sized = Object.keys(CASES.mounts).filter((name) => CASES.mounts[name]?.sized !== false)
  it.each(CASES.together.flatMap((searched) => sized.map((mount) => [searched, mount] as const)))(
    'reads them together: %s, %s',
    async (searched, mount) => {
      const [, vfs] = await run(`${searched} /m`, CASES.mounts[mount] ?? { covers: true })
      const files = [...vfs.reads.values()].reduce((sum, reads) => sum + reads, 0)
      expect(vfs.peak > 1 || vfs.requests < files).toBe(true)
    },
  )
})

describe('how a walk ends', () => {
  const NEXT: NextReads = {
    open: () => true,
    name: () => true,
    reached: () => undefined,
    room: () => true,
    step: (step) => step(),
    ended: () => undefined,
  }
  const nothingSaid = () => (): void => undefined
  const unnamed = (name: string): [PathSpec, null] => [PathSpec.fromStrPath(name), null]

  async function* threeFiles(end: Error | null, waits: boolean): AsyncGenerator<string> {
    for (const name of ['/0', '/1', '/2']) yield name
    if (waits) await new Promise((resolve) => setImmediate(resolve))
    if (end !== null) throw end
  }

  // A command that takes a few turns over each file, and one that takes none.
  it.each(
    [null, new Error('gone')].flatMap((end) =>
      [false, true].flatMap((waits) => [0, 5].map((turns) => ({ end, waits, turns }))),
    ),
  )('is heard after its files: $end, $waits, $turns', async ({ end, waits, turns }) => {
    const found = lookAhead(threeFiles(end, waits), NEXT, unnamed, nothingSaid)
    for (const name of ['/0', '/1', '/2']) {
      expect((await found.next()).value).toBe(name)
      for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve))
    }
    if (end === null) expect((await found.next()).done).toBe(true)
    else await expect(found.next()).rejects.toBe(end)
  })

  // What the command asks of a walk can fail too, not only the walk.
  it.each([
    ['room', 2],
    ['said', 2],
  ])('is heard where a call beside it fails: %s', async (fails, at) => {
    const asked = new Map<string, number>()
    const ask = <R>(name: string, answer: R): R => {
      asked.set(name, (asked.get(name) ?? 0) + 1)
      if (name === fails && asked.get(name) === at) throw new Error(name)
      return answer
    }
    const next = { ...NEXT, room: () => ask('room', true) }
    const found = lookAhead(threeFiles(null, true), next, unnamed, () =>
      ask('said', () => undefined),
    )
    expect((await found.next()).value).toBe('/0')
    await expect(found.next()).rejects.toThrow(fails)
  })
})

describe('a walk that waits for a listing', () => {
  /** A walk whose second folder is listed only once `list` is called. */
  function slowWalk(): {
    walk: AsyncGenerator<string>
    list: () => void
    said: string[]
    closed: () => boolean
  } {
    let list = (): void => undefined
    const listed = new Promise<void>((resolve) => (list = resolve))
    const said: string[] = []
    let closed = false
    async function* walk(): AsyncGenerator<string> {
      try {
        yield '/a/1'
        yield '/a/2'
        said.push('entering b')
        await listed
        yield '/b/1'
      } finally {
        closed = true
      }
    }
    return { walk: walk(), list, said, closed: () => closed }
  }

  function ahead(
    slow: ReturnType<typeof slowWalk>,
    heard: string[],
    ended = (): void => undefined,
  ): [AsyncGenerator<string>, string[]] {
    const named: string[] = []
    const next: NextReads = {
      open: () => true,
      name: (path) => named.push(path.virtual) > 0,
      reached: () => undefined,
      room: () => true,
      step: (step) => step(),
      ended,
    }
    const found = lookAhead(
      slow.walk,
      next,
      (name) => [PathSpec.fromStrPath(name), null],
      () => {
        const lines = slow.said.splice(0)
        return () => heard.push(...lines)
      },
    )
    return [found, named]
  }

  it('hands over the files it has, and names the next once they are listed', async () => {
    const slow = slowWalk()
    const heard: string[] = []
    const [found, named] = ahead(slow, heard)
    expect((await found.next()).value).toBe('/a/1')
    expect(named).toEqual(['/a/1', '/a/2'])
    expect((await found.next()).value).toBe('/a/2')
    slow.list()
    while (!named.includes('/b/1')) await new Promise((resolve) => setImmediate(resolve))
    expect(heard).toEqual([])
    expect((await found.next()).value).toBe('/b/1')
    expect(heard).toEqual(['entering b'])
    expect((await found.next()).done).toBe(true)
    expect(named).toEqual(['/a/1', '/a/2', '/b/1'])
  })

  it('ends with a command that ends first, and names no more', async () => {
    const slow = slowWalk()
    // The walk is told before it is waited for.
    const [found, named] = ahead(slow, [], slow.list)
    await found.next()
    await found.return(undefined)
    expect(slow.closed()).toBe(true)
    expect(named).toEqual(['/a/1', '/a/2'])
  })
})

/**
 * A store whose first file ends the command, once the walk waits for a call
 * that stays open.
 */
class SparseStore extends RecordingStore {
  asked = 0
  private opened = (): void => undefined
  private readonly waiting = new Promise<void>((resolve) => (this.opened = resolve))

  /**
   * @param text what the first file holds, null where its read fails.
   * @param open the call that stays open.
   * @param until settles as that call does.
   */
  constructor(
    private readonly text: string | null,
    private readonly open: string,
    private readonly until: () => Promise<void>,
  ) {
    // An index that covers the tree, in the order of a walk, answers by the page.
    const paged = open === 'next page'
    super({ covers: paged, ordered: paged })
    this.store.files.clear()
    this.store.files.set('/a', ENC.encode(text ?? 'needle'))
    if (paged)
      for (const name of ['/c1', '/c2', '/c3']) this.store.files.set(name, ENC.encode('needle'))
    for (let i = 10; i < 50; i++) this.store.dirs.add(`/b${String(i)}`)
    this.store.files.set('/b19/.ignore', ENC.encode('q\n'))
  }

  private async called(call: string): Promise<void> {
    this.asked += 1
    if (call !== this.open) return
    this.opened()
    await this.until()
  }

  override supports(name: string): boolean {
    return name !== 'read_tree' && super.supports(name)
  }

  protected override async *hits(
    ...args: Parameters<RecordingStore['searchFiles']>
  ): AsyncIterable<FileEntry> {
    for await (const hit of super.hits(...args)) {
      if (hit.path.vfsPath === 'c3') await this.called('next page')
      yield hit
    }
  }

  override async stat(...args: Parameters<RAMVFS['stat']>): Promise<FileStat> {
    await this.called(`stat ${args[0].vfsPath}`)
    return super.stat(...args)
  }

  override async readdir(...args: Parameters<RAMVFS['readdir']>): Promise<FileStat[]> {
    await this.called(`list ${args[0].vfsPath}`)
    return super.readdir(...args)
  }

  override async read(...args: Parameters<RecordingStore['read']>): Promise<Uint8Array> {
    await this.called(`read ${args[0].vfsPath}`)
    if (args[0].vfsPath === 'a') {
      await this.waiting
      if (this.text === null) throw new Error('the store is gone')
    }
    return super.read(...args)
  }
}

describe('a walk on its way to its next file when the command ends', () => {
  /** How many calls `store` gets once the command of `line` has ended. */
  async function askedAfterTheEnd(line: string, store: SparseStore): Promise<number> {
    const { ended } = known
    known.pageRows = PAGE_ROWS
    let asked = NaN
    known.ended = () => {
      asked = store.asked
      ended()
    }
    const ws = new Workspace({ '/m': new Mount(store, { mode: MountMode.WRITE }) })
    try {
      await ws.shell(line).catch(() => undefined)
      return store.asked - asked
    } finally {
      known.ended = () => undefined
      known.pageRows = null
      await ws.close()
    }
  }

  // The output of grep is cut, which rg lists on after; its read fails.
  const cut = 'needle\n'.repeat(3000)
  const lines: [line: string, open: string, text: string | null][] = [
    ['grep -rn --exclude-dir=q needle /m', 'list b19', cut],
    ['grep -rn needle /m', 'list b19', cut],
    ["rg -n -g '!q' needle /m", 'list b19', null],
    ['rg -n needle /m', 'list b19', null],
    ['rg -n needle /m', 'read b19/.ignore', null],
    ['grep -rn needle /m', 'next page', cut],
    ['rg -n needle /m', 'next page', null],
  ]

  it.each(lines)('asks for nothing more: %s, %s', async (line, open, text) => {
    const ended = new Promise<void>((resolve) => (known.ended = resolve))
    expect(await askedAfterTheEnd(line, new SparseStore(text, open, () => ended))).toBe(0)
  })

  // The command waits for that call, so one never cancelled would hold it.
  it.each(lines)('cancels the call it waits for: %s, %s', async (line, open, text) => {
    const cancelled = (): Promise<void> => abortable(new Promise(() => undefined), callerSignal())
    expect(await askedAfterTheEnd(line, new SparseStore(text, open, cancelled))).toBe(0)
  })
})
