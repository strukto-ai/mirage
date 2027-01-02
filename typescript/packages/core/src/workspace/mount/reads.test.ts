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

import { StubVFS, makeMount, ReadsMany } from '../../../tests/fixtures/mounted_reads.ts'
import { describe, expect, it, vi } from 'vitest'
import { materialize, type ByteSource } from '../../io/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { commandRecords, recordStream, recordingScope } from '../../observe/context.ts'
import { readVersioned } from '../../cache/context.ts'
import type { Handed } from '../../vfs/types.ts'
import { MissingPathError, enoent } from '../../errors/fs.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { MountEntry } from './mount.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

// A follow whose stream holds something open before it is pulled.
class EagerFollow extends RAMVFS {
  closed = 0

  override follow(): Promise<AsyncIterable<Uint8Array> | null> {
    return Promise.resolve({
      next: () => Promise.resolve({ value: new TextEncoder().encode('x\n'), done: false }),
      return: () => {
        this.closed += 1
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    } as AsyncIterableIterator<Uint8Array>)
  }
}

// A follow whose iterable hands out a separate iterator, and whose pull waits
// until the iterator is told to close, as a change stream waits for news.
class WaitingFollow extends RAMVFS {
  override follow(): Promise<AsyncIterable<Uint8Array> | null> {
    let wake = (): void => undefined
    const woken = new Promise<void>((resolve) => {
      wake = resolve
    })
    return Promise.resolve({
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          await woken
          return { value: undefined, done: true }
        },
        return: (): Promise<IteratorResult<Uint8Array>> => {
          wake()
          return Promise.resolve({ value: undefined, done: true })
        },
      }),
    })
  }
}

describe('MountEntry streamed op results', () => {
  it('closes a stream whose pull waits inside a separate iterator', async () => {
    const mount = new MountEntry({ prefix: '/', vfs: new WaitingFollow(), mode: MountMode.WRITE })
    const stream = (await mount.call(
      'follow',
      '/a.txt',
      [1, 1],
    )) as AsyncIterableIterator<Uint8Array>
    const pending = stream.next()
    await Promise.race([
      stream.return?.(),
      new Promise((_, reject) =>
        setTimeout(() => {
          reject(new Error('the close waited behind the pull'))
        }, 2000),
      ),
    ])
    expect((await pending).done).toBe(true)
  })

  it('closes the source of a stream closed before its first pull', async () => {
    const vfs = new EagerFollow()
    const mount = new MountEntry({ prefix: '/', vfs, mode: MountMode.WRITE })
    const stream = (await mount.call(
      'follow',
      '/a.txt',
      [1, 1],
    )) as AsyncIterableIterator<Uint8Array>
    await stream.return?.()
    expect(vfs.closed).toBeGreaterThanOrEqual(1)
  })
})

async function* versioned(data: Uint8Array, path: PathSpec): AsyncIterable<Uint8Array> {
  const rec = recordStream('read', path.virtual, 'ram')
  if (rec !== null) rec.fingerprint = 'v1'
  yield await Promise.resolve(data)
}

/** Answers a whole read with a stream that records its version. */
class VersionedStream extends RAMVFS {
  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    const data = await materialize(await super.read(path, handed, offset, size))
    return offset === 0 && size === null ? versioned(data, path) : data
  }
}

// A read-modify-write sends the version of the bytes it read, so a whole
// read collected from a stream carries the version the stream recorded.
it('a collected stream hands its version to the bytes', async () => {
  const vfs = new VersionedStream()
  vfs.store.files.set('/f', new TextEncoder().encode('old'))
  const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
  try {
    const mount = ws.mount('/m')
    const [data, version] = await readVersioned(PathSpec.fromStrPath('/m/f'), () =>
      mount.call('read', '/m/f'),
    )
    expect([new TextDecoder().decode(data as Uint8Array), version]).toEqual(['old', 'v1'])
  } finally {
    await ws.close()
  }
})

// A rewrite's write proves the copy it extends by the read before it, so a
// read collected from a stream leaves its record in the block around it.
it('a collected read stays in the records around it', async () => {
  const vfs = new VersionedStream()
  vfs.store.files.set('/f', new TextEncoder().encode('old'))
  const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
  try {
    const [mine] = await recordingScope(() =>
      commandRecords(async (records) => {
        await ws.mount('/m').call('read', '/m/f')
        return records
      }),
    )
    expect(mine.map((r) => [r.op, r.fingerprint])).toContainEqual(['read', 'v1'])
  } finally {
    await ws.close()
  }
})

