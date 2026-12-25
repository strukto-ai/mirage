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
import { IOResult } from '../../io/types.ts'
import { Channel } from './index.ts'
import { interleaved } from './utils.ts'

describe('interleaved', () => {
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

  it('puts handed errors among the output', async () => {
    const io = new IOResult()
    async function* stream(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      io.stderrPieces?.push(encode('e1'))
      yield encode('o1')
      io.stderrPieces?.push(encode('e2'))
      yield encode('o2')
      io.stderrPieces?.push(encode('e3'))
    }
    const got: [Channel, string][] = []
    for await (const [channel, chunk] of interleaved(stream(), io)) {
      got.push([channel, decode(chunk)])
    }
    expect(got).toEqual([
      [Channel.STDERR, 'e1'],
      [Channel.STDOUT, 'o1'],
      [Channel.STDERR, 'e2'],
      [Channel.STDOUT, 'o2'],
      [Channel.STDERR, 'e3'],
    ])
    expect(io.stderrPieces).toBeNull()
    expect(io.stderr).toBeNull()
  })

  it('keeps what it did not say when stopped early', async () => {
    const io = new IOResult()
    async function* stream(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      io.stderrPieces?.push(encode('e1'), encode('e2'))
      yield encode('o1')
    }
    const pairs = interleaved(stream(), io)
    const first = await pairs.next()
    expect((first.value as [Channel, Uint8Array])[1]).toEqual(encode('e1'))
    await pairs.return(undefined)
    expect(decode(io.stderr as Uint8Array)).toBe('e2')
    expect(io.stderrPieces).toBeNull()
  })
})
