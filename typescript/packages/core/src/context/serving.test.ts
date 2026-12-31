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
import { callersOwn, SERVING, serving } from './serving.ts'

it('ends the mark with its call', () => {
  expect(SERVING.getStore()).toBeUndefined()
  expect(serving(() => SERVING.getStore())).toBe(true)
  expect(SERVING.getStore()).toBeUndefined()
})

it('runs an iterator the caller hands over as its own', async () => {
  const seen: (boolean | undefined)[] = []
  async function* source(): AsyncIterable<number> {
    try {
      for (const item of [1, 2, 3]) {
        seen.push(SERVING.getStore())
        yield await Promise.resolve(item)
      }
    } finally {
      seen.push(SERVING.getStore())
    }
  }
  const pulled = callersOwn(source())[Symbol.asyncIterator]()
  await serving(async () => {
    expect((await pulled.next()).value).toBe(1)
    expect((await pulled.next()).value).toBe(2)
    expect(SERVING.getStore()).toBe(true)
    await pulled.return?.()
  })
  expect(seen).toEqual([false, false, false])
})

it("passes bytes and the workspace's own iterator as they are", () => {
  async function* source(): AsyncIterable<number> {
    yield await Promise.resolve(1)
  }
  const data = new Uint8Array([1])
  expect(callersOwn(data)).toBe(data)
  const own = source()
  expect(serving(() => callersOwn(own))).toBe(own)
})