/** Numbers each whole read's version and holds the first one open until `open`. */
class Racing extends RAMVFS {
  calls = 0
  #begin: () => void = () => undefined
  #release: () => void = () => undefined
  readonly started = new Promise<void>((resolve) => {
    this.#begin = resolve
  })
  readonly gate = new Promise<void>((resolve) => {
    this.#release = resolve
  })

  open(): void {
    this.#release()
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    if (offset !== 0 || size !== null) return super.read(path, handed, offset, size)
    const n = ++this.calls
    if (n === 1) this.#begin()
    return this.numbered(path, n)
  }

  private async *numbered(path: PathSpec, n: number): AsyncIterable<Uint8Array> {
    const rec = recordStream('read', path.virtual, 'ram')
    if (rec !== null) rec.fingerprint = `v${String(n)}`
    if (n === 1) await this.gate
    yield new TextEncoder().encode(`bytes${String(n)}`)
  }
}

// Two reads of one file in one command share its records; the one that
// finishes last still labels its bytes with its own version.
it('parallel collected reads keep their own versions', async () => {
  const vfs = new Racing()
  vfs.store.files.set('/f', new TextEncoder().encode('x'))
  const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
  try {
    const mount = ws.mount('/m')
    const read = (): Promise<[unknown, string | null]> =>
      readVersioned(PathSpec.fromStrPath('/m/f'), () => mount.call('read', '/m/f'))
    const [[older, newer]] = await recordingScope(() =>
      commandRecords(async () => {
        const first = read()
        await vfs.started
        const second = await read()
        vfs.open()
        return [await first, second] as const
      }),
    )
    expect(
      [older, newer].map(([data, version]) => [
        new TextDecoder().decode(data as Uint8Array),
        version,
      ]),
    ).toEqual([
      ['bytes1', 'v1'],
      ['bytes2', 'v2'],
    ])
  } finally {
    await ws.close()
  }
})

// Twin of test_a_batch_read_without_one_on_the_vfs_reads_each_file: the VFS
// reads no batch, so each file is read as its own read would read it; one
// longer than the limit, and one whose read fails, is left for that read.
it('reads each file of a batch read the VFS has none of', async () => {
  class FailingRAM extends RAMVFS {
    override read(
      path: PathSpec,
      handed?: Handed,
      offset = 0,
      size: number | null = null,
    ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
      if (path.virtual.endsWith('/bad')) return Promise.reject(new Error('unreadable'))
      return super.read(path, handed, offset, size)
    }
  }
  const vfs = new FailingRAM()
  const enc = new TextEncoder()
  vfs.store.files.set('/a', enc.encode('a\n'))
  vfs.store.files.set('/big', new Uint8Array(9))
  vfs.store.files.set('/bad', enc.encode('b\n'))
  vfs.store.files.set('/e', new Uint8Array())
  const mount = new MountEntry({ prefix: '/d/', vfs })
  expect(vfs.supports('batchRead')).toBe(false)
  const read = await mount.batchRead(['/d/a', '/d/big', '/d/bad', '/d/e'], 8)
  expect(read).toEqual(
    new Map([
      ['/d/a', enc.encode('a\n')],
      ['/d/e', new Uint8Array()],
    ]),
  )
})

// Twin of test_a_batch_read_starts_no_file_past_its_total_and_keeps_each.
it.each([
  ['one at a time', true, ['/d/a', '/d/b']],
  ['at once', false, ['/d/a', '/d/b', '/d/c']],
] as const)(
  'starts no file of a batch read past its total and keeps each, %s',
  async (_name, local, read) => {
    class CountedRAM extends RAMVFS {
      override readonly local: boolean
      override readonly concurrentReads: number = 4
      readonly reads: string[] = []

      constructor(isLocal: boolean) {
        super()
        this.local = isLocal
      }

      override async read(
        path: PathSpec,
        handed?: Handed,
        offset = 0,
        size: number | null = null,
      ): Promise<ByteSource> {
        this.reads.push(path.virtual)
        // Microtask turns, no timer: a store read at once has its three reads
        // under way together before any lands.
        for (let turn = 0; turn < 1000 && !this.local && this.reads.length < 3; turn++) {
          await Promise.resolve()
        }
        return await (super.read(path, handed, offset, size) as Promise<ByteSource>)
      }
    }
    const vfs = new CountedRAM(local)
    for (const name of ['a', 'b', 'c']) vfs.store.files.set(`/${name}`, new Uint8Array(6))
    const mount = new MountEntry({ prefix: '/d/', vfs })
    const kept = await mount.batchRead(['/d/a', '/d/b', '/d/c'], 8, 0, 10)
    expect([...kept.keys()].sort(compareCodePoints)).toEqual([...read])
    expect([...vfs.reads].sort(compareCodePoints)).toEqual([...read])
  },
)

