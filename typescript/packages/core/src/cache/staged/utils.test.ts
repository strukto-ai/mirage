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
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { heldStat, rewritten, rewrittenSize } from './utils.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

describe('rewritten', () => {
  it.each([
    ['append', 'ab', 'cd', 0, 'abcd'],
    ['pwrite', 'abcdef', 'XY', 2, 'abXYef'],
    ['pwrite', 'ab', 'Z', 4, 'ab\0\0Z'],
    ['pwrite', 'abc', 'XYZW', 1, 'aXYZW'],
    ['pwrite', 'x', '', 4, 'x'],
    ['truncate', 'abcdef', '', 2, 'ab'],
    ['truncate', 'ab', '', 4, 'ab\0\0'],
    ['create', 'kept', '', 0, 'kept'],
  ])('%s of %j leaves what the syscall would', (name, current, data, at, expected) => {
    expect(DEC.decode(rewritten(name, ENC.encode(current), ENC.encode(data), at))).toBe(expected)
  })
})

describe('heldStat', () => {
  it('stats a held new file as a file of its held size', () => {
    const row = heldStat(PathSpec.fromStrPath('/d/new.txt'), 3, null, 'T')
    expect([row.name, row.size, row.type, row.modified]).toEqual(['new.txt', 3, FileType.FILE, 'T'])
  })

  it('keeps the store row but no version of it', () => {
    // The held bytes are no version the store has, so a token on the row
    // would let a reader take them for one.
    const stored = new FileStat({
      name: 'a',
      size: 10,
      modified: 'old',
      fingerprint: 'etag',
      revision: 'r1',
      type: FileType.FILE,
      mode: 0o600,
    })
    const row = heldStat(PathSpec.fromStrPath('/d/a'), 4, stored, 'now')
    expect([row.size, row.modified, row.mode]).toEqual([4, 'now', 0o600])
    expect([row.fingerprint, row.revision]).toEqual([null, null])
  })
})

describe('rewrittenSize', () => {
  it.each([
    ['append', 2, 2, 0, 4],
    ['pwrite', 6, 2, 2, 6],
    ['pwrite', 2, 1, 4, 5],
    ['pwrite', 1, 0, 4, 1],
    ['truncate', 6, 0, 2, 2],
    ['truncate', 0, 0, 2 ** 40, 2 ** 40],
    ['create', 4, 0, 0, 4],
  ])('%s of %d bytes leaves the length rewritten does', (name, current, data, at, expected) => {
    expect(rewrittenSize(name, current, data, at)).toBe(expected)
  })
})
