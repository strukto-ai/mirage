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

import { expect, it, vi } from 'vitest'
import type * as LookAhead from '../../src/commands/builtin/look_ahead.ts'
import { callerSignal } from '../../src/context/session_context.ts'
import { type FileEntry, FileStat, FileType, MountMode, PathSpec } from '../../src/types.ts'
import { mountedPath } from '../../src/utils/key_prefix.ts'
import { compareComponents } from '../../src/utils/sort.ts'
import type { BaseVFS } from '../../src/vfs/base.ts'
import { declaredCalls, methodName } from '../../src/vfs/call.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import type * as Constants from '../../src/workspace/planner/constants.ts'
import { Workspace } from '../../src/workspace/workspace/workspace.ts'
import { simulate } from './driver.ts'

vi.setConfig({ testTimeout: 30_000 })

const known = vi.hoisted(() => ({ ended: (): void => undefined }))
vi.mock('../../src/commands/builtin/look_ahead.ts', async (load) => {
  const { lookAhead } = await load<typeof LookAhead>()
  const heard: typeof lookAhead = (...args) => {
    const found = lookAhead(...args)
    const close = found.return.bind(found)
    found.return = (value) => {
      known.ended()
      return close(value)
    }
    return found
  }
  return { lookAhead: heard }
})
// An index that answers in the order of a walk sends its rows by the page.
vi.mock('../../src/workspace/planner/constants.ts', async (load) => ({
  ...(await load<typeof Constants>()),
  WALK_ROWS: 3,
}))

const ENC = new TextEncoder()
const FILES = ['/a', '/b/.ignore', '/b/1', '/b/2', '/c/d/1', '/c/e/1', '/f/1', '/g/1', '/g/2']
const HIT = 'needle\n'
const MISS = 'nothin\n'
// More than a command prints, so a file that is all hits cuts the output.
const LINES = 3000
// Longer than all the other calls of a line, so its walk gets as far as it may.
const READ_MS = 1000
const TIMED_OUT = 124

type Index = 'none' | 'names files' | 'covers the tree' | 'sends pages'
type Listing = 'a folder' | 'a tree' | 'a stream'

interface Search {
  readonly command: string
  /** What the next file read does to the command, once a call is held. */
  readonly endsBy: 'its output is cut' | 'its read fails'
  /** Whether it reads ignore files for their rules, which its walk does. */
  readonly ignores: boolean
}

const GREP: Search = { command: 'grep -rn needle', endsBy: 'its output is cut', ignores: false }
// rg goes on after its output is cut.
const RG: Search = { command: 'rg -n needle', endsBy: 'its read fails', ignores: true }
// It reads a stream of rows through, to pass over what is below a folder.
const EXCLUDES: Search = { ...GREP, command: 'grep -rn --exclude-dir=x needle' }

/** A remote store, with an index that names every file. */
class SearchedStore extends RAMVFS {
  override readonly local: boolean = false
  override readonly concurrentReads: number = 4
  override readonly searchCoversTree: boolean
  override readonly searchInWalkOrder: boolean

  constructor(
    private readonly index: Index,
    private readonly lists: Listing,
  ) {
    super()
    this.searchInWalkOrder = index === 'sends pages'
    this.searchCoversTree = this.searchInWalkOrder || index === 'covers the tree'
    for (const path of FILES) {
      const names = path.split('/').slice(1, -1)
      names.forEach((_, i) => this.store.dirs.add(`/${names.slice(0, i + 1).join('/')}`))
      const text = path.endsWith('.ignore') ? 'q\n' : HIT + MISS.repeat(LINES - 1)
      this.store.files.set(path, ENC.encode(text))
    }
  }

