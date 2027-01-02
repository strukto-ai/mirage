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

import { expect, it } from 'vitest'
import { MemoryBudget, runWithMemory } from '@struktoai/mirage-core/io/memory'
import { MemoryExhausted } from '@struktoai/mirage-core/io/errors'
import { ObjectStorage } from '../../tests/object_storage.ts'
import { objectScratch } from './spool.ts'

const MIB = 1024 * 1024
const PIECE = 256 * 1024

function bytes(size: number, seed = 0): Uint8Array {
  return Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8) + seed) % 251)
}

function same(got: Uint8Array, want: Uint8Array): boolean {
  return Buffer.compare(got, want) === 0
}

function tables(storage: ObjectStorage): unknown[] {
  return storage.sql
    .exec("SELECT name FROM sqlite_master WHERE name GLOB 'mirage_spool_*'")
    .toArray()
}

it('reads back what was written, across its rows and where it was written again', async () => {
  const storage = new ObjectStorage()
  const spool = await objectScratch(storage)()
  const want = bytes(3 * MIB + 12345)
  for (let at = 0; at < want.length; at += PIECE)
    await spool.write(at, want.subarray(at, at + PIECE))
  for (const [at, size] of [
    [10, 100],
    [MIB - 50, 100],
    [2 * MIB - PIECE, 2 * PIECE],
    [3 * MIB + 10, 20],
  ] as const) {
    want.set(bytes(size, 7), at)
    await spool.write(at, bytes(size, 7))
  }
  expect(same(await spool.read(0, want.length + 5), want)).toBe(true)
  for (const [at, size] of [
    [MIB - 1, 2],
    [MIB + 5, 2 * MIB],
    [3 * MIB, 99999],
    [want.length, 10],
  ] as const)
    expect(same(await spool.read(at, size), want.slice(at, at + size))).toBe(true)
  await spool.close()
})

it('is billed a row for each megabyte, and none for a read or for its end', async () => {
  const storage = new ObjectStorage()
  const spool = await objectScratch(storage)()
  const data = bytes(3 * MIB + 5)
  for (let at = 0; at < data.length; at += PIECE) {
    await spool.write(at, data.subarray(at, at + PIECE))
    await spool.read(at, 10)
  }
  expect(storage.rowsWritten).toBe(3)
  expect(tables(storage)).toHaveLength(1)
  await spool.close()
  expect(storage.rowsWritten).toBe(3)
  expect(tables(storage)).toEqual([])
})

it('drops what an object that stopped left, and nothing of one that runs', async () => {
  const storage = new ObjectStorage()
  const stopped = await objectScratch(storage)()
  await stopped.write(0, bytes(MIB))
  // Each paged database of an object wraps the one storage in a facade of its own.
  for (const facade of [storage, { sql: storage.sql }]) objectScratch(facade)
  expect(tables(storage)).toHaveLength(1)
  const restarted = storage.restarted()
  objectScratch(restarted)
  expect(tables(restarted)).toEqual([])
})

it('hands an upload its bytes only where max_memory has room for them', async () => {
  const spool = await objectScratch(new ObjectStorage())()
  const data = bytes(MIB + 5)
  await spool.write(0, data)
  const body = (limit: number): Promise<unknown> =>
    runWithMemory(new MemoryBudget(limit, () => 0), async () => spool.body?.('sdk'))
  await expect(body(MIB)).rejects.toBeInstanceOf(MemoryExhausted)
  expect(same((await body(2 * MIB)) as Uint8Array, data)).toBe(true)
  await spool.close()
})
