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
import { lineCount } from './read.ts'

const ENC = new TextEncoder()

function answers(status: number | null, out: string, err = '') {
  return vi.fn<RunFn>(() => Promise.resolve([status, ENC.encode(out), ENC.encode(err)]))
}

describe('lineCount', () => {
  it.each(['42\n', '     42\n'])('is what wc counts: %j', async (out) => {
    const run = answers(0, out)
    expect(await lineCount(run, 'data/a b.txt')).toBe(42)
    expect(run.mock.calls).toEqual([["env LC_ALL=C wc -l < 'data/a b.txt'"]])
  })

  it.each<[string, number | null, string, string]>([
    ['a directory', 1, '', "wc: 'standard input': Is a directory\n"],
    ['a missing file', 1, '', 'sh: data/x: No such file or directory\n'],
    ['stderr', 0, '3\n', 'warning\n'],
    ['no newline', 0, '3', ''],
    ['more than a count', 0, '3 x\n', ''],
    ['a signal', null, '', ''],
  ])('leaves the read on %s', async (_name, status, out, err) => {
    expect(await lineCount(answers(status, out, err), 'x')).toBeNull()
  })
})
