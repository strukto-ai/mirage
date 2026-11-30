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
import { OpRecord } from '../observe/record.ts'
import { WriteBatch } from './write_batch.ts'

const ENC = new TextEncoder()

/** A store that writes a batch, noting each request it was handed. */
class Store {
  readonly requests: string[][] = []

  constructor(private readonly fail: Error | null = null) {}

  flush = async (
    files: readonly (readonly [string, Uint8Array])[],
  ): Promise<Map<string, OpRecord[]>> => {
    this.requests.push(files.map(([path]) => path))
    await Promise.resolve()
    if (this.fail !== null) throw this.fail
    return new Map(
      files.map(([path]) => [
        path,
        [
          new OpRecord({
            op: 'write',
            path,
            source: 'ram',
            bytes: 1,
            timestamp: 0,
            durationMs: 0,
          }),
        ],
      ]),
    )
  }
}

describe('WriteBatch', () => {
  it('asks each store once, once every seat arrives', async () => {
    // Two writes on one store and one on another join; the fourth seat
    // leaves. Nothing is sent until it does, then each store is asked once
    // and each write gets its own records back.
    const batch = new WriteBatch(4)
    const one = new Store()
    const two = new Store()
    const [first, second, third, fourth] = [batch.seat(), batch.seat(), batch.seat(), batch.seat()]
    const joins = [
      first.join('a', one.flush, '/a/x', ENC.encode('x')),
      second.join('b', two.flush, '/b/y', ENC.encode('y')),
      third.join('a', one.flush, '/a/z', ENC.encode('z')),
    ]
    await Promise.resolve()
    expect(one.requests).toEqual([])
    fourth.leave()
    const answers = await Promise.all(joins)
    expect(one.requests).toEqual([['/a/x', '/a/z']])
    expect(two.requests).toEqual([['/b/y']])
    expect(answers.map((records) => records.map((r) => r.path))).toEqual([
      ['/a/x'],
      ['/b/y'],
      ['/a/z'],
    ])
  })

  it('fails every write on a store whose request fails', async () => {
    const batch = new WriteBatch(3)
    const broken = new Store(new Error('refused'))
    const fine = new Store()
    const [first, second, third] = [batch.seat(), batch.seat(), batch.seat()]
    const answers = await Promise.allSettled([
      first.join('a', broken.flush, '/x', ENC.encode('x')),
      second.join('a', broken.flush, '/y', ENC.encode('y')),
      third.join('b', fine.flush, '/z', ENC.encode('z')),
    ])
    expect(answers.map((a) => a.status)).toEqual(['rejected', 'rejected', 'fulfilled'])
  })

  it('lets a seat join or leave once', () => {
    const seat = new WriteBatch(1).seat()
    expect(seat.open).toBe(true)
    seat.leave()
    seat.leave()
    expect(seat.open).toBe(false)
  })
})
