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

import { INVALID_SPAN_CONTEXT, SpanStatusCode, trace, type Attributes } from '@opentelemetry/api'
import { expect, it, vi } from 'vitest'

import { stderrStr, stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Stage, StagedRoom } from '../../cache/staged/stage.ts'
import { genericReading } from '../../commands/builtin/generic_bind/factory.ts'
import { SESSION_SCOPED, type SessionScopedMixin } from '../../policy/mixin.ts'
import { SessionProfile } from '../../policy/profile.ts'
import type { Policy } from '../../policy/base.ts'
import type { PolicyMethod } from '../../policy/types.ts'
import { bindCaller, currentCaller, setCurrentSession } from '../../context/session_context.ts'
import { eacces, enoent, MissingPathError } from '../../errors/fs.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { recordingScope } from '../../observe/context.ts'
import { captureLogs } from '../../test-utils.ts'
import { FileDescription } from '../../shell/descriptors.ts'
import {
  FileChangeKind,
  type FileEntry,
  FileEvent,
  type FileRead,
  type FileSearchQuery,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
} from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { FileSearchControls } from '../../vfs/types.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import { READ_AHEAD_BYTES } from './read_batch.ts'
import {
  BatchCollector,
  FileBatch,
  SEARCH_PAGE_BYTES,
  SearchCursor,
  SearchRowsHeld,
} from './search_batch.ts'

class IndexedRAM extends RAMVFS {
  override readonly searchCoversTree = true

  constructor(private readonly hits: FileEntry[]) {
    super()
  }

  beforeYield?: () => Promise<void>
  searches = 0

  override searchFiles(
    _scope: PathSpec,
    _query: FileSearchQuery,
    _controls: FileSearchControls,
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.searches++
    return Promise.resolve(this.candidates())
  }

  private async *candidates(): AsyncIterable<FileEntry> {
    await this.beforeYield?.()
    for (const entry of this.hits) yield entry
  }
}

const encode = (data: string): Uint8Array => new TextEncoder().encode(data)
const APPLE_QUERY: FileSearchQuery = Object.freeze({
  patterns: null,
  syntax: null,
  modes: null,
  texts: ['apple'],
  wholeWord: false,
  ignoreCase: false,
  shouldSearchFile: () => true,
  shouldEnterDirectory: () => true,
})

function hit(
  virtual: string,
  key: string,
  data = 'apple',
  revision: string | null = null,
): FileEntry {
  const content = encode(data)
  return {
    path: PathSpec.fromStrPath(virtual, key),
    stat: new FileStat({
      name: key.split('/').at(-1) ?? '',
      type: FileType.FILE,
      size: content.byteLength,
      revision,
    }),
    content,
  }
}

async function search(ws: Workspace, scope: string): Promise<FileBatch> {
  const batch = await ws.dispatch('search_files', scope, [APPLE_QUERY], {
    inline_bytes: 1024,
    prune: true,
  })
  if (!(batch instanceof FileBatch)) throw new Error('expected a search batch')
  return batch
}

it('describes each index answer without search content', async () => {
  class Index extends IndexedRAM {
    override filesContaining(
      _path: PathSpec,
      _text: string,
      options: { wholeWord: boolean; ignoreCase: boolean },
    ): Promise<PathSpec[] | null> {
      return Promise.resolve(options.wholeWord ? [] : null)
    }
  }
  const spans: Attributes[] = []
  const tracer = trace.getTracer('test')
  const status = vi.fn()
  const start = vi.spyOn(tracer, 'startSpan').mockImplementation((name, options) => {
    const span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
    if (name !== 'search.index') return span
    const attributes = { ...options?.attributes }
    span.setAttribute = (key, value) => {
      attributes[key] = value
      return span
    }
    span.setStatus = status
    span.end = () => spans.push(attributes)
    return span
  })
  const provider = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer)
  const mount = new Index([hit('/db/secret', 'secret', 'private bytes')])
  const ws = new Workspace({ '/db': mount })
  try {
    const batch = await search(ws, '/db')
    batch.close()
    for (const whole of [true, false]) {
      await ws.dispatch('files_containing', '/db', ['apple'], {
        whole_word: whole,
        ignore_case: false,
      })
    }
    const cursor = await ws.dispatch('search_files', '/db', [APPLE_QUERY], {
      prune: true,
      search_budget: new BatchCollector(1),
    })
    if (!(cursor instanceof SearchCursor)) throw new Error('expected a search cursor')
    expect(spans).toHaveLength(4)
    await cursor.close()
    mount.beforeYield = () => {
      expect(mount.searches).toBe(3)
      return Promise.reject(new Error('private backend error'))
    }
    await expect(search(ws, '/db')).rejects.toThrow('private backend error')
  } finally {
    start.mockRestore()
    provider.mockRestore()
    await ws.close()
  }
  expect(spans).toEqual([
    {
      'mirage.search.method': 'search_files',
      'mirage.search.outcome': 'candidates',
      'mirage.search.candidate_count': 1,
    },
    {
      'mirage.search.method': 'files_containing',
      'mirage.search.outcome': 'candidates',
      'mirage.search.candidate_count': 0,
    },
    { 'mirage.search.method': 'files_containing', 'mirage.search.outcome': 'declined' },
    { 'mirage.search.method': 'search_files', 'mirage.search.outcome': 'paged' },
    {
      'mirage.search.method': 'search_files',
      'mirage.search.outcome': 'failed',
      'mirage.operation.failed': true,
    },
  ])
  expect(status).toHaveBeenCalledExactlyOnceWith({ code: SpanStatusCode.ERROR })
})

