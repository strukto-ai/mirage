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
import { IOResult, materialize } from '../../../io/types.ts'
import { Limit, OnExceed } from '../../../types.ts'
import { Channel } from '../../../shell/console/index.ts'
import { interleaved } from '../../../shell/console/utils.ts'
import { guardIO, guardOutput, runWithTimeout, truncateStream } from './limit.ts'
import { CommandTimeoutError } from '../../../errors/types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const TEN = ENC.encode(Array.from({ length: 10 }, (_, i) => `line${String(i)}\n`).join(''))

async function* stream(data: Uint8Array): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  for (let i = 0; i < data.byteLength; i += 7) {
    yield data.subarray(i, i + 7)
  }
}

async function bytesOf(out: Uint8Array | AsyncIterable<Uint8Array> | null): Promise<Uint8Array> {
  if (out === null) return new Uint8Array()
  return materialize(out)
}

describe('guardIO', () => {
  it.each([
    [OnExceed.TRUNCATE, false],
    [OnExceed.TRUNCATE, true],
    [OnExceed.ERROR, false],
    [OnExceed.ERROR, true],
  ])(
    'puts the notice after what the command says as it ends (%s, streamed: %s)',
    async (onExceed, streamed) => {
      const io = new IOResult()
      async function* source(): AsyncGenerator<Uint8Array> {
        const denied = ENC.encode('grep: x: Permission denied\n')
        try {
          await Promise.resolve()
          yield TEN
        } finally {
          if (streamed) io.stderr = stream(denied)
          else io.addStderr(denied)
        }
      }
      const limit = new Limit({ maxLines: 1, onExceed })
      const said: string[] = []
      const guarded = guardIO(source(), io, limit, 'grep') as AsyncIterable<Uint8Array>
      for await (const [channel, data] of interleaved(guarded, io))
        if (channel === Channel.STDERR) said.push(DEC.decode(data))
      expect(said).toEqual([
        'grep: x: Permission denied\n',
        expect.stringMatching(/^grep: output truncated/),
      ])
    },
  )
})

describe('guardOutput', () => {
  it('passes through when limit is null', async () => {
    const [out, err, code] = await guardOutput(TEN, null, 0, null)
    expect(await bytesOf(out)).toEqual(TEN)
    expect(code).toBe(0)
    expect(err).toBeNull()
  })

  it('passes through when under limit', async () => {
    const sg = new Limit({ maxLines: 100 })
    const [out, err] = await guardOutput(TEN, null, 0, sg)
    expect(await bytesOf(out)).toEqual(TEN)
    expect(err).toBeNull()
  })

  it('truncates by lines', async () => {
    const sg = new Limit({ maxLines: 3 })
    const [out, err, code] = await guardOutput(TEN, null, 0, sg)
    expect(DEC.decode(await bytesOf(out))).toBe('line0\nline1\nline2\n')
    expect(code).toBe(0)
    expect(DEC.decode(await materialize(err))).toContain('truncated')
  })

  it('error mode prints nothing and exits 1', async () => {
    const sg = new Limit({ maxLines: 3, onExceed: OnExceed.ERROR })
    const [out, err, code] = await guardOutput(TEN, null, 0, sg)
    expect(await bytesOf(out)).toEqual(new Uint8Array())
    expect(code).toBe(1)
    expect(DEC.decode(await materialize(err))).toContain('truncated')
  })

  it('truncates by bytes', async () => {
    const sg = new Limit({ maxBytes: 10 })
    const [out, err] = await guardOutput(TEN, null, 0, sg)
    expect(await bytesOf(out)).toEqual(TEN.subarray(0, 10))
    expect(DEC.decode(await materialize(err))).toContain('truncated')
  })

  it('truncates streaming input early', async () => {
    const sg = new Limit({ maxLines: 2 })
    const [out, err] = await guardOutput(stream(TEN), null, 0, sg)
    expect(DEC.decode(await bytesOf(out))).toBe('line0\nline1\n')
    expect(DEC.decode(await materialize(err))).toContain('truncated')
  })
})

