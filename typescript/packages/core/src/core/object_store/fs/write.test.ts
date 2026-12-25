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
import { currentCaller, bindCaller } from '../../../context/session_context.ts'
import { recordingScope } from '../../../observe/context.ts'
import type { OpRecord } from '../../../observe/record.ts'
import { enoent, errorVirtualPath } from '../../../errors/fs.ts'
import { materialize } from '../../../io/types.ts'
import { yieldBytes } from '../../../io/stream.ts'
import { FileChangeKind, FileType } from '../../../types.ts'
import type { ObjectStoreDriver } from '../driver.ts'
import type { FakeStore as Store } from '../../../../tests/core/object_store/fakes.ts'
import {
  FakeAccessor,
  FakeStore,
  makeDriver,
  makeRememberingDriver,
  spec,
} from '../../../../tests/core/object_store/fakes.ts'
import { commandScope } from '../../../cache/index/scope.ts'
import { makeStat } from './stat.ts'
import { makeCreate, makeMkdir, makeTruncate, makeWrite, makeReplace } from './write.ts'
import { ABSENT_WRITE, type WriteContext } from '../../../cache/types.ts'
import { runWithWriteContext } from '../../../cache/context.ts'

const accessor = new FakeAccessor()
const ENC = new TextEncoder()

it('preserves a competing creation after an unversioned missing truncate read', async () => {
  const store = new FakeStore()
  const driver = {
    ...makeDriver(store),
    get: (conn: Store, key: string) => {
      conn.objects.set(key, ENC.encode('completed-writer'))
      return Promise.resolve(null)
    },
  }
  const failure = await makeTruncate(driver)(accessor, spec('/f.bin'), 2).then(
    () => null,
    (error: unknown) => error,
  )
  expect(store.contents()).toEqual({ 'f.bin': 'completed-writer' })
  expect(failure).toMatchObject({ code: 'ENOTSUP' })
})

it.each(['bytes', 'stream'] as const)(
  'refuses an unsupported protected %s replacement before mutation',
  async (kind) => {
    const store = new FakeStore()
    const driver = makeDriver(store)
    const body = kind === 'bytes' ? ENC.encode('new') : yieldBytes(ENC.encode('new'))
    await expect(
      makeReplace(driver)(accessor, { path: spec('/new'), body, condition: ABSENT_WRITE }),
    ).rejects.toMatchObject({ code: 'ENOTSUP' })
    expect(store.connects).toBe(0)
    expect(store.puts).toEqual([])
  },
)

class MissingContainer extends Error {}

// A driver whose put fails the way a missing repository or bucket does.
function missingContainer(): ObjectStoreDriver<FakeAccessor, Store> {
  return {
    ...makeDriver(new FakeStore({ 'a/cut.txt': 'before' })),
    put: () => Promise.reject(new MissingContainer('gone')),
    isNotFound: (err: unknown) => err instanceof MissingContainer,
  }
}

async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn()
  } catch (err) {
    return err
  }
  throw new Error('expected a throw')
}

