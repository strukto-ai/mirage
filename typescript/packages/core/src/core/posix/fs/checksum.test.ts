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

import { describe, expect, it, vi } from 'vitest'
import type { RunFn } from '../types.ts'
import { checksum } from './checksum.ts'

const ENC = new TextEncoder()
const SHA256 = 'a'.repeat(64)

function answers(status: number | null, out: string, err = '') {
  return vi.fn<RunFn>(() => Promise.resolve([status, ENC.encode(out), ENC.encode(err)]))
}

describe('checksum', () => {
  it.each([
    ['md5', 'md5sum', '0'.repeat(32)],
    ['sha1', 'sha1sum', '1'.repeat(40)],
    ['sha224', 'sha224sum', '2'.repeat(56)],
    ['sha256', 'sha256sum', SHA256],
    ['sha384', 'sha384sum', '3'.repeat(96)],
    ['sha512', 'sha512sum', '5'.repeat(128)],
  ])("is what the host's sum prints for %s", async (algorithm, tool, digest) => {
    const run = answers(0, `${digest}  -\n`)
    expect(await checksum(run, 'data/a b.txt', algorithm)).toBe(digest)
    expect(run.mock.calls).toEqual([[`${tool} < 'data/a b.txt'`]])
  })

  it('reads an algorithm with no tool without a command', async () => {
    const run = answers(0, '')
    expect(await checksum(run, 'x', 'blake2b')).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it.each<[string, number | null, string, string]>([
    ['a directory', 1, '', 'sha256sum: -: Is a directory\n'],
    ['a missing file', 1, '', 'sh: data/x: No such file or directory\n'],
    ['stderr', 0, `${SHA256}  -\n`, 'warning\n'],
    ['binary mode', 0, `${SHA256} *-\n`, ''],
    ['no newline', 0, `${SHA256}  -`, ''],
    ['a short digest', 0, `${SHA256.slice(1)}  -\n`, ''],
    ['a non-hex digest', 0, `${SHA256.slice(1)}G  -\n`, ''],
    ['an uppercase digest', 0, `${SHA256.toUpperCase()}  -\n`, ''],
    ['a signal', null, '', ''],
  ])('leaves the read on %s', async (_name, status, out, err) => {
    expect(await checksum(answers(status, out, err), 'x', 'sha256')).toBeNull()
  })
})
