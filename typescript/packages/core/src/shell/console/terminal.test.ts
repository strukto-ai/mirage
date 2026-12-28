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
import { CHUNK_SIZE } from '../../io/cooperative.ts'
import { MemoryExhausted, PipeClosed } from '../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { TRACE_CONTENT_MAX_BYTES_ENV } from '../../observe/constants.ts'
import { concat } from '../../utils/bytes.ts'
import { Recorder } from '../descriptors.ts'
import { Capture, Channel, JobConsole, Tee, Terminal } from './index.ts'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** A reader that lets the loop turn before it takes each chunk. */
class Paced extends JobConsole {
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    await turn()
    await super.emit(channel, data)
  }
}

/** Write a numbered line as a job on every turn of the loop until `stop.done`. */
async function writeUntil(tty: Terminal, stop: { done: boolean }): Promise<void> {
  let count = 0
  while (!stop.done) {
    count += 1
    await tty.jobs.emit(Channel.STDOUT, enc(`${String(count)}\n`))
    await turn()
  }
}

/** A reader whose writes wait for `release`. */
class Stalled extends JobConsole {
  release: () => void = () => undefined
  private enter: () => void = () => undefined
  readonly entered = new Promise<void>((resolve) => (this.enter = resolve))
  private readonly released = new Promise<void>((resolve) => (this.release = resolve))

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    this.enter()
    await this.released
    await super.emit(channel, data)
  }
}
const dec = ([out, err]: [Uint8Array, Uint8Array]): [string, string] => [
  new TextDecoder().decode(out),
  new TextDecoder().decode(err),
]

