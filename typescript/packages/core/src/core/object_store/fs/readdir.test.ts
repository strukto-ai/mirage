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
import { DirListing, type FileStat, FileType } from '../../../types.ts'
import { onLog } from '../../../test-utils.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import {
  codeOf,
  FakeAccessor,
  FakeStore,
  makeDriver,
  spec,
} from '../../../../tests/core/object_store/fakes.ts'
import { makeReaddir, makeReadTree, makeWalkTree, walkKey } from './readdir.ts'

const accessor = new FakeAccessor()

describe('object_store readdir', () => {
  it('lists files and collapsed dirs', async () => {
    const store = new FakeStore({ 'a.txt': 'hi', 'dir/f.txt': 'x', 'dir/sub/g': 'y' })
    const readdir = makeReaddir(makeDriver(store))
    const rows = (await readdir(accessor, spec('/'))) as FileStat[]
    expect(rows.map((row) => [row.name, row.type, row.size])).toEqual([
      ['a.txt', FileType.FILE, 2],
      ['dir', FileType.DIRECTORY, null],
    ])
  })

  it('lists a name that is a key and a prefix as a directory', async () => {
    const store = new FakeStore({ csv: 'file', 'csv/inner.txt': 'x' })
    const rows = (await makeReaddir(makeDriver(store))(accessor, spec('/'))) as FileStat[]
    expect(rows.map((row) => [row.name, row.type])).toEqual([['csv', FileType.DIRECTORY]])
  })

  it('reads a marker-only directory as empty, not missing', async () => {
    const store = new FakeStore({ 'empty/': '' })
    const readdir = makeReaddir(makeDriver(store))
    await expect(readdir(accessor, spec('/empty'))).resolves.toEqual([])
  })

  it('reports ENOENT for a missing path', async () => {
    const store = new FakeStore({ 'a.txt': 'hi' })
    const readdir = makeReaddir(makeDriver(store))
    await expect(codeOf(readdir(accessor, spec('/never')))).resolves.toBe('ENOENT')
  })

  it('reports ENOTDIR on a file', async () => {
    const store = new FakeStore({ 'a.txt': 'hi' })
    const readdir = makeReaddir(makeDriver(store))
    await expect(codeOf(readdir(accessor, spec('/a.txt')))).resolves.toBe('ENOTDIR')
  })

  // Mirrors python's test_readdir_names_a_refused_probe_as_typed.
  it.each([
    [['rd/b.txt'], '/rd/b.txt/x'],
    [['rd/'], '/rd/x'],
  ])('names a refused probe as typed: %j', async (refused, path) => {
    const store = new FakeStore({ 'rd/b.txt': 'x' })
    for (const key of refused) store.refused.add(key)
    const readdir = makeReaddir(makeDriver(store))
    await expect(readdir(accessor, spec(path))).rejects.toMatchObject({
      code: 'EACCES',
      message: '/mnt' + path,
    })
  })

  it('does not raise on the root of an empty store', async () => {
    const readdir = makeReaddir(makeDriver(new FakeStore()))
    await expect(readdir(accessor, spec('/'))).resolves.toEqual([])
  })

  // Twin of test_readdir_warns_past_the_listing_size_it_expects.
  it('warns past the listing size it expects', async () => {
    const driver = {
      ...makeDriver(new FakeStore({ 'dir/a': 'x', 'dir/b': 'x', 'dir/c': 'x' })),
      scopeError: 2,
    }
    const warn = vi.fn()
    const stopLog = onLog('mirage.core.object_store.fs.readdir', 'warn', warn)
    try {
      expect(await makeReaddir(driver)(accessor, spec('/dir'))).toHaveLength(3)
      expect(warn.mock.calls).toEqual([
        [`${driver.vfs} readdir: /mnt/dir returned 3 entries (limit 2)`],
      ])
      warn.mockClear()
      expect(await makeReaddir({ ...driver, scopeError: 3 })(accessor, spec('/dir'))).toHaveLength(
        3,
      )
      expect(warn).not.toHaveBeenCalled()
    } finally {
      stopLog()
    }
  })
})