// Twin of test_a_batch_read_keeps_only_what_still_fits_once_its_reads_end: a
// fit when it arrived, but the stores grew while b was read, so once the reads
// end what is kept must fit in what is left now.
it('keeps of a batch read only what still fits once its reads end', async () => {
  const used = [0]
  class Shrinking extends StubVFS {
    override readonly local: boolean = true

    override read(path: PathSpec): Promise<Uint8Array> {
      if (path.virtual === '/d/b') {
        used[0] = 5
        return Promise.reject(enoent(path.virtual))
      }
      return Promise.resolve(new Uint8Array(6))
    }
  }
  const mount = new MountEntry({ prefix: '/d/', vfs: new Shrinking() })
  const budget = new MemoryBudget(10, () => used[0] ?? 0)
  const kept = await runWithMemory(budget, () => mount.batchRead(['/d/a', '/d/b'], 8, 0, 10))
  expect(kept).toEqual(new Map())
})

// Twin of test_a_batch_read_leaves_out_what_its_own_read_could_not_fit: the
// files a batch reads must fit together, beside what the batch already holds,
// in what the workspace has left, as one file must for its own read, so a read
// of one left out meets the refusal; what a RAM store holds is already counted.
// The store is not local, so the batch asks for f and g at once and their
// chunks arrive in turn: once both are 12 bytes in, f's last would take the
// bytes built past the 24 left, counting g's still arriving, so f is left out,
// and its bytes go with it, which leaves room for g's last.
it('leaves out of a batch read what its own read could not fit', async () => {
  class Built extends StubVFS {
    override read(): Promise<Uint8Array> {
      return Promise.resolve(new Uint8Array(16))
    }
  }
  class Streamed extends StubVFS {
    override async *read(): AsyncIterable<Uint8Array> {
      for (let i = 0; i < 4; i++) {
        await Promise.resolve()
        yield new Uint8Array(4)
      }
    }
  }
  const ram = new RAMVFS()
  ram.store.files.set('/f', new Uint8Array(16))
  ram.store.files.set('/g', new Uint8Array(16))
  const one = new MemoryBudget(8, () => 0)
  const both = new MemoryBudget(24, () => 0)
  const built = new MountEntry({ prefix: '/b/', vfs: new Built() })
  const streamed = new MountEntry({ prefix: '/s/', vfs: new Streamed() })
  const stored = new MountEntry({ prefix: '/r/', vfs: ram })
  expect(await runWithMemory(one, () => built.batchRead(['/b/f'], 64))).toEqual(new Map())
  expect(await runWithMemory(one, () => streamed.batchRead(['/s/f'], 64))).toEqual(new Map())
  expect(await runWithMemory(both, () => built.batchRead(['/b/f', '/b/g'], 64))).toEqual(
    new Map([['/b/f', new Uint8Array(16)]]),
  )
  expect(await runWithMemory(both, () => built.batchRead(['/b/f'], 64, 16))).toEqual(new Map())
  expect(await runWithMemory(both, () => streamed.batchRead(['/s/f', '/s/g'], 64))).toEqual(
    new Map([['/s/g', new Uint8Array(16)]]),
  )
  expect(await runWithMemory(one, () => stored.batchRead(['/r/f', '/r/g'], 64))).toEqual(
    new Map([
      ['/r/f', new Uint8Array(16)],
      ['/r/g', new Uint8Array(16)],
    ]),
  )
  expect(await streamed.batchRead(['/s/f'], 64)).toEqual(new Map([['/s/f', new Uint8Array(16)]]))
})

// A store whose reads each wait a round trip; counts how many of them are out
// at once.
class Remote extends StubVFS {
  override readonly concurrentReads: number = 3
  out = 0
  most = 0

  override async read(): Promise<Uint8Array> {
    this.out += 1
    this.most = Math.max(this.most, this.out)
    await Promise.resolve()
    this.out -= 1
    return new Uint8Array([1])
  }
}

// The same store, holding its data locally.
class Local extends Remote {
  override readonly local: boolean = true
}