describe('Terminal', () => {
  it('hands over an output in one piece without copying it', async () => {
    const tty = new Terminal()
    const page = enc('page\n')
    await tty.emit(Channel.STDOUT, page)
    await tty.emit(Channel.STDERR, enc('two\n'))
    await tty.emit(Channel.STDERR, enc('words\n'))
    const taken = tty.drain()
    expect(taken[0]).toBe(page)
    expect(dec(taken)).toEqual(['page\n', 'two\nwords\n'])
  })

  it("keeps the host's notes behind what the line wrote, while they fit", async () => {
    const tty = new Terminal()
    await runWithMemory(new MemoryBudget(16, () => 0), async () => {
      await tty.emit(Channel.STDERR, enc('warn\n'))
      tty.note('one')
      tty.note('two')
      tty.note('three')
    })
    expect(dec(tty.drain())).toEqual(['', 'warn\none\ntwo\n'])
    tty.note('free')
    expect(dec(tty.take())).toEqual(['', 'free\n'])
  })

  it('a line takes what reached the terminal in order', async () => {
    const tty = new Terminal()
    await tty.jobs.emit(Channel.STDOUT, enc('early\n'))
    await tty.emit(Channel.STDOUT, enc('line\n'))
    await tty.emit(Channel.STDERR, enc('warn\n'))
    await tty.jobs.emit(Channel.STDOUT, enc('late\n'))
    expect(dec(tty.take())).toEqual(['early\nline\nlate\n', 'warn\n'])
    expect(dec(tty.take())).toEqual(['', ''])
  })

  it("an entry takes what reached the terminal since the one before, a drain's put back among it", async () => {
    const tty = new Terminal()
    await tty.attach(null)
    await tty.emit(Channel.STDOUT, enc('a\n'))
    expect(dec(tty.entry())).toEqual(['a\n', ''])
    await tty.emit(Channel.STDOUT, enc('b\n'))
    await tty.emit(Channel.STDERR, enc('w\n'))
    const [out, err] = tty.drain()
    tty.putBack(out, err)
    await tty.emit(Channel.STDOUT, enc('c\n'))
    expect(dec(tty.entry())).toEqual(['b\nc\n', 'w\n'])
    expect(dec(tty.entry())).toEqual(['', ''])
    expect(dec(tty.take())).toEqual(['a\nb\nc\n', 'w\n'])
  })

  it('a job writes into the statement running, never one already left', async () => {
    const tty = new Terminal()
    const statement = new Recorder()
    const abandoned = new Recorder()
    const leave = tty.jobs.record(statement)
    await tty.jobs.emit(Channel.STDOUT, enc('bg\n'))
    const leaveAbandoned = tty.jobs.record(abandoned)
    await tty.jobs.emit(Channel.STDOUT, enc('inner\n'))
    leave()
    leaveAbandoned()
    await tty.jobs.emit(Channel.STDOUT, enc('after\n'))
    expect(await statement.take()).toEqual([[Channel.STDOUT, enc('bg\n')]])
    expect(await abandoned.take()).toEqual([[Channel.STDOUT, enc('inner\n')]])
    expect(dec(tty.take())).toEqual(['after\n', ''])
  })

  it('a reader gets what waited and then everything', async () => {
    const tty = new Terminal()
    await tty.jobs.emit(Channel.STDOUT, enc('waited\n'))
    const reader = new JobConsole()
    await tty.attach(reader)
    await tty.emit(Channel.STDOUT, enc('now\n'))
    expect(new TextDecoder().decode(await reader.snapshot(Channel.STDOUT))).toBe('waited\nnow\n')
    expect(dec(tty.take())).toEqual(['', ''])
  })

  it('a job writing while a reader attaches lands after what waited', async () => {
    const tty = new Terminal()
    await tty.jobs.emit(Channel.STDOUT, enc('one\n'))
    await tty.jobs.emit(Channel.STDOUT, enc('two\n'))
    const reader = new Stalled()
    const attach = tty.attach(reader)
    await reader.entered
    let landed = false
    const job = tty.jobs.emit(Channel.STDOUT, enc('meanwhile\n')).then(() => {
      landed = true
    })
    await turn()
    expect(landed).toBe(false)
    reader.release()
    await attach
    await job
    expect(new TextDecoder().decode(await reader.snapshot(Channel.STDOUT))).toBe(
      'one\ntwo\nmeanwhile\n',
    )
    expect(tty.reader).toBe(reader)
  })

  it('bounds the streamed stdout prefix and resets it per line', async () => {
    const tty = new Terminal()
    await tty.jobs.emit(Channel.STDOUT, enc('queued '))
    const reader = new JobConsole()
    await tty.attach(reader)
    const payload = enc('€'.repeat(CHUNK_SIZE))
    await tty.emit(Channel.STDOUT, payload.subarray(0, 2))
    await tty.emit(Channel.STDERR, enc('warning'))
    await tty.emit(Channel.STDOUT, payload.subarray(2))
    const shown = concat([enc('queued '), payload])
    expect(tty.stdoutPrefix).toEqual(shown.subarray(0, CHUNK_SIZE))
    expect(await reader.snapshot(Channel.STDOUT)).toEqual(shown)
    expect(dec(tty.take())).toEqual(['', ''])
    expect(tty.stdoutPrefix.byteLength).toBe(0)
    await tty.attach(new JobConsole())
    await tty.emit(Channel.STDOUT, enc('next'))
    expect(tty.stdoutPrefix).toEqual(enc('next'))
    tty.dropLine()
    expect(tty.stdoutPrefix.byteLength).toBe(0)
  })

  it('reserves its prefix as output arrives, not up front', async () => {
    vi.stubEnv(TRACE_CONTENT_MAX_BYTES_ENV, String(1024 * 1024))
    try {
      const tty = new Terminal()
      const reserved = () => (tty as unknown as { prefix: Uint8Array }).prefix.byteLength
      await tty.attach(new JobConsole())
      expect(reserved()).toBe(0)
      await tty.emit(Channel.STDOUT, enc('hello'))
      expect(tty.stdoutPrefix).toEqual(enc('hello'))
      expect(reserved()).toBe(5)
      const more = new Uint8Array(CHUNK_SIZE * 2).fill(1)
      await tty.emit(Channel.STDOUT, more)
      expect(tty.stdoutPrefix).toEqual(concat([enc('hello'), more]))
      expect(reserved()).toBe(5 + more.byteLength)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('a noisy job does not hold a reader from attaching', async () => {
    const tty = new Terminal()
    const stop = { done: false }
    const job = writeUntil(tty, stop)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const reader = new Paced()
    await tty.attach(reader)
    expect(tty.reader).toBe(reader)
    stop.done = true
    await job
    const lines = new TextDecoder()
      .decode(await reader.snapshot(Channel.STDOUT))
      .split('\n')
      .filter((line) => line !== '')
    expect(lines).toEqual(lines.map((_, i) => String(i + 1)))
  }, 1000)

  it('a line ended while its reader attaches never attaches it', async () => {
    const tty = new Terminal()
    await tty.jobs.emit(Channel.STDOUT, enc('waited\n'))
    const reader = new Stalled()
    const attach = tty.attach(reader)
    await reader.entered
    const job = tty.jobs.emit(Channel.STDOUT, enc('meanwhile\n'))
    await turn()
    tty.dropLine()
    await job
    reader.release()
    await attach
    expect(tty.reader).toBeNull()
    await tty.jobs.emit(Channel.STDOUT, enc('later\n'))
    expect(dec(tty.take())).toEqual(['meanwhile\nlater\n', ''])
  })

  it('an abandoned line keeps only its jobs output', async () => {
    const tty = new Terminal()
    await tty.emit(Channel.STDOUT, enc('line\n'))
    await tty.jobs.emit(Channel.STDOUT, enc('job\n'))
    tty.dropLine()
    expect(dec(tty.take())).toEqual(['job\n', ''])
  })

  it('a hand-over puts what is left ahead on the next terminal', async () => {
    const tty = new Terminal()
    const to = new Terminal()
    await tty.jobs.emit(Channel.STDOUT, enc('left\n'))
    await to.jobs.emit(Channel.STDOUT, enc('meanwhile\n'))
    tty.handOver(to)
    expect(tty.chunks).toEqual([])
    await tty.jobs.emit(Channel.STDOUT, enc('after\n'))
    expect(dec(to.take())).toEqual(['left\nmeanwhile\nafter\n', ''])
  })

  it('an attached reader takes what was handed back first', async () => {
    const tty = new Terminal()
    const to = new Terminal()
    const reader = new JobConsole()
    await to.attach(reader)
    await tty.jobs.emit(Channel.STDOUT, enc('saved\n'))
    tty.handOver(to)
    await to.emit(Channel.STDOUT, enc('newer\n'))
    expect(new TextDecoder().decode(await reader.snapshot(Channel.STDOUT))).toBe('saved\nnewer\n')
    expect(to.reader).toBe(reader)
  })

  it('bounded output goes back ahead of later output', async () => {
    const tty = new Terminal()
    await tty.emit(Channel.STDOUT, enc('long line\n'))
    const [out, err] = tty.drain()
    await tty.jobs.emit(Channel.STDOUT, enc('later\n'))
    tty.putBack(out.subarray(0, 4), err)
    expect(dec(tty.take())).toEqual(['longlater\n', ''])
  })

  it('keeps only what fits in the memory budget', async () => {
    const tty = new Terminal()
    const write = (data: string) => () => tty.emit(Channel.STDOUT, enc(data))
    await runWithMemory(new MemoryBudget(8, () => 0), write('abcd'))
    await runWithMemory(new MemoryBudget(8, () => 0), write('efgh'))
    await expect(runWithMemory(new MemoryBudget(8, () => 0), write('i'))).rejects.toThrow(
      MemoryExhausted,
    )
    expect(dec(tty.take())).toEqual(['abcdefgh', ''])
    await runWithMemory(new MemoryBudget(8, () => 0), write('12345678'))
    expect(tty.held).toBe(8)
  })

  it('counts nothing it hands to its reader', async () => {
    const tty = new Terminal()
    await tty.attach(new JobConsole())
    await runWithMemory(new MemoryBudget(8, () => 0), () =>
      tty.emit(Channel.STDOUT, enc('x'.repeat(16))),
    )
    expect(tty.held).toBe(0)
  })
})

describe('Tee', () => {
  it('keeps the console and copies the bytes', async () => {
    const console_ = new JobConsole()
    const copy = new JobConsole()
    await new Tee(console_, copy).emit(Channel.STDOUT, enc('x'))
    expect(new TextDecoder().decode(await console_.snapshot(Channel.STDOUT))).toBe('x')
    expect(new TextDecoder().decode(await copy.snapshot(Channel.STDOUT))).toBe('x')
  })
})

it('keeps only what was said of a capture past its limit', async () => {
  let ended = 0
  const capture = new Capture(4, () => {
    ended += 1
  })
  // A newline counts once something follows it, and a NUL byte never.
  for (const chunk of ['ab\n\0', 'c', '\n\n']) await capture.emit(Channel.STDOUT, enc(chunk))
  expect(capture.over).toBe(false)
  for (const chunk of ['d', 'd'])
    await expect(capture.emit(Channel.STDOUT, enc(chunk))).rejects.toBeInstanceOf(PipeClosed)
  await capture.emit(Channel.STDERR, enc('why\n'))
  expect([capture.over, ended]).toEqual([true, 1])
  expect(capture.take()).toEqual([new Uint8Array(), enc('why\n')])
})

it('sends a stream from outside a capture on', async () => {
  // A capture (`$( )`) keeps what its shell and its jobs write, except to a
  // stream they were handed from around it.
  const around = new JobConsole()
  const shell = Symbol('shell')
  const outside = { console: around, owners: new Set([shell]) }
  const capture = new Capture(null, () => undefined, outside)
  const copied = { owner: shell, channel: Channel.STDOUT }
  await capture.emitTo(copied, enc('line\n'))
  await capture.jobs.emitTo(copied, enc('job\n'))
  await capture.emitTo({ owner: Symbol('own'), channel: Channel.STDOUT }, enc('kept\n'))
  const text = (data: Uint8Array): string => new TextDecoder().decode(data)
  expect(text(await around.snapshot(Channel.STDOUT))).toBe('line\njob\n')
  expect(capture.chunks.map(([, data]) => text(data))).toEqual(['kept\n'])
})

it('says the stderr of a capture as its shell does', async () => {
  // Its shell's stderr is its own too, so what it and its jobs say there goes out
  // at once, and only its value is kept.
  const said: Uint8Array[] = []
  const say = (data: Uint8Array): Promise<void> => {
    said.push(data)
    return Promise.resolve()
  }
  const capture = new Capture(null, undefined, null, say)
  await capture.emit(Channel.STDERR, enc('line'))
  await capture.jobs.emit(Channel.STDERR, enc('job'))
  await capture.emit(Channel.STDOUT, enc('value'))
  expect(said).toEqual([enc('line'), enc('job')])
  expect(capture.take()).toEqual([enc('value'), new Uint8Array()])
})