  override supports(name: string): boolean {
    if (name === 'search_files' && this.index === 'none') return false
    if (name === 'read_tree') return this.lists !== 'a folder'
    return name === 'walk_tree' ? this.lists === 'a stream' : super.supports(name)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async *walkTree(scope: PathSpec): AsyncIterable<[string, FileStat][]> {
    const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
    for (const key of [...FILES].sort(compareComponents)) {
      if (!key.startsWith(below)) continue
      const name = key.slice(key.lastIndexOf('/') + 1)
      const size = this.store.files.get(key)?.byteLength ?? null
      yield [[key.slice(below.length), new FileStat({ name, type: FileType.FILE, size })]]
    }
  }

  override searchFiles(
    scope: PathSpec,
    query: Parameters<RAMVFS['searchFiles']>[1],
  ): Promise<AsyncIterable<FileEntry> | null> {
    return Promise.resolve(query.texts.length > 0 ? this.hits(scope) : null)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async *hits(scope: PathSpec): AsyncIterable<FileEntry> {
    const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
    for (const key of [...FILES].sort(compareComponents)) {
      if (!key.startsWith(below) || (key.endsWith('.ignore') && !this.searchCoversTree)) continue
      const name = key.slice(key.lastIndexOf('/') + 1)
      const size = this.store.files.get(key)?.byteLength ?? null
      yield {
        path: mountedPath(scope, key),
        stat: new FileStat({ name, type: FileType.FILE, size }),
      }
    }
  }
}

type Method = (...args: unknown[]) => unknown

/**
 * The calls a line makes to its store, in order. One can be held until its
 * signal aborts, and the next file read ends the command. It answers even then,
 * as a store that cannot cancel does, so its walk would go on if it could.
 */
class StoreCalls {
  readonly asked: string[] = []
  /** Whether the command was given what ends it, with the call held. */
  commandEnds = false
  cancelled = false
  /** How many calls were made when the command let go of its walk. */
  madeByTheEnd: number | null = null
  private isHeld = false

  constructor(
    private readonly search: Search,
    private readonly held: number | null = null,
  ) {}

  /**
   * Whether `call` reads a file for its lines. Those reads are the read-ahead's,
   * which finishes the ones it has sent, with an index or without.
   */
  readsLines(call: string): boolean {
    return call.startsWith('read ') && !(this.search.ignores && call.endsWith('.ignore'))
  }

  /** The calls of the walk made once the command had let go of it. */
  get madeAfterTheEnd(): string[] {
    const made = this.madeByTheEnd === null ? [] : this.asked.slice(this.madeByTheEnd)
    return made.filter((call) => !this.readsLines(call))
  }

  /** `store` with every call it declares noted here, whatever its name. */
  around(store: BaseVFS): BaseVFS {
    const declared = [...declaredCalls(store.constructor as typeof BaseVFS).keys()]
    const names = new Set<string | symbol>([...declared.map(methodName), 'exists', 'readMany'])
    return new Proxy(store, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name, target)
        if (typeof value !== 'function' || name === 'constructor') return value
        const own: Method = (value as Method).bind(target)
        return names.has(name) ? this.noted(String(name), own) : own
      },
    })
  }

  private noted(name: string, own: Method): Method {
    return async (...args) => {
      const first: unknown = args.flat(3)[0]
      const call = `${name} ${first instanceof PathSpec ? first.virtual : ''}`
      const answer = await this.answer(call, () => own(...args))
      if (answer === null || typeof answer !== 'object' || !(Symbol.asyncIterator in answer))
        return answer
      const rows = (answer as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      const next = (): Promise<unknown> => this.answer(`${call}, next row`, () => rows.next())
      return { [Symbol.asyncIterator]: () => ({ next, return: () => rows.return?.() }) }
    }
  }

  private async answer(call: string, own: () => unknown): Promise<unknown> {
    const signal = callerSignal()
    if (this.asked.push(call) - 1 === this.held) await this.untilCancelled(signal)
    const readsLines = this.readsLines(call)
    await new Promise((resolve) => setTimeout(resolve, readsLines ? READ_MS : 1))
    if (!readsLines || !this.isHeld) return own()
    this.commandEnds = true
    if (this.search.endsBy === 'its read fails') throw new Error('the store is gone')
    return ENC.encode(HIT.repeat(LINES))
  }

  private untilCancelled(signal: AbortSignal | undefined): Promise<void> {
    this.isHeld = true
    return new Promise((resolve) => {
      const cancel = (): void => {
        this.cancelled = true
        resolve()
      }
      if (signal?.aborted === true) cancel()
      else signal?.addEventListener('abort', cancel)
    })
  }
}

/** Runs `line` over `store`, whose calls `calls` notes, and answers its exit code. */
async function run(line: string, store: SearchedStore, calls: StoreCalls): Promise<number> {
  known.ended = () => (calls.madeByTheEnd ??= calls.asked.length)
  const { outcome } = await simulate(0, async (_, afterwards) => {
    const ws = new Workspace({ '/m': calls.around(store) }, { mode: MountMode.WRITE })
    afterwards(() => ws.close())
    return (await ws.shell(line)).exitCode
  })
  return outcome
}

// The calls are read from the line's own run, so a new kind is held too.
it.each<[Index, Listing, string[]]>([
  ['none', 'a folder', ['readdir']],
  ['names files', 'a folder', ['readdir', 'read']],
  ['names files', 'a tree', ['readTree', 'read']],
  ['names files', 'a stream', ['walkTree', 'walkTree, next row', 'read']],
  ['covers the tree', 'a folder', ['read']],
  ['sends pages', 'a folder', ['searchFiles', 'searchFiles, next row', 'read']],
])(
  'a command that ends waits for no call of its walk, index: %s, lists: %s',
  async (index, lists, kinds) => {
    const ahead = new Set<string>()
    const faults: string[] = []
    for (const search of [GREP, EXCLUDES, RG]) {
      for (const paths of ['/m', '/m/a /m/b /m/c /m/g']) {
        const line = `${search.command} ${paths}`
        const all = new StoreCalls(search)
        expect(await run(line, new SearchedStore(index, lists), all)).toBe(0)
        for (const [nth, call] of all.asked.entries()) {
          if (all.readsLines(call)) continue
          const calls = new StoreCalls(search, nth)
          const exit = await run(line, new SearchedStore(index, lists), calls)
          // The command itself waits for that one, and cannot end before it.
          if (!calls.commandEnds) continue
          ahead.add(call.replace(/ [^,]*/, ''))
          if (exit === TIMED_OUT || !calls.cancelled) faults.push(`${line}: waits for ${call}`)
          for (const late of calls.madeAfterTheEnd)
            faults.push(`${line}: ${late} is asked for after the end, with ${call} held`)
        }
      }
    }
    expect(faults).toEqual([])
    expect([...ahead]).toEqual(expect.arrayContaining(kinds))
  },
)