// Twin of test_a_batch_read_asks_a_store_for_as_many_as_it_reads_at_once: each
// read of a store that is not local waits a round trip, so a batch with no
// batch read of its own asks it for its concurrentReads files at once; a local
// one is read a file after another.
it('asks a store for as many of a batch as it reads at once', async () => {
  const paths = Array.from({ length: 7 }, (_, i) => `/d/f${String(i)}`)
  const remote = new Remote()
  const local = new Local()
  const all = new Map(paths.map((p) => [p, new Uint8Array([1])]))
  expect(await new MountEntry({ prefix: '/d/', vfs: remote }).batchRead(paths, 64)).toEqual(all)
  expect(await new MountEntry({ prefix: '/d/', vfs: local }).batchRead(paths, 64)).toEqual(all)
  expect([remote.most, local.most]).toEqual([3, 1])
})

it('hands a VFS that reads a batch itself the room its files must fit', async () => {
  // It is handed what the workspace has left beside what the batch already
  // holds, and no bound without a budget.
  class Batched extends StubVFS {
    readonly rooms: (number | null | undefined)[] = []
    override batchRead(
      paths: PathSpec[],
      _limit: number,
      _handed?: readonly Handed[],
      room?: number | null,
    ): Promise<Map<string, Uint8Array>> {
      this.rooms.push(room)
      return Promise.resolve(new Map(paths.map((p) => [p.virtual, new Uint8Array([1])])))
    }
  }
  const vfs = new Batched()
  const mount = new MountEntry({ prefix: '/b/', vfs })
  const budget = new MemoryBudget(24, () => 0)
  expect(await runWithMemory(budget, () => mount.batchRead(['/b/f'], 64, 16))).toEqual(
    new Map([['/b/f', new Uint8Array([1])]]),
  )
  await mount.batchRead(['/b/f'], 64, 16)
  expect(vfs.rooms).toEqual([8, null])
})

it('a batch read keeps what fits in the room left once it is done', async () => {
  // The stores grew by 10 bytes while the VFS read, so of what it answers the
  // mount keeps, in the order asked, only what fits beside the 16 the batch
  // holds in the 22 left now: /g/a, then /g/c after /g/b no longer fits.
  class StoresGrow extends StubVFS {
    held = 0
    override batchRead(paths: PathSpec[]): Promise<Map<string, Uint8Array>> {
      this.held += 10
      const sizes: Record<string, number> = { '/g/a': 4, '/g/b': 8, '/g/c': 2 }
      return Promise.resolve(
        new Map(paths.map((p) => [p.virtual, new Uint8Array(sizes[p.virtual] ?? 0)])),
      )
    }
  }
  const vfs = new StoresGrow()
  const mount = new MountEntry({ prefix: '/g/', vfs })
  const budget = new MemoryBudget(32, () => vfs.held)
  const got = await runWithMemory(budget, () => mount.batchRead(['/g/a', '/g/b', '/g/c'], 64, 16))
  expect([...got.keys()]).toEqual(['/g/a', '/g/c'])
})

// Twin of test_a_read_many_batch_keeps_only_what_fits_its_total: each file
// fits the per-file limit; with a total of 1000 bytes, /m/b no longer fits
// beside /m/a, and /m/c after it still does.
it('a read-many batch keeps only what fits its total', async () => {
  const vfs = new ReadsMany({
    a: new Uint8Array(600),
    b: new Uint8Array(600),
    c: new Uint8Array(1),
  })
  const mount = new MountEntry({ prefix: '/m/', vfs })
  const paths = ['/m/a', '/m/b', '/m/c']
  expect([...(await mount.batchRead(paths, 1000)).keys()].sort()).toEqual(paths)
  expect([...(await mount.batchRead(paths, 1000, 0, 1000)).keys()].sort()).toEqual(['/m/a', '/m/c'])
  // With no room left the store is not asked at all.
  expect(await mount.batchRead(paths, 1000, 0, 0)).toEqual(new Map())
  expect(vfs.asked).toBe(2)
})

// Twin of test_a_read_many_batch_skips_a_file_past_its_limit_first: /m/a is
// past the per-file limit, so it takes none of the 2000 bytes the batch may
// hold and /m/b still fits.
it('a read-many batch skips a file past its limit first', async () => {
  const vfs = new ReadsMany({ a: new Uint8Array(1500), b: new Uint8Array(600) })
  const mount = new MountEntry({ prefix: '/m/', vfs })
  expect([...(await mount.batchRead(['/m/a', '/m/b'], 1000)).keys()]).toEqual(['/m/b'])
})