describe('object_store write', () => {
  it.each(['write', 'create', 'truncate', 'stream'] as const)(
    '%s returns confirmed metadata without a lookup',
    async (operation) => {
      const store = new FakeStore({ 'a/result.txt': 'before' })
      const meta = {
        size: 7,
        fingerprint: 'confirmed-token',
        revision: 'confirmed-revision',
        extra: { etag: 'confirmed-token' },
      }
      const driver: ObjectStoreDriver<FakeAccessor, Store> = {
        ...makeDriver(store),
        put: (conn, key, data) => {
          conn.objects.set(key, data)
          return Promise.resolve(meta)
        },
        putStream: async (conn, key, data) => {
          conn.objects.set(key, await materialize(data))
          return meta
        },
        head: () => Promise.reject(new Error('write metadata must not issue a lookup')),
      }
      const path = spec('/a/result.txt')
      const calls = {
        write: () => makeWrite(driver)(accessor, path, ENC.encode('hello')),
        create: () => makeCreate(driver)(accessor, path),
        truncate: () => makeTruncate(driver)(accessor, path, 2),
        stream: () => makeWrite(driver)(accessor, path, yieldBytes(ENC.encode('hello'))),
      }
      const [row, records] = await recordingScope(calls[operation])
      expect(row).toMatchObject({
        name: 'result.txt',
        size: 7,
        type: FileType.FILE,
        content: 'text',
        fingerprint: 'confirmed-token',
        revision: 'confirmed-revision',
        extra: { etag: 'confirmed-token' },
      })
      expect(row?.modified).toBeNull()
      expect(records.map((r) => r.revision)).toEqual([null])
    },
  )

  it.each(['write', 'create', 'truncate'] as const)(
    '%s without metadata returns null',
    async (operation) => {
      const driver: ObjectStoreDriver<FakeAccessor, Store> = {
        ...makeDriver(new FakeStore({ 'a/result.txt': 'before' })),
        put: () => Promise.resolve(null),
      }
      const path = spec('/a/result.txt')
      const calls = {
        write: () => makeWrite(driver)(accessor, path, ENC.encode('hello')),
        create: () => makeCreate(driver)(accessor, path),
        truncate: () => makeTruncate(driver)(accessor, path, 2),
      }
      expect(await calls[operation]()).toBeNull()
    },
  )

  it('write puts the object', async () => {
    const store = new FakeStore()
    await makeWrite(makeDriver(store))(accessor, spec('/a/b/c.txt'), ENC.encode('hi'))
    expect(store.contents()).toEqual({ 'a/b/c.txt': 'hi' })
  })

  it('create puts an empty object', async () => {
    const store = new FakeStore()
    await makeCreate(makeDriver(store))(accessor, spec('/a/b/c.txt'))
    expect(store.contents()).toEqual({ 'a/b/c.txt': '' })
  })

  it('truncate pads with NUL', async () => {
    const store = new FakeStore({ 'a/f.bin': '0123456789' })
    await makeTruncate(makeDriver(store))(accessor, spec('/a/f.bin'), 4)
    expect(store.text('a/f.bin')).toBe('0123')
  })

  it('refuses missing truncate without create-only support', async () => {
    const store = new FakeStore()
    await expect(
      makeTruncate(makeDriver(store))(accessor, spec('/f.bin'), 3),
    ).rejects.toMatchObject({ code: 'ENOTSUP' })
    expect(store.contents()).toEqual({})
  })

  it('mkdir writes a marker', async () => {
    const store = new FakeStore({ 'a/': '' })
    await makeMkdir(makeDriver(store))(accessor, spec('/a/b'))
    expect(store.contents()).toEqual({ 'a/': '', 'a/b/': '' })
    await makeMkdir(makeDriver(store))(accessor, spec('/x/y'), true)
  })

  it('write names the path, not the key, when the container is gone', async () => {
    // The driver primitives speak keys, so the store's own error names
    // "a/b/c.txt"; only the factory can restate it as the path the user
    // typed, which is the only spelling allowed in a message.
    const driver = missingContainer()
    const err = await caught(() =>
      makeWrite(driver)(accessor, spec('/a/b/c.txt'), ENC.encode('hi')),
    )
    expect((err as { code?: string }).code).toBe('ENOENT')
    expect(errorVirtualPath(err)).toBe('/mnt/a/b/c.txt')
  })

  it('create and truncate name the path too', async () => {
    const created = await caught(() => makeCreate(missingContainer())(accessor, spec('/a/new.txt')))
    expect(errorVirtualPath(created)).toBe('/mnt/a/new.txt')
    const cut = await caught(() =>
      makeTruncate(missingContainer())(accessor, spec('/a/cut.txt'), 4),
    )
    expect(errorVirtualPath(cut)).toBe('/mnt/a/cut.txt')
  })

  it('truncate names the path when its pinned revision is gone', async () => {
    const driver: ObjectStoreDriver<FakeAccessor, Store> = {
      ...makeDriver(new FakeStore()),
      getVersioned: (_conn, key) => Promise.reject(enoent(key)),
    }
    const cut = await caught(() => makeTruncate(driver)(accessor, spec('/a/cut.txt'), 1))
    expect(errorVirtualPath(cut)).toBe('/mnt/a/cut.txt')
  })

  it('a store error that is not a missing container propagates', async () => {
    const driver = {
      ...makeDriver(new FakeStore()),
      put: () => Promise.reject(new Error('bucket on fire')),
    }
    const err = await caught(() => makeWrite(driver)(accessor, spec('/a.txt'), ENC.encode('hi')))
    expect((err as Error).message).toBe('bucket on fire')
    expect((err as { code?: string }).code).toBeUndefined()
  })

  it('mkdir refuses a name that exists', async () => {
    // mkdir(2) answers EEXIST for a directory or a file already there,
    // and `mkdir -p` passes only the directory. Rewriting the marker
    // answered success to every caller that skips the command builder's
    // own check: a guest, FUSE, ws.vfs.
    const store = new FakeStore({ 'a/b/': '', 'f.txt': 'x' })
    const mkdir = makeMkdir(makeDriver(store))
    for (const [path, parents] of [
      ['/a/b', false],
      ['/f.txt', false],
      ['/f.txt', true],
    ] as const) {
      await expect(mkdir(accessor, spec(path), parents)).rejects.toMatchObject({
        code: 'EEXIST',
      })
    }
    expect(store.puts).toEqual([])
  })

  // A rewrite replaces the marker's metadata and, in a versioned bucket,
  // adds a version; a directory only a key implies still gets a marker.
  it('mkdir -p keeps an existing marker', async () => {
    const store = new FakeStore({ 'a/': '', 'imp/x.txt': 'x' })
    const mkdir = makeMkdir(makeDriver(store))
    await mkdir(accessor, spec('/a'), true)
    expect(store.puts).toEqual([])
    await mkdir(accessor, spec('/imp'), true)
    expect(store.puts.map(([key]) => key)).toEqual(['imp/'])
  })

  // A directory only the leaf's marker implies has no time and goes with
  // the leaf, where GNU keeps every directory `-p` made; one that was
  // there, marked or implied by a key, is left as it is.
  it('mkdir -p keys every directory it makes', async () => {
    const store = new FakeStore({ 'a/': '', 'imp/x.txt': 'x' })
    const mkdir = makeMkdir(makeDriver(store))
    for (const path of ['/a/b/c', '/imp/d/e', '/n/m']) await mkdir(accessor, spec(path), true)
    expect(store.puts.map(([key]) => key)).toEqual([
      'a/b/',
      'a/b/c/',
      'imp/d/',
      'imp/d/e/',
      'n/',
      'n/m/',
    ])
  })

  it('looks once at each folder a command makes', async () => {
    // `cp -r` stats each folder of its target before it makes it.
    const { driver, asked } = makeRememberingDriver(new FakeStore({ 'src/x': 'x' }))
    const [stat, mkdir] = [makeStat(driver), makeMkdir(driver)]
    await commandScope(async () => {
      for (const path of ['/dst', '/dst/a', '/dst/a/b']) {
        await expect(stat(accessor, spec(path))).rejects.toMatchObject({ code: 'ENOENT' })
        await mkdir(accessor, spec(path))
      }
    })
    expect(asked).toEqual(['dst', 'dst/', 'dst/a', 'dst/a/', 'dst/a/b', 'dst/a/b/'])
    // They may be gone before another command.
    asked.length = 0
    await commandScope(() => mkdir(accessor, spec('/dst/c')))
    expect(asked).toContain('dst')
  })

  it('vouches for no file of its name with a slashed mkdir', async () => {
    // A store may hold "csv" beside the keys under "csv/". The slash skipped
    // the look at the file, which the name without it still means.
    const { driver } = makeRememberingDriver(new FakeStore({ csv: 'x' }))
    const [stat, mkdir] = [makeStat(driver), makeMkdir(driver)]
    await commandScope(async () => {
      await mkdir(accessor, spec('/csv/'), true)
      expect((await stat(accessor, spec('/csv'))).type).toBe(FileType.FILE)
      await expect(mkdir(accessor, spec('/csv/sub'), true)).rejects.toMatchObject({
        code: 'ENOTDIR',
      })
    })
  })

  it('makes no folder under a file the command wrote', async () => {
    // An archive may hold a folder "a", then a file "a", then "a/sub".
    const { driver, asked } = makeRememberingDriver(new FakeStore({ 'a/x': 'x' }))
    const [stat, mkdir, write] = [makeStat(driver), makeMkdir(driver), makeWrite(driver)]
    const found = driver.found?.(accessor)
    await commandScope(async () => {
      for (let time = 0; time < 2; time++) {
        await mkdir(accessor, spec('/a'), true)
        found?.changed('a', FileChangeKind.CREATE)
      }
      // Its own report leaves a folder known.
      asked.length = 0
      expect((await stat(accessor, spec('/a'))).type).toBe(FileType.DIRECTORY)
      expect(asked).toEqual([])
      await write(accessor, spec('/a'), new Uint8Array([120]))
      found?.changed('a', FileChangeKind.CREATE)
      expect((await stat(accessor, spec('/a'))).type).toBe(FileType.FILE)
      await expect(mkdir(accessor, spec('/a/sub'), true)).rejects.toMatchObject({
        code: 'ENOTDIR',
      })
    })
  })

  it('mkdir refuses a parent it may not look for', async () => {
    // The store holds no file "rd", and does not say whether it is a folder.
    const store = new FakeStore()
    store.refused.add('rd/')
    await expect(makeMkdir(makeDriver(store))(accessor, spec('/rd/new'))).rejects.toMatchObject({
      code: 'EACCES',
    })
    expect(store.puts).toEqual([])
  })

  it('mkdir refuses a missing parent without parents', async () => {
    // mkdir(2) makes one directory under one that exists; only `-p` makes
    // the chain, so a guest's os.mkdir under a missing parent is ENOENT
    // and puts nothing.
    const store = new FakeStore()
    const err = await caught(() => makeMkdir(makeDriver(store))(accessor, spec('/a/b')))
    expect((err as { code?: string }).code).toBe('ENOENT')
    expect(store.puts).toEqual([])
  })

  // Mirrors python's test_mkdir_passes_a_refused_ancestor_with_keys_below.
  it('mkdir passes a refused ancestor with keys below', async () => {
    const store = new FakeStore({ 'rd/a.txt': 'x' })
    store.refused.add('rd')
    await makeMkdir(makeDriver(store))(accessor, spec('/rd/new'), true)
    expect(store.puts.map(([key]) => key)).toEqual(['rd/new/'])
  })

  // Mirrors python's test_mkdir_names_a_refused_ancestor_whose_probe_is_refused.
  it('mkdir names a refused ancestor whose probe is refused', async () => {
    const store = new FakeStore()
    store.refused.add('rd').add('rd/')
    await expect(
      makeMkdir(makeDriver(store))(accessor, spec('/rd/new'), true),
    ).rejects.toMatchObject({ code: 'EACCES', message: '/mnt/rd' })
  })

  // Mirrors python's test_mkdir_keeps_an_ancestor_lookup_failure_its_own.
  it('mkdir keeps an ancestor lookup failure its own', async () => {
    // A transport fault on an empty ancestor must not turn into EACCES.
    const store = new FakeStore()
    const base = makeDriver(store)
    const driver = {
      ...base,
      head: (conn: Store, key: string) =>
        key === 'rd' ? Promise.reject(new Error('socket hang up')) : base.head(conn, key),
    }
    await expect(makeMkdir(driver)(accessor, spec('/rd/new'), true)).rejects.toThrow(
      'socket hang up',
    )
    expect(store.puts).toEqual([])
  })

  // Mirrors python's test_mkdir_names_a_refused_ancestor_holding_nothing.
  // mkdir(2) blames the operand; the walk `-p` makes names where it stops.
  it.each([
    [true, '/mnt/rd'],
    [false, '/mnt/rd/new'],
  ])('mkdir names a refused ancestor holding nothing (parents=%s)', async (parents, named) => {
    const store = new FakeStore()
    store.refused.add('rd')
    await expect(
      makeMkdir(makeDriver(store))(accessor, spec('/rd/new'), parents),
    ).rejects.toMatchObject({ code: 'EACCES', message: named })
    expect(store.puts).toEqual([])
  })

  it('mkdir refuses a directory under a file', async () => {
    // A marker below a file put a directory under it. mkdir(2) blames the
    // operand; the walk `mkdir -p` makes names the file it stops at.
    const store = new FakeStore({ 'f.txt': 'x' })
    const mkdir = makeMkdir(makeDriver(store))
    for (const [path, parents, named] of [
      ['/f.txt/sub', false, '/mnt/f.txt/sub'],
      ['/f.txt/x/y', true, '/mnt/f.txt'],
    ] as const) {
      await expect(mkdir(accessor, spec(path), parents)).rejects.toMatchObject({
        code: 'ENOTDIR',
        message: named,
      })
    }
    expect(store.puts).toEqual([])
  })

  // Without markers a parent made a moment ago has no row, so even a
  // plain mkdir under it cannot be checked and stays a no-op.
  it.each([true, false])(
    'mkdir without marker support is a no-op (parents %s)',
    async (parents) => {
      const store = new FakeStore()
      const driver = { ...makeDriver(store), markersSupported: false }
      await makeMkdir(driver)(accessor, spec('/a/b'), parents)
      expect(store.contents()).toEqual({})
    },
  )
})

