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
import { MemoryExhausted } from './errors.ts'
import {
  JsonMemory,
  MemoryBudget,
  bodyLimit,
  checkMemory,
  memoryRoom,
  runWithMemory,
} from './memory.ts'
import { ITEM_BYTES, KEY_BYTES, LIST_BYTES, MAX_BODY_BYTES, OBJECT_BYTES } from './constants.ts'

describe('memory budget', () => {
  it('caps nothing outside a workspace', () => {
    expect(memoryRoom()).toBeNull()
    checkMemory(2 ** 40)
  })

  it('refuses an object past what is left', async () => {
    let stored = 4
    const budget = new MemoryBudget(10, () => stored)
    const seen = await runWithMemory(budget, async () => {
      await Promise.resolve()
      checkMemory(6)
      expect(() => {
        checkMemory(7)
      }).toThrow(MemoryExhausted)
      stored = 12
      return memoryRoom()
    })
    expect(seen).toBe(0)
    expect(memoryRoom()).toBeNull()
  })

  it('caps nothing without a budget', async () => {
    await runWithMemory(null, () => {
      checkMemory(2 ** 40)
      return Promise.resolve()
    })
  })
})

describe('JSON made a part at a time', () => {
  const made = { a: [1, null], b: 'text' }
  const size = OBJECT_BYTES + 2 * KEY_BYTES + LIST_BYTES + 2 * ITEM_BYTES + 4

  it('fits until all of it takes more than is left', async () => {
    await runWithMemory(new MemoryBudget(size + 1, () => 0), () => {
      const memory = new JsonMemory()
      expect([memory.fits(made, null), memory.fits('y'), memory.fits('z')]).toEqual([
        true,
        true,
        false,
      ])
      return Promise.resolve()
    })
  })

  it('is not counted outside a workspace', () => {
    const memory = new JsonMemory()
    expect(memory.fits(made)).toBe(true)
    expect(memory).toEqual(new JsonMemory())
  })
})

it('binds a body ceiling without a memory cap and restores nested bindings', async () => {
  expect(bodyLimit()).toBe(MAX_BODY_BYTES)
  await runWithMemory(
    null,
    async () => {
      expect(bodyLimit()).toBe(17)
      await runWithMemory(
        null,
        () => {
          expect(bodyLimit()).toBe(99)
          return Promise.resolve()
        },
        99,
      )
      expect(bodyLimit()).toBe(17)
    },
    17,
  )
  expect(bodyLimit()).toBe(MAX_BODY_BYTES)
})