it('rejects invalid search queries before calling the backend', async () => {
  const mount = new IndexedRAM([])
  const ws = new Workspace({ '/db': mount })
  try {
    for (const args of [
      [],
      [undefined],
      [null],
      [17],
      [{ shouldSearchFile: () => true, shouldEnterDirectory: () => true }],
      [{ ...APPLE_QUERY, texts: Array<string>(1) }],
      [{ ...APPLE_QUERY, patterns: Array<string>(1), syntax: 'ripgrep', modes: [] }],
      [{ ...APPLE_QUERY, patterns: ['apple'], syntax: 'ripgrep', modes: Array<string>(1) }],
      [{ ...APPLE_QUERY, texts: 17 }],
      [{ ...APPLE_QUERY, wholeWord: undefined }],
      [{ ...APPLE_QUERY, patterns: ['apple'] }],
      [{ ...APPLE_QUERY, patterns: ['apple'], syntax: 'ripgrep', modes: ['word', 'word'] }],
      [{ ...APPLE_QUERY, shouldSearchFile: true }],
      [{ ...APPLE_QUERY, shouldEnterDirectory: undefined }],
      [{ ...APPLE_QUERY, maxFilesize: '1024' }],
      [APPLE_QUERY, APPLE_QUERY],
    ]) {
      await expect(ws.dispatch('search_files', '/db', args)).rejects.toMatchObject({
        name: 'TypeError',
        message: 'search_files() needs a FileSearchQuery',
      })
    }
    expect(mount.searches).toBe(0)
  } finally {
    await ws.close()
  }
})

it('reuses the query and rebuilds controls on a search retry', async () => {
  const attempts: [FileSearchQuery, FileSearchControls][] = []
  class RetrySearch extends IndexedRAM {
    override readonly indexTtl = 60
    override readonly handed = { searchFiles: ['entry'] } as const

    override searchFiles(
      scope: PathSpec,
      query: FileSearchQuery,
      controls: FileSearchControls,
    ): Promise<AsyncIterable<FileEntry> | null> {
      expect(controls.handed?.entry?.name).toBe('scope')
      attempts.push([query, controls])
      if (attempts.length === 1) return Promise.reject(enoent(scope))
      return super.searchFiles(scope, query, controls)
    }
  }

  const mount = new RetrySearch([hit('/db/scope/a', 'scope/a')])
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] }, { maxMemory: 1024 })
  const dispatchSearch = async () => {
    const batch = await ws.dispatch('search_files', '/db/scope', [APPLE_QUERY], {
      inline_bytes: 1024,
    })
    if (!(batch instanceof FileBatch)) throw new Error('expected a search batch')
    expect(batch.paths).toEqual(new Set(['/db/scope/a']))
  }

  try {
    await ws.vfs.mkdir('/db/scope')
    await dispatchSearch()
    await ws.vfs.write('/db/held', new Uint8Array(64))
    await dispatchSearch()
    expect(attempts).toHaveLength(3)
    for (const [query] of attempts) expect(query).toBe(APPLE_QUERY)
    expect(attempts[0]?.[1]).not.toBe(attempts[1]?.[1])
    expect(attempts.map(([, controls]) => controls.inlineBytes)).toEqual([1024, 1024, 960])
  } finally {
    await ws.close()
  }
})

// Twin of test_a_failed_answer_releases_what_its_rows_held: a mount that
// refuses after a few rows; what those rows held must not count against the
// next answer sharing the command's allowance.
it('releases what a failed answer held before the next one', async () => {
  class RefusesMidway extends IndexedRAM {
    refuse = true

    override async searchFiles(
      scope: PathSpec,
      query: FileSearchQuery,
      controls: FileSearchControls,
    ): Promise<AsyncIterable<FileEntry> | null> {
      const rows = await super.searchFiles(scope, query, controls)
      const refuse = this.refuse
      return (async function* () {
        if (rows !== null) yield* rows
        if (refuse) throw new Error('search a word of 3 or more letters')
      })()
    }
  }

  const mount = new RefusesMidway([hit('/db/a', 'a', 'x'.repeat(600))])
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] }, { maxMemory: 1024 })
  const collector = new BatchCollector()
  const ask = () =>
    ws.dispatch('search_files', '/db', [APPLE_QUERY], {
      inline_bytes: 1024,
      search_budget: collector,
    })

  try {
    await expect(ask()).rejects.toThrow('search a word of 3 or more letters')
    mount.refuse = false
    const batch = await ask()
    if (!(batch instanceof FileBatch)) throw new Error('expected a search batch')
    expect(batch.paths).toEqual(new Set(['/db/a']))
    expect(mount.searches).toBe(2)
  } finally {
    await ws.close()
  }
})

// Twin of test_counts_every_page_a_search_still_holds: the walk's page, the one
// before it and the next folder's first count toward max_memory together.
it.each([
  [3, 9],
  [2, 2],
])('hands over pages while the budget holds %i of them', async (fits, handed) => {
  const rows = Array.from({ length: 9 }, (_, i) =>
    hit(`/db/${String(i)}`, String(i), 'x'.repeat(1000)),
  )
  const collector = new BatchCollector(1)
  let pages = 0
  const drain = runWithMemory(new MemoryBudget(fits * 1250 + 500, () => 0), async () => {
    const stream = (async function* () {
      yield* rows
      await Promise.resolve()
    })()
    for await (const page of collector.pages(stream, 1 << 20)) pages += page.rows.length
  })
  if (handed === rows.length) await drain
  else await expect(drain).rejects.toThrow(MemoryExhausted)
  expect(pages).toBe(handed)
})

it.each([
  [3, 4],
  [2, 2],
])('counts the pages of the folder before while the budget holds %i', async (fits, handed) => {
  const held = new SearchRowsHeld()
  let pages = 0
  const drain = runWithMemory(new MemoryBudget(fits * 1250 + 500, () => 0), async () => {
    for (const folder of ['a', 'b']) {
      const stream = (async function* () {
        for (const name of ['1', '2'])
          yield await Promise.resolve(hit(`/${folder}/${name}`, name, 'x'.repeat(1000)))
      })()
      const collector = new BatchCollector(1, held)
      for await (const page of collector.pages(stream, 1 << 20)) pages += page.rows.length
    }
  })
  if (handed === 4) await drain
  else await expect(drain).rejects.toThrow(MemoryExhausted)
  expect(pages).toBe(handed)
})

