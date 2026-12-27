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
import { StoredValues } from './stored.ts'

describe('StoredValues', () => {
  it('gives a stored value back as a copy, and null for a missing one', () => {
    const stored = new StoredValues()
    const rows = [{ id: 1 }]
    stored.store('rows', rows)
    rows.push({ id: 2 })
    const loaded = stored.load('rows') as { id: number }[]
    expect(loaded).toEqual([{ id: 1 }])
    loaded.length = 0
    expect(stored.load('rows')).toEqual([{ id: 1 }])
    expect(stored.load('none')).toBeNull()
    expect([stored.has('rows'), stored.has('none')]).toEqual([true, false])
  })

  it('takes a string key and a value JSON carries', () => {
    const stored = new StoredValues()
    expect(() => {
      stored.store(1, 'x')
    }).toThrow(new TypeError('store key must be a string'))
    expect(() => stored.load(null)).toThrow(new TypeError('load key must be a string'))
    const masked = Object.assign([Number.NaN], { every: () => true })
    for (const value of [
      Number.NaN,
      undefined,
      { a: [Infinity] },
      () => 1,
      Array<number>(1),
      masked,
    ]) {
      expect(() => {
        stored.store('bad', value)
      }).toThrow('Only plain serializable objects can be stored')
    }
    stored.store('fine', { a: undefined, b: [1, null] })
    expect(stored.load('fine')).toEqual({ b: [1, null] })
  })

  it('counts the bytes JSON.stringify writes, as the python host does', () => {
    const stored = new StoredValues(12)
    stored.store('a', [1, 2, 3, 4])
    expect(() => {
      stored.store('a', [1, 2, 3, 4, 5])
    }).toThrow(new RangeError('store: the stored values would pass 12 bytes'))
    stored.store('a', { k: 1.0 })
    expect(stored.load('a')).toEqual({ k: 1 })
    stored.store('a', '\ud800')
    expect(stored.load('a')).toBe('\ud800')
  })

  it('holds its keys and values in no more than its room', () => {
    const stored = new StoredValues(18)
    stored.store('a', '12345678')
    expect(() => {
      stored.store('b', 'x')
    }).toThrow(new RangeError('store: the stored values would pass 18 bytes'))
    stored.store('a', '123')
    stored.store('b', '1234')
    expect([stored.load('a'), stored.load('b')]).toEqual(['123', '1234'])
  })

  it('counts a key as JSON.stringify writes it', () => {
    const stored = new StoredValues(10)
    stored.store('kkkkkkk', 0)
    expect(() => {
      stored.store('k', 0)
    }).toThrow(new RangeError('store: the stored values would pass 10 bytes'))
    stored.store('kkkkkkk', 1)
    expect(stored.load('kkkkkkk')).toBe(1)
    const escaped = new StoredValues(9)
    escaped.store('\ud800', 0)
    expect(escaped.load('\ud800')).toBe(0)
  })
})
