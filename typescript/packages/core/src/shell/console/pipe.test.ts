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

import { MemoryExhausted, PipeClosed } from '../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { JobConsole } from './job_console.ts'
import { PipeConsole } from './pipe.ts'
import { Channel } from './types.ts'

const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
const dec = (b: Uint8Array): string => new TextDecoder().decode(b)
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('PipeConsole', () => {
  it('buffers writes before the reader takes them', async () => {
    const pipe = new PipeConsole()
    for (const chunk of ['1\n', '2\n', '3\n']) await pipe.emit(Channel.STDOUT, enc(chunk))
    pipe.end()
    const stream = pipe.stream()
    const first = await stream.next()
    expect(dec(first.value as Uint8Array)).toBe('1\n2\n3\n')
    await stream.return(undefined)
    await pipe.drain()
    await expect(pipe.emit(Channel.STDOUT, enc('4\n'))).rejects.toBeInstanceOf(PipeClosed)
  })

  it('ends the stream at a mute and drops what comes after without refusing it', async () => {
    const pipe = new PipeConsole()
    await pipe.emit(Channel.STDOUT, new Uint8Array(65536))
    const blocked = pipe.emit(Channel.STDOUT, enc('blocked'))
    await pipe.emit(Channel.STDERR, enc('err'))
    pipe.mute()
    await blocked
    await pipe.emit(Channel.STDOUT, enc('late'))
    const taken: Uint8Array[] = []
    for await (const chunk of pipe.stream()) taken.push(chunk)
    expect(taken.reduce((n, chunk) => n + chunk.byteLength, 0)).toBe(65536)
    expect(dec(await pipe.snapshot(Channel.STDERR))).toBe('err')
  })

  it('releases a draining writer on reader close and refuses more output', async () => {
    const pipe = new PipeConsole()
    await pipe.emit(Channel.STDOUT, enc('first'))
    let drained = false
    const drain = pipe.drain().then(() => {
      drained = true
    })
    const stream = pipe.stream()
    const first = await stream.next()
    expect(dec(first.value as Uint8Array)).toBe('first')
    await tick()
    expect(drained).toBe(false)
    await stream.return(undefined)
    await drain
    await expect(pipe.emit(Channel.STDOUT, enc('second'))).rejects.toBeInstanceOf(PipeClosed)
  })

  it('blocks the writer on a full buffer until the reader advances', async () => {
    const pipe = new PipeConsole()
    await pipe.emit(Channel.STDOUT, new Uint8Array(65536))
    let written = false
    const writer = pipe.emit(Channel.STDOUT, enc('y')).then(() => {
      written = true
    })
    await tick()
    expect(written).toBe(false)
    const stream = pipe.stream()
    const full = await stream.next()
    expect((full.value as Uint8Array).byteLength).toBe(65536)
    await writer
    expect(dec((await stream.next()).value as Uint8Array)).toBe('y')
    await stream.return(undefined)
  })

  it('lets a writer that is not blocked finish its burst after the reader stops', async () => {
    const pipe = new PipeConsole()
    await pipe.emit(Channel.STDOUT, enc('1\n'))
    const stream = pipe.stream()
    await stream.next()
    await stream.return(undefined)
    await pipe.emit(Channel.STDOUT, enc('2\n'))
    await pipe.drain()
    expect(pipe.closedReader).toBe(true)
  })

  it('keeps stderr without waiting for a stdout reader', async () => {
    const pipe = new PipeConsole()
    await pipe.emit(Channel.STDERR, enc('warning'))
    expect(dec(await pipe.snapshot(Channel.STDERR))).toBe('warning')
  })

  it('passes stderr on to the console it is given', async () => {
    const errors = new JobConsole()
    const pipe = new PipeConsole(false, undefined, null, errors)
    await pipe.emit(Channel.STDERR, enc('e1\n'))
    expect(dec(await errors.snapshot(Channel.STDERR))).toBe('e1\n')
    expect(dec(await pipe.snapshot(Channel.STDERR))).toBe('')
  })

  it("refuses the last stage's write once the shell's reader left", async () => {
    // The last stage writes to the shell's own fd, as bash's does, so a write
    // after that fd's reader left is refused, which ends the stage; a stage
    // before it writes to a pipe of its own, which still takes it.
    const shell = new PipeConsole()
    shell.closeReader()
    const last = new PipeConsole(false, undefined, null, shell, true)
    await expect(last.emit(Channel.STDOUT, enc('x'))).rejects.toBeInstanceOf(PipeClosed)
    expect(last.closedReader).toBe(true)
    const before = new PipeConsole(false, undefined, null, shell)
    await before.emit(Channel.STDOUT, enc('x'))
    expect(before.closedReader).toBe(false)
  })

  it('sends a stream from outside past the pipe', async () => {
    // A stage's own copy of its stdout stays in the pipe; a copy its shell was
    // handed from around the pipeline (`3>&1` there) goes on past it.
    const around = new JobConsole()
    const shell = Symbol('shell')
    const outside = { console: around, owners: new Set([shell]) }
    const pipe = new PipeConsole(false, undefined, null, undefined, false, outside)
    await pipe.emitTo({ owner: shell, channel: Channel.STDOUT }, enc('past\n'))
    await pipe.emitTo({ owner: Symbol('stage'), channel: Channel.STDOUT }, enc('in\n'))
    pipe.end()
    const read: string[] = []
    for await (const chunk of pipe.stream()) read.push(dec(chunk))
    expect(read).toEqual(['in\n'])
    expect(dec(await around.snapshot(Channel.STDOUT))).toBe('past\n')
  })

  it('counts the stderr it keeps against the memory budget', async () => {
    const pipe = new PipeConsole()
    await expect(
      runWithMemory(new MemoryBudget(8, () => 0), async () => {
        for (let i = 0; i < 3; i++) await pipe.emit(Channel.STDERR, enc('abcd'))
      }),
    ).rejects.toThrow(MemoryExhausted)
  })
})