it('counts an answer asked for again alone', async () => {
  const mount = new IndexedRAM([hit('/db/0', '0', 'x'.repeat(1000))])
  const ws = new Workspace({ '/db': mount }, { maxMemory: 1900 })
  mount.beforeYield = async () => {
    if (mount.searches === 1) await ws.registry.dropCaches()
  }
  try {
    const cursor = await ws.dispatch('search_files', '/db', [APPLE_QUERY], {
      inline_bytes: 1 << 20,
      prune: true,
      search_budget: new BatchCollector(1),
    })
    expect(cursor).toBeInstanceOf(SearchCursor)
    expect(mount.searches).toBe(2)
    await (cursor as SearchCursor).close()
  } finally {
    await ws.close()
  }
})

it('closes the cursor of pages closed before the first', async () => {
  let closed = 0
  const cursor: AsyncIterableIterator<FileEntry> = {
    [Symbol.asyncIterator]: () => cursor,
    next: () => Promise.reject(new Error('pulled')),
    return: () => Promise.resolve({ done: true, value: (closed += 1) }),
  }
  const collector = new BatchCollector(1)
  await collector.pages(cursor, 1 << 20).return?.()
  expect(closed).toBe(1)
})

it('ends a page once its rows hold a megabyte', async () => {
  const stream = (async function* () {
    for (const name of ['1', '2', '3', '4', '5'])
      yield await Promise.resolve(hit(`/${name}`, name, 'x'.repeat(SEARCH_PAGE_BYTES / 2)))
  })()
  const pages: number[] = []
  const collector = new BatchCollector(9)
  for await (const page of collector.pages(stream, 1 << 30)) pages.push(page.rows.length)
  expect(pages).toEqual([2, 2, 1])
})

it.each([
  [() => true, [1, 1, 2, 4, 8, 9, 9, 6]],
  // A page goes on past the names it may not end at.
  [(path: PathSpec) => path.virtual > '/02', [4, 4, 8, 9, 9, 6]],
])('doubles the pages of a search that may stop', async (endsAt, sizes) => {
  const stream = (async function* () {
    for (let n = 0; n < 40; n++) {
      const name = String(n).padStart(2, '0')
      yield await Promise.resolve(hit(`/${name}`, name, 'x'))
    }
  })()
  const pages: number[] = []
  const collector = new BatchCollector(9, undefined, endsAt)
  for await (const page of collector.pages(stream, 1 << 30)) pages.push(page.rows.length)
  expect(pages).toEqual(sizes)
})

it.each([
  ['whole', 'whole'],
  ['whole', 'paged'],
  ['paged', 'whole'],
])('counts a %s answer beside a %s one', async (...kinds) => {
  const held = new SearchRowsHeld()
  await runWithMemory(new MemoryBudget(3500, () => 0), async () => {
    const take = async (kind: string) => {
      const collector = new BatchCollector(kind === 'whole' ? null : 9, held)
      const stream = (async function* () {
        for (const name of ['1', '2'])
          yield await Promise.resolve(hit(`/${name}`, name, 'x'.repeat(1000)))
      })()
      if (kind === 'whole') return collector.candidates(stream, 1 << 20)
      const pages = []
      for await (const page of collector.pages(stream, 1 << 20)) pages.push(page)
      return pages
    }
    await take(kinds[0])
    await expect(take(kinds[1])).rejects.toThrow(MemoryExhausted)
  })
})

it.each([0, 1])('accepts only admitted entries after changes aged %s seconds', async (age) => {
  const clock = new ManualClock()
  const mount = new IndexedRAM([
    hit('/scope/a', 'scope/a', 'apple', 'v1'),
    hit('/db/scope/b', 'scope/b'),
    hit('/db/scope/c', 'scope/c'),
  ])
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] }, { clock })
  const session = new SessionState({ sessionId: 'search' })
  try {
    await setCurrentSession(session, async () => {
      await ws.vfs.mkdir('/db/scope')
      await ws.vfs.write('/db/scope/a', encode('apple'))
      const [, records] = await recordingScope(async () => {
        const batch = await search(ws, '/db/scope')
        expect(batch.coversTree).toBe(true)
        const [a, b, c] = (['a', 'b', 'c'] as const).map((key) =>
          PathSpec.fromStrPath(`/db/scope/${key}`),
        ) as [PathSpec, PathSpec, PathSpec]
        expect(batch.paths.has(a.virtual)).toBe(true)
        await expect(batch.read(a)).resolves.toEqual(encode('apple'))
        const stat = await batch.stat(a)
        expect(stat?.size).toBe(5)
        expect(stat?.dev).toBe((await ws.vfs.stat(a.virtual)).dev)
        await ws.vfs.write(b.virtual, encode('apple NEW'))
        clock.advance(age)
        expect(batch.coversTree).toBe(false)
        expect(batch.candidatesCurrent(b)).toBe(false)
        expect(batch.candidatesCurrent(c)).toBe(true)
        await expect(batch.read(b)).resolves.toBeNull()
        await expect(batch.stat(b)).resolves.toBeNull()
        await expect(batch.read(c)).resolves.toEqual(encode('apple'))
      })
      const reads = records.filter((record) => record.op === 'read')
      expect(reads.map((record) => [record.path, record.bytes])).toEqual([
        ['/db/scope/a', 5],
        ['/db/scope/c', 5],
      ])
      expect(reads.every((record) => record.mountId !== null)).toBe(true)
      expect(reads.map((record) => record.revision)).toEqual(['v1', null])
    })
  } finally {
    await ws.close()
  }
})

