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
import { stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Stage, StagedRoom } from '../../cache/staged/stage.ts'
import { genericReading } from '../../commands/builtin/generic_bind/factory.ts'
import { bindCaller, currentCaller, setCurrentSession } from '../../context/session_context.ts'
import { enoent } from '../../errors/fs.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { recordingScope } from '../../observe/context.ts'
import { FileDescription } from '../../shell/descriptors.ts'
import {
  FileChangeKind,
  type FileEntry,
  FileEvent,
  type FileSearchQuery,
  FileStat,
  MountMode,
  PathSpec,
} from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { FileSearchControls } from '../../vfs/types.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import {
  BatchCollector,
  FileBatch,
  SEARCH_PAGE_BYTES,
  SearchCursor,
  SearchRowsHeld,
} from './search_batch.ts'
import {
  IndexedRAM,
  encode,
  APPLE_QUERY,
  hit,
  search,
} from '../../../tests/workspace/fixtures/search_hits.ts'

/** A promise to wait on, and what settles it. */
function gate<T = undefined>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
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

// Twin of test_a_search_outlives_a_hosts_own_drop.
it.each([false, true])(
  "keeps a search the host's own drop lands on, a page at a time: %s",
  async (paged) => {
    const mount = Object.assign(new IndexedRAM([hit('/db/a', 'a', 'apple\n')]), {
      searchInWalkOrder: paged,
    })
    mount.store.files.set('/a', encode('apple\n'))
    mount.store.files.set('/b', encode('other\n'))
    const ws = new Workspace({ '/db': mount })
    const searching = gate()
    const dropped = gate()
    mount.beforeYield = () => {
      searching.resolve(undefined)
      return dropped.promise
    }
    try {
      const running = ws.shell('rg -l apple /db')
      await searching.promise
      await ws.registry.dropCaches(null)
      dropped.resolve(undefined)
      const result = await running
      expect(stdoutStr(result)).toBe('/db/a\n')
      expect([result.exitCode, mount.searches]).toEqual([0, 1])
      // What was asked for before the drop is no later line's.
      await ws.shell('rg -l apple /db')
      expect(mount.searches).toBe(2)
    } finally {
      await ws.close()
    }
  },
)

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