// Mirrors the make_read_tree tests in test_readdir.py.
describe('object_store makeReadTree', () => {
  it('answers each entry and implied directory', async () => {
    const store = new FakeStore({ 'a.txt': 'hi', 'dir/sub/f.txt': 'x', '/': '' })
    const found = await makeReadTree(makeDriver(store))(accessor, spec('/'))
    expect([...(found ?? new Map()).keys()].sort()).toEqual([
      '',
      'a.txt',
      'dir',
      'dir/sub',
      'dir/sub/f.txt',
    ])
    expect(found?.get('dir/sub/f.txt')?.size).toBe(1)
    expect(found?.get('dir')?.type).toBe(FileType.DIRECTORY)
    expect(found?.get('')?.type).toBe(FileType.DIRECTORY)
  })

  // Twin of test_tree_answers_a_nested_marker_as_its_directory.
  it('answers a nested marker as its directory', async () => {
    const store = new FakeStore({ 'dir/': '', 'dir/empty/': '' })
    const found = await makeReadTree(makeDriver(store))(accessor, spec('/dir'))
    expect(
      [...(found ?? new Map<string, FileStat>())].map(([rel, row]) => [rel, row.type]),
    ).toEqual([
      ['empty', FileType.DIRECTORY],
      ['', FileType.DIRECTORY],
    ])
  })

  it.each([
    ['file-and-prefix', { 'dir/a': 'f', 'dir/a/b.txt': 'x' }],
    ['empty-segment', { 'dir/a//b.txt': 'x' }],
  ])('declines what readdir lists its own way: %s', async (_label, objects) => {
    const readTree = makeReadTree(makeDriver(new FakeStore(objects)))
    await expect(readTree(accessor, spec('/dir'))).resolves.toBeNull()
  })

  it('declines a row without a size', async () => {
    const driver = {
      ...makeDriver(new FakeStore({ 'dir/a.txt': 'x' })),
      // eslint-disable-next-line @typescript-eslint/require-await
      listSubtree: async function* () {
        yield { key: 'dir/a.txt' }
      },
    }
    await expect(makeReadTree(driver)(accessor, spec('/dir'))).resolves.toBeNull()
  })

  // Twin of test_tree_answers_none_past_a_walks_limit.
  it('answers null past a walk limit', async () => {
    const store = new FakeStore(
      Object.fromEntries([0, 1, 2, 3, 4].map((i) => [`dir/f${String(i)}.txt`, 'x'])),
    )
    const readTree = makeReadTree(makeDriver(store))
    await expect(readTree(accessor, spec('/dir'), 3)).resolves.toBeNull()
    expect((await readTree(accessor, spec('/dir'), 5))?.size).toBe(6)
  })
})

// Twin of test_readdir_stops_at_a_walks_limit_and_marks_the_listing_partial.
it('stops a listing at a walk limit and marks it partial', async () => {
  const store = new FakeStore(
    Object.fromEntries([0, 1, 2, 3, 4].map((i) => [`f${String(i)}.txt`, 'x'])),
  )
  const pulled: string[] = []
  const driver = makeDriver(store)
  async function* counted(conn: FakeStore, pfx: string) {
    for await (const child of driver.listChildren(conn, pfx)) {
      pulled.push(child.key)
      yield child
    }
  }
  const readdir = makeReaddir({ ...driver, listChildren: counted })
  const out = await readdir(accessor, spec('/'), 2)
  expect(out instanceof DirListing && out.partial).toBe(true)
  expect((out as DirListing).entries.map((row) => row.name)).toEqual(['f0.txt', 'f1.txt'])
  expect(pulled).toEqual(['f0.txt', 'f1.txt', 'f2.txt'])
  expect((await readdir(accessor, spec('/'), 5)) as FileStat[]).toHaveLength(5)
})

// Twin of test_a_walks_limit_counts_a_name_both_key_and_prefix_once.
it('counts a name that is a key and a prefix once toward a walk limit', async () => {
  const keys = ['a', 'a/x', 'b', 'b/x', 'c', 'd']
  const store = new FakeStore(Object.fromEntries(keys.map((k) => [k, 'x'])))
  const out = (await makeReaddir(makeDriver(store))(accessor, spec('/'), 3)) as DirListing
  expect(out.entries.map((row) => row.name)).toEqual(['a', 'b', 'c'])
})

// Twin of test_a_cut_listing_stops_at_a_kept_directorys_next_row.
it("stops a cut listing at a kept directory's next row", async () => {
  const keys = ['a', 'c', ...[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => `b/${String(i)}`)]
  const store = new FakeStore(Object.fromEntries(keys.map((k) => [k, 'x'])))
  const pulled: string[] = []
  const driver = makeDriver(store)
  async function* counted(conn: FakeStore, pfx: string) {
    for await (const child of driver.listChildren(conn, pfx)) {
      pulled.push(child.key)
      yield child
    }
  }
  const out = (await makeReaddir({ ...driver, listChildren: counted })(
    accessor,
    spec('/'),
    2,
  )) as DirListing
  expect(out.entries.map((row) => row.name)).toEqual(['a', 'b'])
  expect(pulled).toEqual(['a', 'b', 'b'])
})