it('reuses a clean search scope at the same sequence', async () => {
  const clock = new ManualClock()
  const mount = new IndexedRAM([hit('/db/a', 'a'), hit('/db/b', 'b')])
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] }, { clock })
  const a = PathSpec.fromStrPath('/db/a')
  const b = PathSpec.fromStrPath('/db/b')
  const changes = ws.registry.changes
  const reached = vi.spyOn(changes, 'reachedSince')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const before = changes.count
      const batch = await search(ws, '/db')
      for (let index = 0; index < 129; index++) changes.note(`/elsewhere${String(index)}`)
      expect(batch.coversTree).toBe(true)
      clock.advance(1)
      expect(changes.reachedSince(before, ['/db'])).toBe(true)
      reached.mockClear()

      expect(batch.coversTree).toBe(true)
      await expect(batch.read(a)).resolves.toEqual(encode('apple'))
      await expect(batch.stat(b)).resolves.toBeInstanceOf(FileStat)
      expect(reached).not.toHaveBeenCalled()

      changes.note('/elsewhere/later')
      expect(batch.coversTree).toBe(true)
      await expect(batch.read(a)).resolves.toEqual(encode('apple'))

      await ws.vfs.write(a.virtual, encode('changed'))
      expect(batch.coversTree).toBe(false)
      await expect(batch.read(a)).resolves.toBeNull()
    })
  } finally {
    reached.mockRestore()
    await ws.close()
  }
})

it('does not let a clean scope serve a followed path outside it', async () => {
  const mount = new IndexedRAM([hit('/db/scope/link', 'scope/link')])
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] })
  const link = PathSpec.fromStrPath('/db/scope/link')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      await ws.vfs.mkdir('/db/scope')
      await ws.vfs.write('/db/outside', encode('outside'))
      const batch = await search(ws, '/db/scope')
      expect(batch.coversTree).toBe(true)
      await expect(batch.read(link)).resolves.toEqual(encode('apple'))

      await ws.vfs.symlink(link.virtual, '/db/outside')
      await expect(batch.read(link)).resolves.toBeNull()
      await expect(ws.vfs.read(link.virtual)).resolves.toEqual(encode('outside'))
    })
  } finally {
    await ws.close()
  }
})

it('filters grouped candidate names through scope, mount ownership and visibility', async () => {
  const mount = new IndexedRAM([
    hit('/db/scope/other', 'scope/a'),
    hit('/db/scope/b', 'scope/b'),
    hit('/db/scope/b', 'scope/b', 'banana'),
    hit('/db/scope/secret', 'scope/secret'),
    hit('/db/scope/child/a', 'scope/child/a'),
    hit('/db/outside', 'outside'),
  ])
  const ws = new Workspace({ '/db': mount, '/db/scope/child': new RAMVFS() })
  const session = new SessionState({
    sessionId: 'search',
    visibility: { paths: { paths: ['/db/scope/secret'] } },
  })
  try {
    await setCurrentSession(session, async () => {
      const batch = await search(ws, '/db/scope')
      expect(batch.coversTree).toBe(false)
      expect(batch.paths).toEqual(new Set(['/db/scope/a', '/db/scope/b']))
      for (const virtual of batch.paths) {
        const path = PathSpec.fromStrPath(virtual)
        await expect(batch.read(path)).resolves.toBeNull()
        await expect(batch.stat(path)).resolves.toBeNull()
      }
    })
  } finally {
    await ws.close()
  }
})

it('stops pruning when visibility changes after candidate collection', async () => {
  const ws = new Workspace({ '/db': new IndexedRAM([hit('/db/a', 'a')]) })
  const session = new SessionState({ sessionId: 'search' })
  try {
    await setCurrentSession(session, async () => {
      const batch = await search(ws, '/db')
      expect(batch.coversTree).toBe(true)
      session.visibility = { ...session.visibility, paths: { paths: ['/db/a'] } }
      expect(batch.coversTree).toBe(false)
      await expect(batch.read(PathSpec.fromStrPath('/db/a'))).resolves.toBeNull()
      const hidden = await search(ws, '/db')
      expect(hidden.paths.size).toBe(0)
      session.visibility = { ...session.visibility, paths: null }
      expect(hidden.coversTree).toBe(false)
      expect(hidden.candidatesCurrent(PathSpec.fromStrPath('/db/a'))).toBe(false)
    })
  } finally {
    await ws.close()
  }
})

class CachedSearch extends IndexedRAM {
  override readonly indexTtl = 60
  override readonly soleWriter = false
}

it('expires a contradictory listing after serving a search hit', async () => {
  const mount = new CachedSearch([hit('/db/a', 'a')])
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      expect(await ws.vfs.readdir('/db')).toEqual([])
      mount.store.files.set('/a', encode('apple'))
      expect(await ws.vfs.readdir('/db')).toEqual([])
      const batch = await search(ws, '/db')
      const path = PathSpec.fromStrPath('/db/a')
      const first = await batch.read(path)
      expect(first).toEqual(encode('apple'))
      first?.fill(0)
      expect(await batch.read(path)).toEqual(encode('apple'))
      expect(await ws.vfs.readdir('/db')).toEqual(['/db/a'])
    })
  } finally {
    await ws.close()
  }
})

it.each([true, false])(
  'discards a hit changed during postVfs (registered during setup: %s)',
  async (duringSetup) => {
    const mount = new IndexedRAM([hit('/db/a', 'a')])
    mount.store.files.set('/a', encode('apple'))
    const ws = new Workspace({ '/db': [mount, MountMode.WRITE] })
    try {
      await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
        const registerPolicy = () => {
          ws.policies.add({
            async postVfs(ctx) {
              if (ctx.call.name === 'read') {
                mount.store.files.set('/a', encode('changed'))
                await ws.notify(
                  new FileEvent({
                    kind: FileChangeKind.UPDATE,
                    path: ctx.path,
                    timestamp: new Date(),
                  }),
                )
              }
              return null
            },
          })
          return Promise.resolve()
        }
        if (duringSetup) ws.namespace.mountFor('/db').beforeUse = registerPolicy
        const batch = await search(ws, '/db')
        const missed = PathSpec.fromStrPath('/db/b')
        if (!duringSetup) {
          expect(batch.coversTree && batch.candidatesCurrent(missed)).toBe(true)
          await registerPolicy()
        }
        expect(batch.coversTree).toBe(false)
        expect(batch.candidatesCurrent(missed)).toBe(false)
        await expect(batch.read(PathSpec.fromStrPath('/db/a'))).resolves.toBeNull()
        expect(mount.store.files.get('/a')).toEqual(encode('changed'))
      })
    } finally {
      await ws.close()
    }
  },
)