it.each([1, 2, 20])('intersects limits and detects exact fits with chunks of %i', async (size) => {
  for (const [text, limit, expected, truncated] of [
    ['a\nb\n', new Limit({ maxLines: 2 }), 'a\nb\n', false],
    ['a\nb\nc\nd\n', new Limit({ maxLines: 2, maxBytes: 7 }), 'a\nb\n', true],
    ['abc', new Limit({ maxLines: 0 }), '', true],
    ['abc', new Limit({ maxBytes: 0 }), '', true],
    ['abc', new Limit({ maxBytes: 3 }), 'abc', false],
    ['a\nb', new Limit({ maxLines: 1 }), 'a\n', true],
  ] as const) {
    async function* source(): AsyncIterable<Uint8Array> {
      for (let at = 0; at < text.length; at += size)
        yield await Promise.resolve(new TextEncoder().encode(text.slice(at, at + size)))
    }
    const [out, err] = await guardOutput(source(), null, 0, limit)
    expect(new TextDecoder().decode(await bytesOf(out))).toBe(expected)
    expect(DEC.decode(await materialize(err)).includes('truncated')).toBe(truncated)
  }
})

describe('runWithTimeout', () => {
  it('closes a stream the call answers after its deadline', async () => {
    let closed = 0
    let answer: (value: AsyncIterableIterator<Uint8Array>) => void = () => undefined
    const late = new Promise<AsyncIterableIterator<Uint8Array>>((resolve) => {
      answer = resolve
    })
    await expect(runWithTimeout(late, 0.01, 'follow')).rejects.toBeInstanceOf(CommandTimeoutError)
    answer({
      next: () => Promise.resolve({ value: new Uint8Array(), done: false }),
      return: () => {
        closed += 1
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(closed).toBe(1)
  })

  it('leaves a late answer that does not stream alone', async () => {
    let answer: (value: number) => void = () => undefined
    const late = new Promise<number>((resolve) => {
      answer = resolve
    })
    await expect(runWithTimeout(late, 0.01, 'stat')).rejects.toBeInstanceOf(CommandTimeoutError)
    answer(1)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  // No deadline awaits the call as it is; a refusal that is not an Error
  // comes back as one naming it.
  it('awaits a call with no deadline, and wraps a refusal as an Error', async () => {
    expect(await runWithTimeout(Promise.resolve(7), null, 'stat')).toBe(7)
    expect(await runWithTimeout(Promise.resolve(8), 0, 'stat')).toBe(8)
    const reason: unknown = 'gone'
    const refused = (async (): Promise<number> => {
      await Promise.resolve()
      throw reason
    })()
    await expect(runWithTimeout(refused, 5, 'stat')).rejects.toThrow(/^gone$/)
  })

  // A budget the work before the call already spent times out at once, and
  // the call failing after its deadline is let go, not thrown.
  it('times out at once on a spent budget and lets a late failure go', async () => {
    let fail: (err: Error) => void = () => undefined
    const late = new Promise<number>((_resolve, reject) => {
      fail = reject
    })
    const spent = performance.now() - 10_000
    await expect(runWithTimeout(late, 1, 'stat', spent)).rejects.toBeInstanceOf(CommandTimeoutError)
    fail(new Error('after the deadline'))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
})

// A byte cap cuts the stream at the cap, the notice joining the stderr already
// there; an error-mode cap exits 1; no byte cap passes the stream whole.
describe('truncateStream', () => {
  it('passes a stream whole with no byte cap', async () => {
    const io = new IOResult()
    const out = truncateStream(stream(TEN), io, new Limit({ maxLines: 3 }))
    expect(await materialize(out)).toEqual(TEN)
  })

  it('cuts at the cap after the stderr already there', async () => {
    const io = new IOResult({ stderr: ENC.encode('earlier\n') })
    const limit = new Limit({ maxBytes: 14, onExceed: OnExceed.ERROR })
    const out = await materialize(truncateStream(stream(TEN), io, limit))
    expect(DEC.decode(out)).toBe('line0\nline1\nli')
    expect(DEC.decode(io.stderr as Uint8Array)).toMatch(/^earlier\n.*14 bytes/)
    expect(io.exitCode).toBe(1)
  })

  it('cuts between chunks once the cap is spent exactly', async () => {
    const io = new IOResult()
    const out = await materialize(truncateStream(stream(TEN), io, new Limit({ maxBytes: 7 })))
    expect(DEC.decode(out)).toBe('line0\nl')
    expect(io.exitCode).toBe(0)
  })
})
