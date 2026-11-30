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

import type { OpRecord } from '../observe/record.ts'
import type { BatchFlush } from './types.ts'

interface Joined {
  readonly virtual: string
  readonly data: Uint8Array
  readonly resolve: (records: OpRecord[]) => void
  readonly reject: (err: unknown) => void
}

// Hand one store the writes that joined on it and answer each; the failure
// of the request is every write's.
async function flushGroup(flush: BatchFlush, joined: readonly Joined[]): Promise<void> {
  let records: ReadonlyMap<string, OpRecord[]>
  try {
    records = await flush(joined.map((one) => [one.virtual, one.data] as const))
  } catch (err) {
    for (const one of joined) one.reject(err)
    return
  }
  for (const one of joined) one.resolve([...(records.get(one.virtual) ?? [])])
}

/**
 * The writes one call makes together, collected so each store takes its
 * share in one request. Each write runs the whole path a single write runs,
 * every check included, and holds a seat. Where its store would be asked, a
 * write whose mount writes a batch joins with its bytes; any other leaves.
 * Once every seat has joined or left, each store is handed what joined on it
 * in one `batchWrite`, and each joined write goes on with its own share of the
 * answer. Mirrors Python's `WriteBatch`.
 */
export class WriteBatch {
  private waiting: number
  private groups = new Map<string, [BatchFlush, Joined[]]>()

  /** @param size the number of writes, one seat each. */
  constructor(size: number) {
    this.waiting = size
  }

  /** A seat for one more of the writes. */
  seat(): WriteSeat {
    return new WriteSeat(this)
  }

  /** A seat's write joining with its bytes; see `WriteSeat.join`. */
  join(group: string, flush: BatchFlush, virtual: string, data: Uint8Array): Promise<OpRecord[]> {
    return new Promise<OpRecord[]>((resolve, reject) => {
      let entry = this.groups.get(group)
      if (entry === undefined) {
        entry = [flush, []]
        this.groups.set(group, entry)
      }
      entry[1].push({ virtual, data, resolve, reject })
      this.arrive()
    })
  }

  /** One more seat joined or left; the last sends every store its request. */
  arrive(): void {
    this.waiting -= 1
    if (this.waiting !== 0) return
    const groups = this.groups
    this.groups = new Map()
    for (const [flush, joined] of groups.values()) void flushGroup(flush, joined)
  }
}

/**
 * One write's place in a `WriteBatch`: it joins once, with its bytes, or
 * leaves. Mirrors Python's `WriteSeat`.
 */
export class WriteSeat {
  private taken = false

  constructor(private readonly batch: WriteBatch) {}

  /** Whether the write may still join. */
  get open(): boolean {
    return !this.taken
  }

  /**
   * Hand the store's request this write's bytes and wait for it; resolves
   * with what the request recorded for this file.
   *
   * @param group the store the write lands on; writes of one group go in one
   *   request.
   * @param flush that store's batch write.
   * @param virtual the file's virtual path.
   * @param data its whole content.
   */
  join(group: string, flush: BatchFlush, virtual: string, data: Uint8Array): Promise<OpRecord[]> {
    this.taken = true
    return this.batch.join(group, flush, virtual, data)
  }

  /** Give the seat up: the write lands on its own or not at all. A seat
   * already joined or left stays as it is. */
  leave(): void {
    if (this.taken) return
    this.taken = true
    this.batch.arrive()
  }
}