it.each(['rg', 'grep -r'])('%s observes writes during candidate collection', async (command) => {
  const mount = new IndexedRAM([hit('/db/a', 'a', 'apple OLD\n')])
  mount.store.files.set('/a', encode('apple OLD\n'))
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] })
  mount.beforeYield = async () => {
    await ws.vfs.write('/db/a', encode('apple NEW\n'))
    await ws.vfs.write('/db/b', encode('apple added\n'))
  }
  try {
    const result = await ws.shell(`${command} -i apple /db`)
    // The writes land while the mount searches, so it is asked once more.
    expect(mount.searches).toBe(2)
    expect(stdoutStr(result)).toBe('/db/a:apple NEW\n/db/b:apple added\n')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it('asks the search again when a cache drop lands while it runs', async () => {
  const mount = new IndexedRAM([hit('/db/a', 'a', 'apple\n')])
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': mount })
  let dropped = false
  mount.beforeYield = async () => {
    if (dropped) return
    dropped = true
    await ws.registry.dropCaches(null)
  }
  try {
    const result = await ws.shell('rg -l apple /db')
    expect(mount.searches).toBe(2)
    expect(stdoutStr(result)).toBe('/db/a\n')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it.each([
  ['below', 1],
  ['above', 2],
])('asks a paged search again only after a change %s its folder', async (where, searches) => {
  const mount = Object.assign(new IndexedRAM([hit('/db/a', 'a', 'apple\n')]), {
    searchInWalkOrder: true,
  })
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] })
  let landed = false
  mount.beforeYield = async () => {
    if (landed) return
    landed = true
    if (where === 'below') await ws.vfs.write('/db/b', 'new\n')
    else await ws.registry.dropCaches(null)
  }
  try {
    const result = await ws.shell('rg -l apple /db')
    expect(stdoutStr(result)).toBe('/db/a\n')
    expect([result.exitCode, mount.searches]).toEqual([0, searches])
  } finally {
    await ws.close()
  }
})

type BatchReadRest = [unknown, unknown, unknown, unknown]
type BatchReadCall = (path: PathSpec, ...rest: BatchReadRest) => Promise<unknown>

class BareHits extends IndexedRAM {
  readonly groups: string[][] = []
  error: Error | null = null
  revision: string | null = null

  constructor(
    hits: FileEntry[],
    private readonly data: ReadonlyMap<string, string>,
  ) {
    super(hits)
  }

  override async *readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead | MissingPathError> {
    this.groups.push(paths.map((p) => p.virtual))
    await Promise.resolve()
    if (this.error !== null) throw this.error
    for (const path of paths) {
      const data = this.data.get(path.virtual)
      if (data === undefined) {
        yield new MissingPathError(path)
        continue
      }
      const bytes = encode(data)
      yield this.revision === null
        ? { path, data: bytes }
        : {
            path,
            data: bytes,
            stat: new FileStat({
              name: path.virtual.split('/').at(-1) ?? '',
              type: FileType.FILE,
              size: bytes.byteLength,
              revision: this.revision,
            }),
          }
    }
  }
}

function bare(key: string, size = 6, revision: string | null = null): FileEntry {
  return {
    path: PathSpec.fromStrPath(`/db/${key}`, key),
    stat: new FileStat({ name: key.split('/').at(-1) ?? '', type: FileType.FILE, size, revision }),
  }
}

it('reads search hits that came without their bytes together', async () => {
  const [a, b, c, d] = (['a', 'b', 'c', 'd'] as const).map((key) =>
    PathSpec.fromStrPath(`/db/${key}`),
  ) as [PathSpec, PathSpec, PathSpec, PathSpec]
  const mount = new BareHits(
    ['a', 'b', 'c', 'd'].map((key) => bare(key)),
    new Map([a, b, c].map((path) => [path.virtual, 'apple\n'])),
  )
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(b)).resolves.toEqual(encode('apple\n'))
      // d is gone: reading it asks once more, with the bytes the first read
      // held but did not serve yet, and the walk reads it alone.
      await expect(batch.read(d)).resolves.toBeNull()
      await expect(batch.read(a)).resolves.toEqual(encode('apple\n'))
      await expect(batch.read(c)).resolves.toEqual(encode('apple\n'))
      await expect(batch.read(d)).resolves.toBeNull()
      expect(mount.groups).toEqual([
        [b.virtual, c.virtual, d.virtual, a.virtual],
        [d.virtual, a.virtual, c.virtual],
      ])
    })
  } finally {
    await ws.close()
  }
})

it('leaves search hits to single reads when their batch fails', async () => {
  const [a, b] = (['a', 'b'] as const).map((key) => PathSpec.fromStrPath(`/db/${key}`)) as [
    PathSpec,
    PathSpec,
  ]
  const mount = new BareHits([bare('a'), bare('b')], new Map())
  const denied = eacces(a, 'denied')
  mount.error = denied
  const ws = new Workspace({ '/db': mount })
  const logs = captureLogs()
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(a)).resolves.toBeNull()
      await expect(batch.read(b)).resolves.toBeNull()
    })
    expect(mount.groups).toEqual([[a.virtual, b.virtual]])
    expect(
      logs.records.filter((record) => record.name === 'mirage.workspace.dispatcher.dispatcher'),
    ).toEqual([
      {
        name: 'mirage.workspace.dispatcher.dispatcher',
        level: 'debug',
        message: 'hits on /db read one by one',
        error: denied,
      },
    ])
  } finally {
    logs.restore()
    await ws.close()
  }
})