// Twin of test_a_listing_that_skips_a_name_past_its_limit_is_partial.
it('marks a listing that skips a name past its limit partial', async () => {
  const store = new FakeStore(Object.fromEntries(['a', 'b', 'b.conf'].map((k) => [k, 'x'])))
  const out = await makeReaddir(makeDriver(store))(accessor, spec('/'), 2)
  expect(out instanceof DirListing && out.partial).toBe(true)
  expect((out as DirListing).entries.map((row) => row.name)).toEqual(['a', 'b'])
})

// Twin of test_a_cut_listing_reads_on_until_a_kept_file_proves_a_directory.
it('reads a cut listing on until a kept file proves a directory', async () => {
  const store = new FakeStore(Object.fromEntries(['a', 'b', 'b/x', 'c'].map((k) => [k, 'x'])))
  const out = await makeReaddir(makeDriver(store))(accessor, spec('/'), 2)
  expect(out instanceof DirListing && out.partial).toBe(true)
  expect((out as DirListing).entries.map((row) => [row.name, row.type])).toEqual([
    ['a', FileType.FILE],
    ['b', FileType.DIRECTORY],
  ])
})

async function walked(
  walkTree: ReturnType<typeof makeWalkTree<FakeAccessor, FakeStore>>,
  path: string,
): Promise<[string, FileStat][]> {
  const out: [string, FileStat][] = []
  for await (const batch of walkTree(accessor, spec(path))) out.push(...batch)
  return out
}

