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
import { concat, findBytes, fromHex, startsWith, toHex } from './bytes.ts'

const BYTES = Uint8Array.from([0x00, 0x0f, 0xa0, 0xff])

it('joins, compares and searches byte arrays', () => {
  expect(concat([BYTES, new Uint8Array(), Uint8Array.of(1)])).toEqual(
    Uint8Array.from([0x00, 0x0f, 0xa0, 0xff, 1]),
  )
  expect(startsWith(BYTES, Uint8Array.of(0x00, 0x0f))).toBe(true)
  expect(startsWith(BYTES, Uint8Array.of(0x0f))).toBe(false)
  expect(startsWith(Uint8Array.of(1), BYTES)).toBe(false)
  expect(findBytes(BYTES, Uint8Array.of(0xa0, 0xff))).toBe(2)
  expect(findBytes(BYTES, Uint8Array.of(0x00), 1)).toBe(-1)
  expect(findBytes(BYTES, new Uint8Array(), 3)).toBe(3)
})

it('writes and reads two hex digits a byte', () => {
  expect(toHex(BYTES)).toBe('000fa0ff')
  expect(fromHex('000fa0ff')).toEqual(BYTES)
})