it('reads search hits in windows a held read-ahead fits', async () => {
  const names = Array.from({ length: 70 }, (_, index) => `f${String(index).padStart(2, '0')}`)
  const large = 'apple\n'.padEnd(600_000, '.')
  const data = new Map(names.map((name) => [`/db/${name}`, 'apple\n']))
  data.set('/db/mx', large)
  data.set('/db/my', large)
  const mount = new BareHits(
    [
      ...names.map((name) => bare(name)),
      bare('big', READ_AHEAD_BYTES + 1),
      ...['mx', 'my'].map((name) => bare(name, large.length)),
    ],
    data,
  )
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      for (const name of [...names, 'mx', 'my']) {
        const path = PathSpec.fromStrPath(`/db/${name}`)
        const bytes = await batch.read(path)
        // Compared as text: a deep compare of each byte of the large files
        // is slow under coverage.
        expect(bytes === null ? null : new TextDecoder().decode(bytes)).toBe(data.get(path.virtual))
      }
      // No window holds big, so its own read reads it.
      await expect(batch.read(PathSpec.fromStrPath('/db/big'))).resolves.toBeNull()
      expect(mount.groups).toEqual([
        names.slice(0, 64).map((name) => `/db/${name}`),
        [...names.slice(64).map((name) => `/db/${name}`), '/db/mx'],
        ['/db/my'],
      ])
    })
  } finally {
    await ws.close()
  }
})

it('fetches no hit bytes while a policy watches reads', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits([bare('a')], new Map([[a.virtual, 'apple\n']]))
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      ws.policies.add({ postVfs: () => Promise.resolve(null) })
      await expect(batch.read(a)).resolves.toBeNull()
      expect(mount.groups).toEqual([])
    })
  } finally {
    await ws.close()
  }
})

it('keeps the row a hit read answers with', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits([bare('a', 6, 'v1')], new Map([[a.virtual, 'apple v2\n']]))
  mount.revision = 'v2'
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const [, records] = await recordingScope(async () => {
        const batch = await search(ws, '/db')
        await expect(batch.read(a)).resolves.toEqual(encode('apple v2\n'))
      })
      const reads = records.filter((record) => record.op === 'read')
      expect(reads.map((record) => [record.path, record.revision])).toEqual([[a.virtual, 'v2']])
    })
  } finally {
    await ws.close()
  }
})

it('asks no more once a policy lands while the search runs', async () => {
  const mount = new IndexedRAM([hit('/db/a', 'a', 'apple\n')])
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': mount })
  mount.beforeYield = async () => {
    if (mount.searches !== 1) return
    await ws.registry.dropCaches(null)
    ws.policies.add({ postVfs: () => Promise.resolve(null) })
  }
  try {
    const result = await ws.shell('rg -l apple /db')
    expect(mount.searches).toBe(1)
    expect(stdoutStr(result)).toBe('/db/a\n')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it('fetches no hit past the walk limit', async () => {
  const names = Array.from({ length: 6 }, (_, index) => `f${String(index)}`)
  const mount = new BareHits(
    names.map((name) => bare(name)),
    new Map(names.map((name) => [`/db/${name}`, 'apple\n'])),
  )
  mount.walkLimit = 3
  const ws = new Workspace({ '/db': mount })
  try {
    const result = await ws.shell('grep -rl apple /db')
    expect([result.exitCode, stdoutStr(result), stderrStr(result)]).toEqual([
      2,
      '/db/f0\n/db/f1\n/db/f2\n',
      'grep: /db: stopped after 3 files (walk_limit); narrow the path\n',
    ])
    // The walk stops at its third file, so no read reaches past it.
    expect(mount.groups).toEqual([['/db/f0', '/db/f1', '/db/f2']])
  } finally {
    await ws.close()
  }
})

it('fetches search hits in the order the walk reads them', async () => {
  const keys = ['a/one', 'a.txt', 'b.txt']
  const mount = new BareHits(
    keys.map((key) => bare(key)),
    new Map(keys.map((key) => [`/db/${key}`, 'apple\n'])),
  )
  mount.store.dirs.add('/a')
  for (const key of keys) mount.store.files.set(`/${key}`, encode('apple\n'))
  mount.walkLimit = 2
  const ws = new Workspace({ '/db': mount })
  try {
    const result = await ws.shell('grep -rl apple /db')
    expect([result.exitCode, stdoutStr(result), stderrStr(result)]).toEqual([
      2,
      '/db/a/one\n/db/a.txt\n',
      'grep: /db: stopped after 2 files (walk_limit); narrow the path\n',
    ])
    // A walk reads a/one before a.txt, though a.txt sorts first.
    expect(mount.groups).toEqual([['/db/a/one', '/db/a.txt']])
  } finally {
    await ws.close()
  }
})

it('asks no more once a policy speaks for the session while the search runs', async () => {
  class Later implements Policy, SessionScopedMixin {
    readonly [SESSION_SCOPED] = true as const
    on = false
    wantsFor(method: string): Promise<boolean> {
      return Promise.resolve(this.on && method === 'postVfs')
    }
    postVfs(): Promise<null> {
      return Promise.resolve(null)
    }
  }

  const later = new Later()
  const mount = new IndexedRAM([hit('/db/a', 'a', 'apple\n')])
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': mount }, { policies: [later] })
  mount.beforeYield = async () => {
    if (mount.searches !== 1 || later.on) return
    later.on = true
    await ws.registry.dropCaches(null)
  }
  try {
    const result = await ws.shell('rg -l apple /db')
    expect(mount.searches).toBe(1)
    expect(stdoutStr(result)).toBe('/db/a\n')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it('fetches nothing once a policy lands while the hits are admitted', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits(
    ['a', 'b', 'c'].map((key) => bare(key)),
    new Map(['a', 'b', 'c'].map((key) => [`/db/${key}`, 'apple\n'])),
  )
  const ws = new Workspace({ '/db': mount })
  const dispatcher = (ws as unknown as { dispatcher: { batchReadCall: BatchReadCall } }).dispatcher
  const admit = dispatcher.batchReadCall.bind(dispatcher)
  const admitted: string[] = []
  const spy = vi
    .spyOn(dispatcher, 'batchReadCall')
    .mockImplementation(async (path: PathSpec, ...rest: BatchReadRest) => {
      admitted.push(path.virtual)
      if (admitted.length === 2) ws.policies.add({ postVfs: () => Promise.resolve(null) })
      return await admit(path, ...rest)
    })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(a)).resolves.toBeNull()
    })
    expect(admitted).toEqual(['/db/a', '/db/b', '/db/c'])
    expect(mount.groups).toEqual([])
  } finally {
    spy.mockRestore()
    await ws.close()
  }
})

it('fetches nothing once a policy lands after the last check', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits(
    ['a', 'b', 'c'].map((key) => bare(key)),
    new Map(['a', 'b', 'c'].map((key) => [`/db/${key}`, 'apple\n'])),
  )
  const ws = new Workspace({ '/db': mount })
  const dispatcher = (ws as unknown as { dispatcher: { batchReadCall: BatchReadCall } }).dispatcher
  const admit = dispatcher.batchReadCall.bind(dispatcher)
  const ask = ws.policies.wantsFor.bind(ws.policies)
  const admitted: string[] = []
  const landed: string[] = []
  const admitting = vi
    .spyOn(dispatcher, 'batchReadCall')
    .mockImplementation(async (path: PathSpec, ...rest: BatchReadRest) => {
      admitted.push(path.virtual)
      return await admit(path, ...rest)
    })
  const asking = vi
    .spyOn(ws.policies, 'wantsFor')
    .mockImplementation(async (method: PolicyMethod, sessionId: string) => {
      const wanted = await ask(method, sessionId)
      // The last check answers no, and a policy lands right after it.
      if (method === 'postVfs' && admitted.length === 3 && landed.length === 0) {
        landed.push(method)
        ws.policies.add({ postVfs: () => Promise.resolve(null) })
      }
      return wanted
    })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(a)).resolves.toBeNull()
    })
    expect(landed).toEqual(['postVfs'])
    expect(mount.groups).toEqual([])
  } finally {
    admitting.mockRestore()
    asking.mockRestore()
    await ws.close()
  }
})

