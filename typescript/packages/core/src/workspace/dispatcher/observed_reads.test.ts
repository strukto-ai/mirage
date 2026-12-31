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
import { OpRecord } from '../../observe/record.ts'
import { PathSpec } from '../../types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Call } from './call.ts'
import { observeReads, observeStream } from './observed_reads.ts'

const read = ({ complete = false, ...changes }: Partial<OpRecord> = {}): OpRecord => {
  const record = new OpRecord({
    op: 'read',
    path: '/data/f',
    source: 'ram',
    bytes: 1,
    timestamp: 0,
    durationMs: 0,
    fingerprint: 'v1',
    ...changes,
  })
  record.complete = complete
  return record
}

const call = (record: OpRecord, kwargs: Record<string, unknown> = {}): Call =>
  ({
    path: PathSpec.fromStrPath('/data/f'),
    kwargs,
    readRecords: [record],
    caller: undefined,
  }) as unknown as Call

const watched = (): { mount: MountEntry; observe: ReturnType<typeof vi.fn> } => {
  const observe = vi.fn()
  return { mount: { cacheManager: { observe } } as unknown as MountEntry, observe }
}

it.each([
  ['a whole read that ended', read({ complete: true }), {}, false, true],
  ['a window of one that ended', read({ complete: true }), { offset: 0, size: 5 }, false, false],
  ['a window whose bytes arrived', read(), { offset: 0, size: 5 }, true, true],
  ['one with no version', read({ fingerprint: null }), {}, true, false],
  ['a read of another path', read({ path: '/data/g' }), {}, true, false],
  ['a stat', read({ op: 'stat' }), {}, true, false],
])('observes %s once its caller had it', (_, record, kwargs, delivered, seen) => {
  const { mount, observe } = watched()
  observeReads(call(record, kwargs), mount, delivered)
  expect(observe.mock.calls.map(([rec]) => rec as OpRecord)).toEqual(seen ? [record] : [])
})

it('observes a stream as its bytes arrive', async () => {
  const { mount, observe } = watched()
  const source = async function* (): AsyncIterable<Uint8Array> {
    yield await Promise.resolve(new Uint8Array())
    yield new Uint8Array([120])
  }
  const stream = observeStream(call(read()), mount, source())
  await stream.next()
  await stream.next()
  expect(observe).not.toHaveBeenCalled()
  await stream.next()
  expect(observe).toHaveBeenCalledTimes(1)
  await stream.return(undefined)
})