describe('object_store makeWalkTree', () => {
  it.each(['a', 'a!0'])('orders a late prefix %s before a capped run', async (folder) => {
    const keys = ['a!0-0', 'a!0-1', 'a!0-2', folder + '/x']
    const driver = makeDriver(new FakeStore(Object.fromEntries(keys.map((k) => ['d/' + k, '']))))
    const walk = makeWalkTree(driver)
    expect(await codeOf(walk(accessor, spec('/d'), 2)[Symbol.asyncIterator]().next())).toBe(
      'ENOTSUP',
    )
    const listed = (await makeReaddir(driver)(accessor, spec('/d'), 2)) as DirListing
    expect(listed.partial).toBe(true)
    expect(listed.entries.map((row) => [row.name, row.type])).toEqual([
      [folder, FileType.DIRECTORY],
      ['a!0-0', FileType.FILE],
    ])
  })

  it('uses one listing for many late prefixes', async () => {
    const stem = 'a' + '-'.repeat(1000)
    const keys = [...[0, 1, 2, 3].map((n) => stem + String(n)), stem.slice(0, 900) + '/x', 'a/x']
    const driver = makeDriver(new FakeStore(Object.fromEntries(keys.map((k) => [k, '']))))
    const probePrefix = vi.fn(driver.probePrefix)
    const listed = (await makeReaddir({ ...driver, probePrefix })(
      accessor,
      spec('/'),
      3,
    )) as DirListing
    expect(listed.partial).toBe(true)
    expect(listed.entries.map((row) => [row.name, row.type])).toEqual([
      ['a', FileType.DIRECTORY],
      [stem.slice(0, 900), FileType.DIRECTORY],
      [stem + '0', FileType.FILE],
    ])
    expect(probePrefix).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'keeps the parent listing after a refused child probe (present %s)',
    async (present) => {
      const keys = ['a-0', 'a-1', 'a-2', 'b']
      if (present) keys.push('a/x')
      const store = new FakeStore(Object.fromEntries(keys.map((k) => [k, ''])))
      store.refused.add('a/')
      const listed = (await makeReaddir(makeDriver(store))(accessor, spec('/'), 2)) as DirListing
      expect(listed.partial).toBe(true)
      expect(listed.entries.map((row) => row.name)).toEqual(present ? ['a', 'a-0'] : ['a-0', 'a-1'])
    },
  )

  it('stops a prefix scan at the first confirming row', async () => {
    const files = ['a--0', 'a--1', 'a--2', 'a--3']
    const keys = [...files, ...Array.from({ length: 100 }, (_, i) => 'a/x' + String(i))]
    const driver = makeDriver(new FakeStore(Object.fromEntries(keys.map((k) => [k, '']))))
    const pulled: string[] = []
    async function* counted(conn: FakeStore, pfx: string) {
      for await (const child of driver.listChildren(conn, pfx)) {
        pulled.push(child.key)
        yield child
      }
    }
    const read = makeReaddir({ ...driver, listChildren: counted })
    const listed = (await read(accessor, spec('/'), 3)) as DirListing
    expect(listed.partial).toBe(true)
    expect(listed.entries.map((row) => row.name)).toEqual(['a', 'a--0', 'a--1'])
    expect(pulled).toEqual([...files, 'a'])
  })

  it('checks for an unseen directory at the cutoff', async () => {
    const keys = ['a!0', 'a!1', 'a.0', 'a/z']
    const walk = makeWalkTree(
      makeDriver(new FakeStore(Object.fromEntries(keys.map((k) => [k, ''])))),
    )
    expect(await codeOf(walk(accessor, spec('/'), 2)[Symbol.asyncIterator]().next())).toBe(
      'ENOTSUP',
    )
  })

  it('bounds capped batches on final settlement', async () => {
    const keys = Array.from<unknown, [string, string]>({ length: 9999 }, (_, i) => [
      'a/!' + String(i).padStart(4, '0'),
      '',
    ])
    const walk = makeWalkTree(makeDriver(new FakeStore(Object.fromEntries(keys))))
    const sizes = []
    for await (const batch of walk(accessor, spec('/'), 10000)) sizes.push(batch.length)
    expect(Math.max(...sizes)).toBe(128)
    expect(sizes.reduce((total, n) => total + n, 0)).toBe(10001)
  })

  it('bounds unsettled keys without proving a partial tree', async () => {
    const keys = ['item-0000', 'item-0001', 'item-0002', 'item-0003', 'item-0004']
    const store = new FakeStore(Object.fromEntries(keys.map((key) => [`many/${key}`, 'x'])))
    const walk = makeWalkTree(makeDriver(store))
    const found: string[] = []
    const read = async (limit: number): Promise<void> => {
      for await (const batch of walk(accessor, spec('/many'), limit))
        for (const [key] of batch) found.push(key)
    }
    expect(await codeOf(read(4))).toBe('ENOTSUP')
    expect(found).toEqual(keys.slice(0, 4))
    found.length = 0
    await read(5)
    expect(found).toEqual([...keys, ''])
  })

  it('does not promote a possible directory to a file at the cutoff', async () => {
    const store = new FakeStore({ 'd/a': '', 'd/a.b': '', 'd/a/x': '' })
    const walk = makeWalkTree(makeDriver(store))
    const read = async (): Promise<void> => {
      for await (const batch of walk(accessor, spec('/d'), 2)) expect(batch).toEqual([])
    }
    expect(await codeOf(read())).toBe('ENOTSUP')
  })

  it("hands on entries in a walk's order", async () => {
    const names = ['a.txt', 'a/b', 'a-b/c', 'a b', 'dir/sub/f.txt', 'dir.txt', 'z']
    const store = new FakeStore(Object.fromEntries(names.map((name) => [name, 'x'])))
    const found = await walked(makeWalkTree(makeDriver(store)), '/')
    const own = found.pop()
    expect([own?.[0], own?.[1].type]).toEqual(['', FileType.DIRECTORY])
    const rels = found.map(([rel]) => rel)
    expect(rels).toEqual([
      'a',
      'a/b',
      'a b',
      'a-b',
      'a-b/c',
      'a.txt',
      'dir',
      'dir/sub',
      'dir/sub/f.txt',
      'dir.txt',
      'z',
    ])
    expect(rels).toEqual([...rels].sort((x, y) => compareCodePoints(walkKey(x), walkKey(y))))
    const kinds = new Map(found.map(([rel, row]) => [rel, row.type]))
    expect(kinds.get('a')).toBe(FileType.DIRECTORY)
    expect(kinds.get('dir/sub')).toBe(FileType.DIRECTORY)
    expect(kinds.get('a.txt')).toBe(FileType.FILE)
    expect(new Map(found).get('dir/sub/f.txt')?.size).toBe(1)
  })

  it('vouches for a marker-only directory', async () => {
    const store = new FakeStore({ 'dir/': '' })
    const found = await walked(makeWalkTree(makeDriver(store)), '/dir')
    expect(found.map(([rel, row]) => [rel, row.name, row.type])).toEqual([
      ['', 'dir', FileType.DIRECTORY],
    ])
  })

  it('names nothing for a missing directory', async () => {
    const store = new FakeStore({ 'other/a': 'x' })
    expect(await walked(makeWalkTree(makeDriver(store)), '/dir')).toEqual([])
  })

  it('lists a name that is a key and a prefix as a directory', async () => {
    const store = new FakeStore({ 'dir/a': 'f', 'dir/a/b.txt': 'x', 'dir/c': 'y' })
    const found = await walked(makeWalkTree(makeDriver(store)), '/dir')
    expect(found.map(([rel, row]) => [rel, row.type])).toEqual([
      ['a', FileType.DIRECTORY],
      ['a/b.txt', FileType.FILE],
      ['c', FileType.FILE],
    ])
  })

  it('lists a spaced file its prefix made a directory', async () => {
    const store = new FakeStore({ 'a b': 'f', 'a b/c': 'x', 'a b.txt': 'y' })
    const found = await walked(makeWalkTree(makeDriver(store)), '/')
    expect(found.map(([rel, row]) => [rel, row.type])).toEqual([
      ['a b', FileType.DIRECTORY],
      ['a b/c', FileType.FILE],
      ['a b.txt', FileType.FILE],
    ])
  })

  // A key with an empty segment names no entry, but the segments before it
  // are the directories a readdir lists, a file of that name included.
  it.each<[string, Record<string, string>, [string, FileType][]]>([
    [
      'marker',
      { 'dir/empty/': '', 'dir/x.txt': 'x', 'dir/a//b.txt': 'y' },
      [
        ['a', FileType.DIRECTORY],
        ['empty', FileType.DIRECTORY],
        ['x.txt', FileType.FILE],
      ],
    ],
    ['file', { 'dir/a': 'f', 'dir/a//b.txt': 'y' }, [['a', FileType.DIRECTORY]]],
    [
      'nested',
      { 'dir/a/b//c.txt': 'y', 'dir/a/z.txt': 'z' },
      [
        ['a', FileType.DIRECTORY],
        ['a/b', FileType.DIRECTORY],
        ['a/z.txt', FileType.FILE],
      ],
    ],
  ])('names the directories above an empty segment (%s)', async (_, objects, rows) => {
    const found = await walked(makeWalkTree(makeDriver(new FakeStore(objects))), '/dir')
    expect(found.map(([rel, row]) => [rel, row.type])).toEqual(rows)
  })

  it.each(['', '.cache/', 'src/.cache/'])(
    'lists no further than its reader reads under %s',
    async (prefix) => {
      const store = new FakeStore(
        Object.fromEntries(
          Array.from({ length: 2000 }, (_, n) => [
            `many/${prefix}f${String(n).padStart(4, '0')}.txt`,
            'x',
          ]),
        ),
      )
      const pulled: string[] = []
      const base = makeDriver(store)
      const walkTree = makeWalkTree({
        ...base,
        listSubtree: async function* (conn, stem) {
          for await (const entry of base.listSubtree(conn, stem)) {
            pulled.push(entry.key)
            yield entry
          }
        },
      })
      const batches = walkTree(accessor, spec('/many'))[Symbol.asyncIterator]()
      const first = await batches.next()
      await batches.return?.()
      if (first.done === true) throw new Error('the walk handed on no batch')
      expect(first.value[0]?.[0]).toBe(prefix === '' ? 'f0000.txt' : prefix.split('/')[0])
      expect(pulled.length).toBeLessThan(10)
    },
  )

  // Keys under an empty segment name no entry, but the directory above them
  // still takes its place as soon as the listing passes it.
  it('hands on a directory above empty segments early', async () => {
    const store = new FakeStore(
      Object.fromEntries(
        Array.from({ length: 2000 }, (_, n) => [`dir/a//f${String(n).padStart(4, '0')}`, 'x']),
      ),
    )
    const pulled: string[] = []
    const base = makeDriver(store)
    const walkTree = makeWalkTree({
      ...base,
      listSubtree: async function* (conn, stem) {
        for await (const entry of base.listSubtree(conn, stem)) {
          pulled.push(entry.key)
          yield entry
        }
      },
    })
    const batches = walkTree(accessor, spec('/dir'))[Symbol.asyncIterator]()
    const first = await batches.next()
    await batches.return?.()
    if (first.done === true) throw new Error('the walk handed on no batch')
    expect(first.value.map(([rel, row]) => [rel, row.type])).toEqual([['a', FileType.DIRECTORY]])
    expect(pulled.length).toBeLessThan(10)
  })
})