// Twin of test_a_read_many_batch_records_each_file_with_its_version: the
// fingerprint keeps the cache's copy checkable; the revision pins a snapshot to
// what was read.
it('a read-many batch records each file with its version', async () => {
  const mount = new MountEntry({
    prefix: '/m/',
    vfs: new ReadsMany({ a: new Uint8Array([97]), b: new Uint8Array([98]) }),
  })
  const [, records] = await recordingScope(() => mount.batchRead(['/m/a', '/m/b'], 1000))
  expect(records.map((r) => [r.op, r.path, r.fingerprint, r.revision])).toEqual([
    ['read', '/m/a', 'v-a', 'r-a'],
    ['read', '/m/b', 'v-b', 'r-b'],
  ])
})

describe('Mount.call', () => {
  it('refuses a whole read built fresh past what is left, not a RAM file', async () => {
    class Built extends StubVFS {
      override read(): Promise<Uint8Array> {
        return Promise.resolve(new Uint8Array(16))
      }
    }
    const ram = new RAMVFS()
    ram.store.files.set('/f', new Uint8Array(16))
    const budget = new MemoryBudget(8, () => 0)
    const built = makeMount(MountMode.WRITE, new Built())
    await expect(runWithMemory(budget, () => built.call('read', '/ram/f'))).rejects.toThrow(
      MemoryExhausted,
    )
    await expect(
      runWithMemory(budget, () => built.call('read', '/ram/f', [], { size: 1 })),
    ).rejects.toThrow(MemoryExhausted)
    const read = await runWithMemory(budget, () =>
      makeMount(MountMode.WRITE, ram).call('read', '/ram/f'),
    )
    expect((read as Uint8Array).byteLength).toBe(16)
  })

  it('closes a stream without ranges after the requested bytes', async () => {
    class WindowStream extends StubVFS {
      closed = 0
      override async *read(path: PathSpec): AsyncIterable<Uint8Array> {
        try {
          const rec = recordStream('read', path.virtual, this.name)
          if (rec !== null) rec.fingerprint = 'v1'
          yield await Promise.resolve(new TextEncoder().encode('abc'))
          yield new TextEncoder().encode('def')
          throw new Error('read past the requested window')
        } finally {
          this.closed++
        }
      }
    }
    const vfs = new WindowStream()
    const mount = new MountEntry({ prefix: '/s/', vfs })
    const path = PathSpec.fromStrPath('/s/f')
    const budget = new MemoryBudget(2, () => 0)
    const [data, version] = await readVersioned(path, () =>
      runWithMemory(budget, () => mount.call('read', path.virtual, [], { offset: 2, size: 2 })),
    )
    expect([data, version, vfs.closed]).toEqual([new TextEncoder().encode('cd'), null, 1])
    await expect(
      runWithMemory(budget, () => mount.call('read', path.virtual, [], { offset: 2, size: 3 })),
    ).rejects.toThrow(MemoryExhausted)
    expect(vfs.closed).toBe(2)
  })
})

it("counts the rows a listing answers toward the batch's memory", async () => {
  const sizes = Array.from({ length: 8 }, (_, n) => n)
  class Lists extends ReadsMany {
    override readdir(): Promise<FileStat[]> {
      return Promise.resolve(
        sizes.map(
          (size) => new FileStat({ name: `file-${String(size)}`, type: FileType.FILE, size }),
        ),
      )
    }
  }
  const vfs = new Lists(
    Object.fromEntries(sizes.map((n) => [`file-${String(n)}`, new Uint8Array(n)])),
  )
  const mount = new MountEntry({ prefix: '/m/', vfs })
  await mount.call('readdir', '/m')
  vi.spyOn(mount.index, 'listedThisCommand').mockReturnValue(true)
  const paths = sizes.map((n) => `/m/file-${String(n)}`)
  const rows = (room: number): ReturnType<MountEntry['readMany']> =>
    runWithMemory(new MemoryBudget(room, () => 0), () =>
      mount.readMany(paths, room, { firstLines: 0 }, true),
    )
  const found = await rows(1 << 20)
  expect(
    found?.map((row) =>
      row instanceof MissingPathError ? null : [row.path.virtual, row.stat?.size],
    ),
  ).toEqual(paths.map((path, n) => [path, n]))
  await expect(rows(64)).rejects.toThrow(MemoryExhausted)
  expect(vfs.asked).toBe(0)
})