it('leaves denied reads to the walk', async () => {
  const mount = new IndexedRAM([hit('/db/a', 'a')])
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': mount })
  try {
    ws.createSession('limited', {
      profile: SessionProfile({
        commands: { '*': { decision: 'deny', reason: 'sealed', paths: ['/db/b'] } },
      }),
    })
    const result = await ws.shell('rg -i apple /db', { sessionId: 'limited' })
    expect(stdoutStr(result)).toBe('/db/a:apple\n')
    expect(stderrStr(result)).toContain('Permission denied')
    expect(result.exitCode).toBe(2)
    expect(mount.searches).toBe(0)
  } finally {
    await ws.close()
  }
})

async function* alternateStream(): AsyncIterable<Uint8Array> {
  yield Promise.resolve(encode('apple rendered\n'))
}

class AlternateRAM extends IndexedRAM {
  override commands() {
    return [genericReading('grep', { vfs: this.name, stream: alternateStream })]
  }
}

it('respects the command’s own stream', async () => {
  const mount = new AlternateRAM([])
  mount.store.files.set('/a', encode('raw'))
  const ws = new Workspace({ '/db': mount })
  try {
    const result = await ws.shell('grep -ri apple /db')
    expect(stdoutStr(result)).toBe('/db/a:apple rendered\n')
    expect(mount.searches).toBe(0)
  } finally {
    await ws.close()
  }
})

it('disables pruning and inline reads after invalid index keys', async () => {
  const mount = new IndexedRAM([
    hit('/db/a', 'a'),
    hit('/db/other', '../other'),
    hit('/db/b', 'b\0'),
  ])
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      expect(batch.paths).toEqual(new Set(['/db/a']))
      expect(batch.coversTree).toBe(false)
      expect(batch.candidatesCurrent(PathSpec.fromStrPath('/db/b'))).toBe(false)
      await expect(batch.read(PathSpec.fromStrPath('/db/a'))).resolves.toBeNull()
    })
  } finally {
    await ws.close()
  }
})

it('never serves a link loop or an oversized body', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new IndexedRAM([
    hit('/db/loop', 'loop'),
    { path: PathSpec.fromStrPath('/db/a', 'a'), content: new Uint8Array(1025) },
    hit('/db/b', 'b'),
  ])
  const ws = new Workspace({ '/db': [mount, MountMode.WRITE] })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      await ws.vfs.symlink('/db/loop', '/db/loop')
      const batch = await search(ws, '/db')
      expect(batch.paths).toEqual(new Set(['/db/a', '/db/b']))
      expect(batch.coversTree).toBe(false)
      await expect(batch.read(a)).resolves.toBeNull()
      await expect(batch.stat(a)).resolves.toBeNull()
      await expect(batch.read(PathSpec.fromStrPath('/db/b'))).resolves.toEqual(encode('apple'))
    })
  } finally {
    await ws.close()
  }
})

it('gives pending outputs precedence over indexed bytes', async () => {
  const keys = ['a', 'b', 'c', 'd']
  const [a, b, c, d] = keys.map((key) => PathSpec.fromStrPath('/db/' + key)) as [
    PathSpec,
    PathSpec,
    PathSpec,
    PathSpec,
  ]
  const ws = new Workspace({ '/db': new IndexedRAM(keys.map((key) => hit('/db/' + key, key))) })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      expect(batch.coversTree).toBe(true)
      const stage = new Stage(new StagedRoom(1 << 20))
      stage.hold(a, '/db/', encode('pending'), null)
      await bindCaller({ ...currentCaller(), stage }, async () => {
        expect(batch.coversTree).toBe(false)
        await expect(batch.read(a)).resolves.toBeNull()
        await expect(batch.read(b)).resolves.toEqual(encode('apple'))
      })
      await bindCaller(
        {
          ...currentCaller(),
          outputFile: b.virtual,
          streamed: [
            {
              descriptions: () => [new FileDescription(c)],
              hold: () => Promise.reject(new Error('unexpected flush')),
            },
          ],
        },
        async () => {
          expect(batch.coversTree).toBe(false)
          await expect(batch.read(b)).resolves.toBeNull()
          await expect(batch.read(c)).resolves.toBeNull()
          await expect(batch.read(d)).resolves.toEqual(encode('apple'))
        },
      )
    })
  } finally {
    await ws.close()
  }
})

class BatchRAM extends RAMVFS {
  readonly groups: string[][] = []