// ── the backend token the put answered reaches the op record ───────────

async function recorded(fn: () => Promise<unknown>): Promise<OpRecord[]> {
  const [, records] = await recordingScope(async () => {
    await fn()
  })
  return records
}

describe('object store write records the put token', () => {
  it('write carries the token the put returned', async () => {
    const store = new FakeStore()
    const records = await recorded(() =>
      makeWrite(makeDriver(store))(accessor, spec('/a/b/c.txt'), ENC.encode('hi')),
    )
    expect(records.map((r) => [r.op, r.path, r.fingerprint])).toEqual([
      ['write', '/mnt/a/b/c.txt', 'fp-a/b/c.txt'],
    ])
  })

  it('create carries the token the put returned', async () => {
    const store = new FakeStore()
    const records = await recorded(() =>
      makeCreate(makeDriver(store))(accessor, spec('/a/new.txt')),
    )
    expect(records.map((r) => [r.op, r.fingerprint])).toEqual([['create', 'fp-a/new.txt']])
  })

  it('truncate carries the token the put returned', async () => {
    const store = new FakeStore()
    store.objects.set('a/cut.txt', ENC.encode('hello'))
    const records = await recorded(() =>
      makeTruncate(makeDriver(store))(accessor, spec('/a/cut.txt'), 2),
    )
    expect(records.map((r) => [r.op, r.fingerprint])).toEqual([['truncate', 'fp-a/cut.txt']])
  })

  it('truncate reads the revision a restore pinned', async () => {
    const store = new FakeStore()
    store.objects.set('a/cut.txt', ENC.encode('hello'))
    const asked: (string | null | undefined)[] = []
    const driver: ObjectStoreDriver<FakeAccessor, Store> = {
      ...makeDriver(store),
      getVersioned: (_conn, key, revision) => {
        asked.push(revision)
        const data = store.objects.get(key)
        return Promise.resolve(data === undefined ? null : [data, 'v1'])
      },
    }
    await bindCaller(
      { ...currentCaller(), revisions: { map: new Map([['/mnt/a/cut.txt', 'rev-1']]) } },
      () => makeTruncate(driver)(accessor, spec('/a/cut.txt'), 2),
    )
    expect(asked).toEqual(['rev-1'])
  })

  it('records no token when the store reports none', async () => {
    // hf's opendal write reports nothing, so its driver answers null and
    // the record carries the same absence it does today.
    const driver: ObjectStoreDriver<FakeAccessor, Store> = {
      ...makeDriver(new FakeStore()),
      put: () => Promise.resolve(null),
    }
    const records = await recorded(() =>
      makeWrite(driver)(accessor, spec('/a/c.txt'), ENC.encode('hi')),
    )
    expect(records.map((r) => r.fingerprint)).toEqual([null])
  })

  it('mkdir records nothing', async () => {
    const store = new FakeStore()
    const records = await recorded(() => makeMkdir(makeDriver(store))(accessor, spec('/a/b'), true))
    expect(records).toEqual([])
  })
})

it.each([false, true])(
  'uses a tokenless own read for nonempty truncate, versioned %s',
  async (versioned) => {
    const store = new FakeStore({ 'f.bin': 'peer' })
    const driver = makeDriver(store)
    if (versioned) driver.getVersioned = () => Promise.resolve([ENC.encode('peer'), null])
    const context: WriteContext = {
      vfs: 'fake',
      conditions: ['put'],
      readVersion: () => Promise.resolve('old'),
      readVersions: () => Promise.resolve(['old']),
      drop: () => Promise.resolve(),
      keep: () => Promise.resolve(),
    }
    await runWithWriteContext('/mnt/', context, () =>
      makeTruncate(driver)(accessor, spec('/f.bin'), 2),
    )
    expect(store.contents()).toEqual({ 'f.bin': 'pe' })
    expect(store.puts).toEqual([['f.bin', ENC.encode('pe')]])
  },
)
