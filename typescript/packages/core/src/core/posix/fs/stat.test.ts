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
import { parseEntries, treeCommand } from './stat.ts'

const ENC = new TextEncoder()

describe('treeCommand', () => {
  it('quotes the scope and the format', () => {
    expect(treeCommand('data/a b', null)).toBe(
      "env LC_ALL=C find -L 'data/a b' -printf '%y %m %s %T@ %A@ %U %G %n %b %P\\0'",
    )
  })

  it('bounds the depth', () => {
    expect(treeCommand('/tmp', 1)).toBe(
      "env LC_ALL=C find -L '/tmp' -maxdepth 1 -printf '%y %m %s %T@ %A@ %U %G %n %b %P\\0'",
    )
  })
})

describe('parseEntries', () => {
  it('reads each record', () => {
    const out = ENC.encode(
      'd 755 4096 1700000000.5 1700000001.0 0 0 2 8 \0f 644 3 1 2 1000 50 1 8 x y\0',
    )
    expect(parseEntries(out, 123n)).toEqual([
      {
        kind: 'd',
        mode: 0o755,
        size: 4096,
        mtimeMs: 1700000000500,
        atimeMs: 1700000001000,
        uid: 0,
        gid: 0,
        nlink: 2,
        blocks: 8,
        rel: '',
        askedNs: 123n,
      },
      {
        kind: 'f',
        mode: 0o644,
        size: 3,
        mtimeMs: 1000,
        atimeMs: 2000,
        uid: 1000,
        gid: 50,
        nlink: 1,
        blocks: 8,
        rel: 'x y',
        askedNs: 123n,
      },
    ])
  })

  it.each<[string, number]>([
    ['1700000000.1234567890', 1700000000123],
    ['1.0004999999', 1000],
    ['1.0005000000', 1001],
    ['1.', 1000],
    ['-1.5000000000', -1500],
  ])('keeps %s to the millisecond', (stamp, want) => {
    const entries = parseEntries(ENC.encode(`f 644 0 ${stamp} ${stamp} 0 0 1 0 x\0`), 123n)
    expect(entries?.map((r) => [r.mtimeMs, r.atimeMs])).toEqual([[want, want]])
  })

  it.each([
    'f 644 3 1 2 0 0 1 0 x',
    'f 64z 3 1 2 0 0 1 0 x\0',
    'f 0o644 3 1 2 0 0 1 0 x\0',
    'f 644 -3 1 2 0 0 1 0 x\0',
    'f 644 1_000 1 2 0 0 1 0 x\0',
    'f 644 3 ١ 2 0 0 1 0 x\0',
    'f 644 3 1 2 root root 1 0 x\0',
    'f 644 3 soon 2 0 0 1 0 x\0',
    'f 644 3 1.x 2 0 0 1 0 x\0',
  ])('refuses a malformed record %j', (record) => {
    expect(parseEntries(ENC.encode(record), 123n)).toBeNull()
  })
})