  override async *readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    this.groups.push(paths.map((p) => p.virtual))
    for (const path of paths) {
      await Promise.resolve()
      if (path.vfsPath === 'bad') throw new TypeError('invalid batch')
      yield { path: PathSpec.fromStrPath(path.virtual, 'wrong'), data: encode('wrong') }
      yield { path, data: encode('apple') }
    }
  }
}

it('admits only safe names to a batch and rechecks policy', async () => {
  const mount = new BatchRAM()
  const ws = new Workspace({ '/db': mount, '/other': new RAMVFS() })
  const a = PathSpec.fromStrPath('/db/a')
  const pinned = PathSpec.fromStrPath('/db/pinned')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'read' }), async () => {
      ws.namespace.mountFor('/db').revisions.set(pinned.virtual, 'v1')
      const offered = await ws.dispatch('read_many', a.virtual, [], {
        paths: [a, pinned, PathSpec.fromStrPath('/db/d/'), PathSpec.fromStrPath('/other/b')],
      })
      if (!(offered instanceof FileBatch)) throw new Error('expected a read batch')
      expect(offered.paths).toEqual(new Set([a.virtual]))
      await expect(offered.read(a)).resolves.toEqual(encode('apple'))
      expect(offered.coversTree).toBe(false)
      await expect(ws.dispatch('read_many', pinned.virtual)).resolves.toBeNull()
      ws.policies.add({ postVfs: () => Promise.resolve(null) })
      await expect(offered.read(a)).resolves.toBeNull()
      await expect(ws.dispatch('read_many', a.virtual)).resolves.toBeNull()
      expect(mount.groups).toEqual([[a.virtual]])
    })
  } finally {
    await ws.close()
  }
})

it('handles unsupported mounts and surfaces backend bugs', async () => {
  const ws = new Workspace({ '/db': new BatchRAM(), '/other': new RAMVFS() })
  try {
    await expect(ws.dispatch('read_many', '/other/a')).resolves.toBeNull()
    await expect(ws.dispatch('search_files', '/other/a', [APPLE_QUERY])).resolves.toBeNull()
    await expect(ws.dispatch('read_many', '/db/bad')).rejects.toThrow('invalid batch')
  } finally {
    await ws.close()
  }
})

it('prefers the cached body over new index data', async () => {
  const mount = new IndexedRAM([hit('/db/a', 'a')])
  Object.assign(mount, { cachesReads: true })
  mount.store.files.set('/a', encode('saved'))
  const ws = new Workspace({ '/db': mount }, { cache: {} })
  const path = PathSpec.fromStrPath('/db/a')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      await expect(ws.vfs.read(path.virtual)).resolves.toEqual(encode('saved'))
      const batch = await search(ws, '/db')
      expect(batch.coversTree).toBe(false)
      await expect(batch.read(path)).resolves.toBeNull()
      await expect(ws.vfs.read(path.virtual)).resolves.toEqual(encode('saved'))
    })
  } finally {
    await ws.close()
  }
})

it('disables files_containing misses for a pinned revision', async () => {
  class ContainingIndex extends RAMVFS {
    override filesContaining(): Promise<PathSpec[]> {
      return Promise.resolve([])
    }
  }
  const ws = new Workspace({ '/db': new ContainingIndex() })
  const candidates = () =>
    ws.dispatch('files_containing', '/db', ['apple'], {
      whole_word: false,
      ignore_case: false,
    })
  try {
    await expect(candidates()).resolves.toEqual([])
    ws.namespace.mountFor('/db').revisions.set('/db/pinned', 'v1')
    await expect(candidates()).resolves.toBeNull()
  } finally {
    await ws.close()
  }
})

it('skips staged files before requesting a batch from the root mount', async () => {
  const mount = new BatchRAM()
  const ws = new Workspace({ '/': mount })
  const a = PathSpec.fromStrPath('/a')
  const b = PathSpec.fromStrPath('/b')
  const stage = new Stage(new StagedRoom(1 << 20))
  stage.hold(a, '/', encode('pending'), null)
  const session = new SessionState({ sessionId: 'read' })
  try {
    await bindCaller({ ...currentCaller(), stage, session }, async () => {
      const batch = await ws.dispatch('read_many', a.virtual, [], { paths: [b] })
      if (!(batch instanceof FileBatch)) throw new Error('expected a read batch')
      expect(mount.groups).toEqual([[b.virtual]])
      await expect(batch.read(a)).resolves.toBeNull()
      await expect(batch.read(b)).resolves.toEqual(encode('apple'))
    })
  } finally {
    await ws.close()
  }
})

it.each([false, true])('rechecks batch misses after writes (complete=%s)', async (complete) => {
  class MissingRAM extends RAMVFS {
    override readonly readManyComplete = complete

    override async *readMany(paths: readonly PathSpec[]): AsyncIterable<MissingPathError> {
      if (this.readManyComplete) return
      for (const path of paths) {
        await Promise.resolve()
        yield new MissingPathError(path)
      }
    }
  }

  const ws = new Workspace({
    '/db': [new MissingRAM(), MountMode.WRITE],
    '/db/virtual/child': new RAMVFS(),
  })
  const virtual = PathSpec.fromStrPath('/db/virtual')
  const missing = PathSpec.fromStrPath('/db/missing')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'read' }), async () => {
      const batch = await ws.dispatch('read_many', virtual.virtual, [], { paths: [missing] })
      if (!(batch instanceof FileBatch)) throw new Error('expected a read batch')
      await expect(batch.stat(virtual)).resolves.toBeNull()
      await expect(batch.read(virtual)).resolves.toBeNull()
      await expect(batch.stat(missing)).rejects.toHaveProperty('code', 'ENOENT')
      await expect(batch.read(missing)).rejects.toHaveProperty('code', 'ENOENT')
      const out = await ws.shell('cat /db/virtual')
      expect(new TextDecoder().decode(out.stderr)).toBe('cat: /db/virtual: Is a directory\n')
      expect(out.exitCode).toBe(1)

      await ws.vfs.write(missing.virtual, encode('landed'))
      await expect(batch.stat(missing)).resolves.toBeNull()
      await expect(batch.read(missing)).resolves.toBeNull()
    })
  } finally {
    await ws.close()
  }
})
