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
import { IOResult, materialize } from '../../../../io/types.ts'
import { EvaluationContext } from '../../../evaluation.ts'
import { SessionState } from '../../../session/session.ts'
import { handleXargs } from './xargs.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { FileStat, FileType, MountMode, type PathSpec } from '../../../../types.ts'
import { MountRegistry } from '../../../mount/registry.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { shellJoin } from '../../../../shell/join.ts'
import { JobConsole } from '../../../../shell/console/job_console.ts'
import { Channel } from '../../../../shell/console/types.ts'
import { PipeClosed } from '../../../../io/errors.ts'
import { SIGPIPE } from '../../../../shell/constants.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { ScriptedMachine, ok } from '../../../../../tests/fixtures/machine.ts'
import * as streamModule from '../../../../rs/stream.ts'
import { OpenStream } from '../../../../rs/stream.ts'

const LINE_TOO_LONG = 'xargs: argument line too long\n'

function streamExports(stream: OpenStream): {
  readonly memory: WebAssembly.Memory
  mirage_rs_open_count(): number
} {
  return (
    stream as unknown as {
      exports: { readonly memory: WebAssembly.Memory; mirage_rs_open_count(): number }
    }
  ).exports
}

function many(byte: number, count: number): Uint8Array {
  return new Uint8Array(count).fill(byte)
}

function joinBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values)
}

/** A statement whose stderr is a pipe its reader left (`2>&1`). */
class ClosedStderr extends JobConsole {
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (channel === Channel.STDERR) throw new PipeClosed()
    await super.emit(channel, data)
  }
}

function shell(): { lines: string[]; fn: (line: string) => Promise<IOResult> } {
  const lines: string[] = []
  return {
    lines,
    fn: (line: string) => {
      lines.push(line)
      return Promise.resolve(new IOResult())
    },
  }
}

async function run(
  args: string[],
  input: Uint8Array | AsyncIterable<Uint8Array>,
): Promise<{ lines: string[]; stderr: string; exitCode: number }> {
  const fake = shell()
  const [out, io] = await handleXargs(
    fake.fn,
    args,
    new EvaluationContext(new SessionState({ sessionId: 'bounds' })),
    input,
  )
  await materialize(out)
  return {
    lines: fake.lines,
    stderr: new TextDecoder().decode(await materialize(io.stderr)),
    exitCode: io.exitCode,
  }
}

describe('xargs settlement', () => {
  // The commands run as xargs's output is read, so its result settles only
  // once that output is done, stopped or never read: until then the command's
  // prefix assignments (`PATH=/opt/bin xargs tool`) hold for each run.
  it('settles once the output is done', async () => {
    const fake = shell()
    const context = new EvaluationContext(new SessionState({ sessionId: 'settle' }))
    const [out, io] = await handleXargs(fake.fn, ['echo'], context, text('a'))
    expect(io.output?.settled).toBe(false)
    await materialize(out)
    expect(io.output?.settled).toBe(true)
    const [unread, held] = await handleXargs(fake.fn, ['echo'], context, text('b'))
    await (unread as AsyncIterableIterator<Uint8Array>).return?.()
    expect(held.output?.settled).toBe(true)
    expect(fake.lines).toEqual(['echo a'])
  })
})

describe('xargs past its reader', () => {
  // The reader leaves on the first command's output and the rest runs on: an
  // input that then fails still leaves the stderr that settled, its failure
  // going on after it.
  it('says what settled when the input the reader left fails', async () => {
    // The command still runs when the input fails, and stops short if xargs
    // gives up on it, as a program it kills does: xargs lets it end first.
    let pulls = 0
    let fail = (): void => undefined
    const failed = new Promise<void>((resolve) => {
      fail = resolve
    })
    const input: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<Uint8Array>> => {
          if ((pulls += 1) === 1) return Promise.resolve({ done: false, value: text('a\n') })
          fail()
          return Promise.reject(new Error('input gone'))
        },
      }),
    }
    const fn = async (line: string, opts?: { signal?: AbortSignal }): Promise<IOResult> => {
      await failed
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
      if (opts?.signal?.aborted === true) throw new DOMException('stopped', 'AbortError')
      return new IOResult({ stdout: text(`out ${line}\n`), stderr: text(`err ${line}\n`) })
    }
    const context = new EvaluationContext(new SessionState({ sessionId: 'left' }))
    const [out, io] = await handleXargs(fn, ['-n1', 'echo'], context, input)
    const rows = (out as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = (await rows.next()).value as Uint8Array
    expect(new TextDecoder().decode(first)).toBe('out echo a\n')
    await expect(rows.return?.(undefined)).rejects.toThrow('input gone')
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('err echo a\n')
  })

  // The input stays open after `a`; the command for `a` raises, and its error
  // goes on at once rather than once more input comes.
  it('ends when a command raises while it waits for input', async () => {
    async function* input(): AsyncGenerator<Uint8Array> {
      yield text('a\n')
      await new Promise<void>(() => undefined)
    }
    const fn = async (
      _line: string,
      opts?: { sink?: JobConsole | undefined },
    ): Promise<IOResult> => {
      await opts?.sink?.emit(Channel.STDOUT, text('x\n'))
      throw new Error('run gone')
    }
    const context = new EvaluationContext(new SessionState({ sessionId: 'raised' }))
    const [out] = await handleXargs(fn, ['-P2', '-n1', 'echo'], context, input())
    await expect(materialize(out)).rejects.toThrow('run gone')
  })

  // The command for `a` raises while xargs starts the one for `b`, between its
  // waits for input: its error still goes on at once, though the input stays
  // open.
  it('ends when a command raised between its waits for input', async () => {
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    async function* input(): AsyncGenerator<Uint8Array> {
      yield text('a\n')
      setImmediate(release)
      yield text('b\n')
      await new Promise<void>(() => undefined)
    }
    const fn = async (line: string): Promise<IOResult> => {
      if (line !== 'echo a') return new IOResult()
      await released
      throw new Error('run gone')
    }
    const context = new EvaluationContext(new SessionState({ sessionId: 'between' }))
    const [out] = await handleXargs(fn, ['-P2', '-n1', 'echo'], context, input())
    await expect(materialize(out)).rejects.toThrow('run gone')
  })

  // Stopped while it waits for more input, xargs ends that read, and its line
  // ends with the stop.
  it('ends when its line is stopped while it waits for input', async () => {
    let waiting = (): void => undefined
    const waited = new Promise<void>((resolve) => {
      waiting = resolve
    })
    async function* input(): AsyncGenerator<Uint8Array> {
      yield text('a\n')
      waiting()
      await new Promise<void>(() => undefined)
    }
    const fn = (line: string): Promise<IOResult> =>
      Promise.resolve(new IOResult({ stdout: text(`out ${line}\n`) }))
    const stop = new AbortController()
    const context = new EvaluationContext(new SessionState({ sessionId: 'stopped' }))
    context.frame.abortSignal = stop.signal
    const [out] = await handleXargs(fn, ['-P2', '-n1', 'echo'], context, input())
    const reading = materialize(out)
    await waited
    stop.abort()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  })

  // A run that fails after the reader left has its stderr said once, and
  // its failure goes on as the reader closes.
  it('says once the stderr of a run that fails after the reader left', async () => {
    const fn = async (
      _line: string,
      opts?: { sink?: JobConsole | undefined },
    ): Promise<IOResult> => {
      await opts?.sink?.emit(Channel.STDOUT, text('x\n'))
      await opts?.sink?.emit(Channel.STDERR, text('e\n'))
      throw new Error('run gone')
    }
    const context = new EvaluationContext(new SessionState({ sessionId: 'torn' }))
    const [out, io] = await handleXargs(fn, ['echo'], context, text('a\n'))
    const rows = (out as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = (await rows.next()).value as Uint8Array
    expect(new TextDecoder().decode(first)).toBe('x\n')
    await expect(rows.return?.(undefined)).rejects.toThrow('run gone')
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('e\n')
  })
})

describe('xargs size bounds', () => {
  it.each<[string, string[], string]>([
    ['word', ['echo'], ''],
    ['quoted', ['echo'], "'"],
    ['null', ['-0', 'echo'], ''],
    ['delimiter', ['-d,', 'echo'], ''],
    ['replace', ['-I{}', 'echo', '{}'], ''],
    ['lines', ['-L1', 'echo'], ''],
  ])('an endless %s stops at the size limit', async (_, args, lead) => {
    // GNU 4.10 reports at the first byte past the limit and reads no
    // further: 131072 bytes, eight 16 KiB chunks, not the 16 MiB on offer.
    let pulls = 0
    async function* endless(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(new TextEncoder().encode(lead))
      for (let index = 0; index < 1024; index += 1) {
        pulls += 1
        yield new Uint8Array(16384).fill(0x61)
      }
    }
    const result = await run(args, endless())
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(LINE_TOO_LONG)
    expect(result.lines).toEqual([])
    expect(pulls).toBeLessThanOrEqual(9)
  })

  it.each<[string, string[], Uint8Array]>([
    // The word is too long before the quote opens, or the NUL or the -E
    // word arrives.
    ['quote after', ['echo'], joinBytes(many(0x61, 200000), text("'b"))],
    ['newline in quote', ['echo'], joinBytes(text("'"), many(0x61, 200000), text('\nb\n'))],
    ['NUL after', ['echo'], joinBytes(many(0x61, 200000), text('\0b\n'))],
    ['end word', ['-s', '100', '-E', 'x'.repeat(150), 'echo'], text(`${'x'.repeat(150)} b\n`)],
  ])('a word past the limit ends the input there (%s)', async (_, args, data) => {
    const result = await run(args, data)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(LINE_TOO_LONG)
    expect(result.lines).toEqual([])
  })

  it('counts the filled-in size before building it', async () => {
    // 500 copies of a 100 KB line would be 50 MB before `command too long`.
    // Hold the WebAssembly.Memory reference before the stream closes so a
    // recycled instance (>32 MiB) cannot hide a 50 MB allocation.
    let mem: WebAssembly.Memory | null = null
    let before = 0
    const feedWindow = vi.spyOn(OpenStream.prototype, 'feedWindow')
    feedWindow.mockImplementation(function (this: OpenStream, chunk: Uint8Array) {
      if (mem === null) {
        mem = streamExports(this).memory
        before = mem.buffer.byteLength
      }
      return OpenStream.prototype.feed.call(this, chunk)
    })
    try {
      const result = await run(
        ['-I{}', 'echo', '{}'.repeat(500)],
        joinBytes(many(0x61, 100000), text('\n')),
      )
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toBe('xargs: command too long\n')
      expect(mem).not.toBeNull()
      expect((mem as unknown as WebAssembly.Memory).buffer.byteLength - before).toBeLessThan(
        4 * 1024 * 1024,
      )
    } finally {
      feedWindow.mockRestore()
    }
  })

  it.each<[string, string[], string, number]>([
    ['replace', ['-I{}', 'echo', 'x{}'], 'a\n'.repeat(1000), 1000],
    ['null', ['-0', '-n1', 'echo'], 'a\0'.repeat(1000), 1000],
    ['args', ['-n1', 'echo'], 'a '.repeat(1000), 1000],
    ['lines', ['-L1', 'echo'], 'a\n'.repeat(1000), 1000],
    ['end-of-input', ['-s', '10', 'echo'], 'aaaa bbbb', 2],
  ])('runs each command before the next is built (%s)', async (_, args, input, runs) => {
    // The reader pauses once a command is built, so one built command is
    // held ahead of the running one however many one chunk of input makes.
    let builtCount = 0
    const countBatch = (raw: Uint8Array): Uint8Array => {
      if (raw.byteLength > 1) {
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
        let at = 1
        while (at < raw.byteLength) {
          const tag = raw[at] ?? 0
          at += 1
          if (tag === 1) {
            builtCount += 1
            const argc = view.getUint32(at, true)
            at += 4
            for (let i = 0; i < argc; i += 1) {
              const len = view.getUint32(at, true)
              at += 4 + len
            }
          } else if (tag === 2) {
            const len = view.getUint32(at, true)
            at += 4 + len
          } else if (tag === 3) {
            const len = view.getUint32(at + 1, true)
            at += 5 + len
          }
        }
      }
      return raw
    }
    const origFeed = Object.getOwnPropertyDescriptor(OpenStream.prototype, 'feed')?.value as (
      this: OpenStream,
      chunk: Uint8Array,
    ) => Uint8Array
    const origFinish = Object.getOwnPropertyDescriptor(OpenStream.prototype, 'finish')?.value as (
      this: OpenStream,
    ) => Uint8Array
    const feedSpy = vi.spyOn(OpenStream.prototype, 'feed').mockImplementation(function (
      this: OpenStream,
      chunk: Uint8Array,
    ) {
      return countBatch(origFeed.call(this, chunk))
    })
    const finishSpy = vi.spyOn(OpenStream.prototype, 'finish').mockImplementation(function (
      this: OpenStream,
    ) {
      return countBatch(origFinish.call(this))
    })
    const seen: number[] = []
    try {
      const [out, io] = await handleXargs(
        (): Promise<IOResult> => {
          seen.push(builtCount)
          return Promise.resolve(new IOResult())
        },
        args,
        new EvaluationContext(new SessionState({ sessionId: 'pause' })),
        new TextEncoder().encode(input),
      )
      await materialize(out)
      expect(io.exitCode).toBe(0)
    } finally {
      feedSpy.mockRestore()
      finishSpy.mockRestore()
    }
    expect(seen).toEqual(Array.from({ length: runs }, (_, idx) => idx + 1))
  })

  const noRoom = 'xargs: cannot fit single argument within argument list size limit\n'

  it.each<[string, string[], Uint8Array, string[][]]>([
    // GNU 4.10 skips \v, \f and \r before a word and keeps them in one.
    ['leading CR', ['echo'], text('\rfile\n'), [['echo', 'file']]],
    ['between words', ['echo'], text('\v\fa \r b\rc\n'), [['echo', 'a', 'b\rc']]],
    ['in quotes', ['echo'], text("'\ra' b\n"), [['echo', '\ra', 'b']]],
    ['escaped', ['echo'], text('a\\\rb\n'), [['echo', 'a\rb']]],
    // Skipping one leaves the line's last blank in place for -L.
    ['-L', ['-L1', 'echo'], text('a \v\nb\n'), [['echo', 'a', 'b']]],
    ['-I', ['-I{}', 'echo', '<{}>'], text('\r\vfile\n'), [['echo', '<file>']]],
    ['-E', ['-E', 'STOP', 'echo'], text('a \vSTOP b\n'), [['echo', 'a']]],
    // 0x85 and 0xa0 are bytes like any other.
    [
      '0x85 and 0xa0',
      ['echo'],
      bytes(0xa0, 0x61, 0x20, 0x85, 0x0a),
      [['echo', '\udca0a', '\udc85']],
    ],
  ])('skips VT, FF and CR only before a word (%s)', async (_, args, data, words) => {
    const result = await run(args, data)
    expect(result.lines).toEqual(words.map((line) => shellJoin(line)))
    expect(result.exitCode).toBe(0)
  })

  it.each<[string[], string, string[], string, number]>([
    // With no room after the command, a word with bytes is too long and an
    // empty one cannot fit at all.
    [['-0', '-s', '5', 'echo'], 'abc', [], LINE_TOO_LONG, 1],
    [['-d,', '-s', '5', 'echo'], 'abc', [], LINE_TOO_LONG, 1],
    [['-s', '5', 'echo'], 'abc', [], LINE_TOO_LONG, 1],
    [['-0', '-s', '5', 'echo'], '\0', [], noRoom, 1],
    [['-d,', '-s', '5', 'echo'], ',', [], noRoom, 1],
    [['-s', '5', 'echo'], "''\n", [], noRoom, 1],
    [['-0', '-s', '5', 'echo'], '', ['echo'], '', 0],
    // -I measures a line as its bytes arrive, so a later empty line passes
    // where one byte would not.
    [['-I{}', '-s', '5', 'echo'], "a\n''\n", ['echo', 'echo'], '', 0],
    [['-I{}', '-s', '5', 'echo'], 'a\nb\n', ['echo'], LINE_TOO_LONG, 1],
  ])('no room after the command (%j %j)', async (args, data, lines, stderr, code) => {
    const result = await run(args, text(data))
    expect(result.lines).toEqual(lines)
    expect(result.stderr).toBe(stderr)
    expect(result.exitCode).toBe(code)
  })
})

const XARGS_KILLED = 'xargs: bash: terminated by signal 13\n'

/** An xargs line whose second child runs with its reader gone: the first is
 * cut short as the reader leaves, exiting 141 of the pipe it runs. */
const secondChild = (run: string): string =>
  `b='${run}'; printf 'a\\nb\\nc\\n' | xargs -n1 bash -c "case \\$0 in a) yes | head -c 1000000;; b) $b;; c) echo reached-c >&2;; esac" | head -n1; echo "\${PIPESTATUS[*]}"`

describe('xargs reports a signal only for a child that died of it', () => {
  // A child dies of SIGPIPE when its own write meets the closed pipe, or the
  // program it execs does (`exec`, bash's lone command), and xargs stops with
  // 125; one that handled the write, or exits 141 because a program it ran
  // died, failed with that status, and xargs goes on to exit 123 (bash 5.2.37
  // and findutils 4.10 on debian:stable-slim). Mirrors Python's
  // test_a_signal_is_reported_only_for_a_child_that_died_of_it.
  it.each([
    [
      secondChild('trap "" PIPE; echo second; exit 141'),
      'y\n0 123 0\n',
      'b: line 1: echo: write error: Broken pipe\nreached-c\n',
    ],
    [secondChild('echo second; echo after-b >&2'), 'y\n0 125 0\n', XARGS_KILLED],
    [secondChild('yes | head -c 1000000'), 'y\n0 123 0\n', 'reached-c\n'],
    [secondChild('seq 100000'), 'y\n0 123 0\n', 'reached-c\n'],
    [secondChild('seq 100000 | cat; echo "b=$?" >&2'), 'y\n0 123 0\n', 'b=141\nreached-c\n'],
    [secondChild('exec seq 100000'), 'y\n0 125 0\n', XARGS_KILLED],
    [secondChild('trap "echo x" EXIT; exit 0'), 'y\n0 125 0\n', XARGS_KILLED],
    [secondChild('trap "sleep 0" EXIT; echo second'), 'y\n0 125 0\n', XARGS_KILLED],
    [
      `printf '1\\n100000\\n3\\n' | xargs -n1 bash -c 'seq $0' | head -n1; echo "\${PIPESTATUS[*]}"`,
      '1\n0 125 0\n',
      XARGS_KILLED,
    ],
  ])('%s', async (line, stdout, stderr) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell(line)
      expect([result.stdoutText, result.stderrText]).toEqual([stdout, stderr])
    } finally {
      await ws.close()
    }
  })

  it('names the signal a program on a machine dies of as the child', async () => {
    // A machine's program takes the child's process, so its death is the
    // child's: once a run's write meets the closed pipe, xargs names the
    // signal and stops with 125 (findutils 4.10 on debian:stable-slim).
    // Mirrors Python's test_a_program_on_a_machine_dies_of_the_signal_as_the_child.
    const dev = new ScriptedMachine('dev', () => ok('y\n'.repeat(100000)))
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE, machines: { dev } })
    try {
      const result = await ws.shell(
        `printf 'a\\nb\\n' | xargs -n1 tool | head -n1; echo "\${PIPESTATUS[*]}"`,
      )
      expect([result.stdoutText, result.stderrText]).toEqual([
        'y\n0 125 0\n',
        'xargs: tool: terminated by signal 13\n',
      ])
    } finally {
      await ws.close()
    }
  })
})

/**
 * Answers its next stat of `/data/a.txt` once `late` is set some loop turns
 * after the call, as a backend's round trip can, so a run checked after it
 * would finish its own check first.
 */
class LateStatRAM extends RAMVFS {
  late = false

  override async stat(path: PathSpec): Promise<FileStat> {
    if (this.late && path.virtual === '/data/a.txt') {
      this.late = false
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
    }
    return super.stat(path)
  }
}

describe('xargs exec refusals', () => {
  it('stops with 126 on a path exec refuses, as spelled', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo x > /data/a.txt')
      const result = await ws.shell('cd /data; echo a | xargs ./a.txt/child')
      expect(result.stderrText).toBe('xargs: ./a.txt/child: Not a directory\n')
      expect(result.exitCode).toBe(126)
      const refused = await ws.shell("printf 'a\\nb\\nc\\n' | xargs -P2 -n1 /data/a.txt")
      expect(refused.stderrText).toBe('xargs: /data/a.txt: Permission denied\n')
      expect(refused.exitCode).toBe(126)
    } finally {
      await ws.close()
    }
  })

  it('tries commands in turn, so the first refusal stops it', async () => {
    // GNU tries each command before it starts the next, so under -P the
    // first it cannot run stops it, and a later one is neither tried nor
    // traced, however long the first one's check takes.
    const ram = new LateStatRAM()
    const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo x > /data/a.txt')
      ram.late = true
      const result = await ws.shell("printf 'a\\nb\\nc\\n' | xargs -t -P2 -n1 /data/a.txt")
      expect(result.stderrText).toBe('/data/a.txt a\nxargs: /data/a.txt: Permission denied\n')
      expect(result.exitCode).toBe(126)
    } finally {
      await ws.close()
    }
  })
})

const EXITED = 'xargs: sh: exited with status 255; aborting\n'
const KILLED = 'xargs: sh: terminated by signal 15\n'

describe('xargs reads on and reaps as GNU does', () => {
  it('sees a command that ended after it traces the next', async () => {
    // GNU sees a command end as it reaps it, just before it starts the next,
    // after tracing that one: `a` exits 255 while xargs waits for input, so
    // `b` is traced and does not run. The input comes some turns after `a`
    // returns, once its process has ended.
    let end = (): void => undefined
    const ended = new Promise<void>((resolve) => {
      end = resolve
    })
    async function* input(): AsyncGenerator<Uint8Array> {
      yield text('a\n')
      await ended
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
      yield text('b\n')
    }
    const lines: string[] = []
    const execute = (line: string): Promise<IOResult> => {
      lines.push(line)
      end()
      return Promise.resolve(new IOResult({ exitCode: 255 }))
    }
    const [out, io] = await handleXargs(
      execute,
      ['-t', '-P2', '-n1', 'echo'],
      new EvaluationContext(new SessionState({ sessionId: 'reaped' })),
      input(),
    )
    await materialize(out)
    expect(lines).toEqual(['echo a'])
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
      'echo a\necho b\nxargs: echo: exited with status 255; aborting\n',
    )
    expect(io.exitCode).toBe(124)
  })

  it('starts a command once the reader took what came before', async () => {
    // A reader waiting on the pipe takes what a command wrote before the next
    // one gets to write, as GNU's forked commands find it: once head has its
    // line, each later echo meets the closed pipe.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(
        `(trap '' PIPE; seq 5 | xargs -n1 echo | head -n1 >/dev/null; echo "\${PIPESTATUS[*]}") 2>&1`,
      )
      expect(new TextDecoder().decode(await materialize(io.stdout))).toBe(
        'echo: write error: Broken pipe\n'.repeat(4) + '0 123 0\n',
      )
    } finally {
      await ws.close()
    }
  })

  it('ends commands that end at once in the order they started', async () => {
    // A command xargs starts gets its turn before xargs starts the next, as
    // GNU's children run while it forks: one that takes a turn of the loop
    // before it writes still ends before the one started after it.
    const fn = async (line: string): Promise<IOResult> => {
      if (line === 'echo c') await new Promise((resolve) => setImmediate(resolve))
      return new IOResult({ stdout: text(`${line.slice(-1)}\n`) })
    }
    const [out, io] = await handleXargs(
      fn,
      ['-P4', '-n1', 'echo'],
      new EvaluationContext(new SessionState({ sessionId: 'turns' })),
      text('a b c d'),
    )
    expect(new TextDecoder().decode(await materialize(out))).toBe('a\nb\nc\nd\n')
    expect(io.exitCode).toBe(0)
  })

  it('says what the reader finds while a command runs', async () => {
    // GNU reads its input on while a command runs, so what the reader says
    // about the next command goes out before the running one's output.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell("printf 'a\\nb\\0c\\n' | xargs -n1 echo 2>&1")
      expect(new TextDecoder().decode(await materialize(io.stdout))).toBe(
        'xargs: WARNING: a NUL character occurred in the input.  It cannot be passed through in the argument list.  Did you mean to use the --null option?\na\nb\n',
      )
    } finally {
      await ws.close()
    }
  })

  const waitsForTheReader =
    'i=0; until [ -e /seen ] || [ $i -ge 60 ]; do sleep 0.05; i=$((i+1)); done; echo waited=$((i>=60))'

  it.each([
    [`{ echo a; ${waitsForTheReader}; } | xargs -t -n1 true`, "true a\ntrue 'waited=0'\n"],
    [`echo a | xargs -n1 sh -c 'echo err >&2; ${waitsForTheReader}'`, 'err\nwaited=0\n'],
  ])('hands what it says to its reader as it says it: %s', async (line, expected) => {
    // xargs's stderr is its own fd 2, as its commands' is: a reader on the
    // pipe under 2>&1 has each line as it is said, with no output after it to
    // carry it, so a writer waiting for the reader to see it goes on.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(
        `${line} 2>&1 | while IFS= read -r line; do echo "$line"; touch /seen; done`,
      )
      expect(new TextDecoder().decode(await materialize(io.stdout))).toBe(expected)
    } finally {
      await ws.close()
    }
  })

  it.each([
    [`seq 5 | xargs -t -n1 echo 2>&1 | head -1; echo "\${PIPESTATUS[*]}"`, 'echo 1\n0 141 0\n'],
    [
      `seq 5 | xargs -n1 sh -c 'echo $0; exit 255' 2>&1 | head -1; echo "\${PIPESTATUS[*]}"`,
      '1\n0 141 0\n',
    ],
    [
      `(trap '' PIPE; seq 5 | xargs -t -n1 echo 2>&1 | head -1; echo "\${PIPESTATUS[*]}")`,
      'echo 1\n0 123 0\n',
    ],
  ])('dies of its own write to a pipe its reader left: %s', async (line, expected) => {
    // Under 2>&1 xargs's own next line (a trace, or what it says once head has
    // had its line about a command that exited 255) meets the closed pipe, and
    // SIGPIPE ends it, as it ends GNU's; a shell that ignores the signal has
    // that write fail, and xargs goes on.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(line)
      expect(new TextDecoder().decode(await materialize(io.stdout))).toBe(expected)
    } finally {
      await ws.close()
    }
  })

  it("loses a command's word on its failed write onto a closed stderr", async () => {
    // Where the shell ignores SIGPIPE a command whose write meets the pipe its
    // reader left fails it and says so on its stderr; when that is the closed
    // pipe too, that write fails as well, and the command still ends with its
    // write error's status.
    const session = new SessionState({ sessionId: 'ignored' })
    session.signalTraps.set(SIGPIPE, '')
    const fn = (line: string): Promise<IOResult> =>
      Promise.resolve(new IOResult({ stdout: text(`ran:${line}\n`) }))
    const [out, io] = await handleXargs(
      fn,
      ['-n1', 'seq'],
      new EvaluationContext(session),
      text('1 2 3'),
      { statement: new ClosedStderr() },
    )
    const rows = (out as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = (await rows.next()).value as Uint8Array
    expect(new TextDecoder().decode(first)).toBe('ran:seq 1\n')
    await rows.return?.(undefined)
    expect(io.exitCode).toBe(123)
  })

  it.each<[string, ExecuteFn, string]>([
    [
      'hands back its output',
      () => Promise.resolve(new IOResult({ stdout: text('o\n'), stderr: text('e\n') })),
      'o\n',
    ],
    [
      'writes as it runs',
      async (_line, opts) => {
        // A shell whose write to its stderr meets the closed pipe ends there
        // with 141, as its own process.
        try {
          await opts.sink?.emit(Channel.STDERR, text('e\n'))
        } catch (error) {
          if (!(error instanceof PipeClosed)) throw error
          return new IOResult({ exitCode: 141 })
        }
        return new IOResult({ stdout: text('o\n') })
      },
      '',
    ],
  ])(
    'counts a command whose stderr a closed pipe refuses as dead of SIGPIPE (%s)',
    async (_, fn, stdout) => {
      // A write to its stderr that the closed pipe refuses kills the command
      // with SIGPIPE, as it kills GNU's: what it wrote to stdout still goes on,
      // and xargs's own word on the signal meets the same pipe, which ends
      // xargs with 141.
      const [out, io] = await handleXargs(
        fn,
        ['-n1', 'sh'],
        new EvaluationContext(new SessionState({ sessionId: 'refused' })),
        text('a b'),
        { statement: new ClosedStderr() },
      )
      expect(new TextDecoder().decode(await materialize(out))).toBe(stdout)
      expect(io.exitCode).toBe(141)
    },
  )

  it.each<[string, ExecuteFn, boolean]>([
    [
      'goes on past it',
      async (_line, opts) => {
        // A write it answers itself (a stage of its own pipeline that died of
        // it), so it goes on.
        try {
          await opts.sink?.emit(Channel.STDERR, text('e\n'))
        } catch (error) {
          if (!(error instanceof PipeClosed)) throw error
        }
        return new IOResult({ stdout: text('o\n') })
      },
      false,
    ],
    [
      'ignores SIGPIPE',
      () => Promise.resolve(new IOResult({ stdout: text('o\n'), stderr: text('e\n') })),
      true,
    ],
  ])(
    'keeps the status of a command that outlives a refused stderr write (%s)',
    async (_, fn, ignored) => {
      // One that goes on past the refused write, or whose shell ignores
      // SIGPIPE, ends with its own status, and its output goes on.
      const session = new SessionState({ sessionId: 'outlived' })
      if (ignored) session.signalTraps.set(SIGPIPE, '')
      const [out, io] = await handleXargs(
        fn,
        ['-n1', 'sh'],
        new EvaluationContext(session),
        text('a b'),
        { statement: new ClosedStderr() },
      )
      expect(new TextDecoder().decode(await materialize(out))).toBe('o\no\n')
      expect(io.exitCode).toBe(0)
    },
  )

  it('says its notes before what it runs', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell("printf 'a\\0b\\0' | xargs -0 -E x -t -n1 true 2>&1")
      expect(new TextDecoder().decode(await materialize(io.stdout))).toBe(
        'xargs: warning: the -E option has no effect if -0 or -d is used.\n\ntrue a\ntrue b\n',
      )
    } finally {
      await ws.close()
    }
  })
})

describe('xargs says each command that stops it', () => {
  it.each(['tool', '工具'])(
    'stops with 127 for a program its machine has no file for: %s',
    async (name) => {
      // A machine reports a program it has no file for in the words xargs
      // handed the run (`xargs: NAME: No such file or directory`) and 127,
      // which stops xargs with GNU's 127 as an exec failure does, whatever
      // bytes the name takes.
      const lines: string[] = []
      const said = `xargs: ${name}: No such file or directory\n`
      const fn = async (line: string, opts?: { sink?: JobConsole }): Promise<IOResult> => {
        lines.push(line)
        await opts?.sink?.emit(Channel.STDERR, text(said))
        return new IOResult({ exitCode: 127 })
      }
      const [out, io] = await handleXargs(
        fn,
        ['-n1', name],
        new EvaluationContext(new SessionState({ sessionId: 'unfound' })),
        text('a b'),
      )
      await materialize(out)
      expect(lines).toEqual([shellJoin([name, 'a'])])
      expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(said)
      expect(io.exitCode).toBe(127)
    },
  )

  // Both commands run at once and each that exits 255 or dies of a signal is
  // said as it ends, so the second waits a moment past the first's end; a
  // signal's 125 outranks 255's 124 in either order (findutils 4.10 on
  // debian:stable-slim).
  it.each([
    [
      'both exit 255',
      '[ "$0" = b ] && touch /b; until [ -e /b ]; do sleep 0.01; done; exit 255',
      EXITED + EXITED,
      124,
    ],
    [
      '255 then a signal',
      'if [ "$0" = a ]; then until [ -e /b ]; do sleep 0.01; done; touch /a; exit 255; fi; ' +
        'touch /b; until [ -e /a ]; do sleep 0.01; done; sleep 0.2; kill -TERM $$',
      EXITED + KILLED,
      125,
    ],
    [
      'a signal then 255',
      'if [ "$0" = a ]; then until [ -e /b ]; do sleep 0.01; done; touch /a; kill -TERM $$; fi; ' +
        'touch /b; until [ -e /a ]; do sleep 0.01; done; sleep 0.2; exit 255',
      KILLED + EXITED,
      125,
    ],
  ])('%s', async (_name, script, stderr, code) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`printf 'a\\nb\\n' | xargs -P2 -n1 sh -c '${script}'`)
      expect([io.stderrText, io.exitCode]).toEqual([stderr, code])
    } finally {
      await ws.close()
    }
  })

  it('keeps 124 for a refusal found after another command ended', async () => {
    // The first command exits 255 while the second's check is still out and
    // finds the execute bit gone. GNU tried the second before it saw the
    // first end, so the refusal is said first and the 255 once xargs waits
    // for the first, and xargs ends with 124.
    let check = (): void => undefined
    const checking = new Promise<void>((resolve) => {
      check = resolve
    })
    let end = (): void => undefined
    const ended = new Promise<void>((resolve) => {
      end = resolve
    })
    const modes = [0o755, 0o644]
    const dispatch = async (): Promise<[unknown, IOResult]> => {
      const mode = modes.shift() ?? 0
      if (modes.length === 0) {
        check()
        await ended
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
      }
      return [new FileStat({ name: 'm', type: FileType.FILE, mode }), new IOResult()]
    }
    const execute = async (): Promise<IOResult> => {
      await checking
      end()
      return new IOResult({ exitCode: 255 })
    }
    const [out, io] = await handleXargs(
      execute,
      ['-P2', '-n1', '/m'],
      new EvaluationContext(new SessionState({ sessionId: 'refused' })),
      text('a\nb\n'),
      { dispatch, registry: new MountRegistry({}, MountMode.WRITE) },
    )
    await materialize(out)
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
      'xargs: /m: Permission denied\nxargs: /m: exited with status 255; aborting\n',
    )
    expect(io.exitCode).toBe(124)
  })

  it('runs a command tried before another ended', async () => {
    // The first command exits 255 while the second's check is still out: GNU
    // had tried the second before it saw the first end, so it runs, and xargs
    // sees the first end before it tries the third, which it does not run.
    let check = (): void => undefined
    const checking = new Promise<void>((resolve) => {
      check = resolve
    })
    let end = (): void => undefined
    const ended = new Promise<void>((resolve) => {
      end = resolve
    })
    let stats = 0
    const dispatch = async (): Promise<[unknown, IOResult]> => {
      stats += 1
      if (stats === 2) {
        check()
        await ended
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
      }
      return [new FileStat({ name: 'm', type: FileType.FILE, mode: 0o755 }), new IOResult()]
    }
    const execute = async (line: string): Promise<IOResult> => {
      if (line !== '/m a') return new IOResult({ stdout: text(`${line.slice(-1)}\n`) })
      await checking
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
      end()
      return new IOResult({ exitCode: 255 })
    }
    const [out, io] = await handleXargs(
      execute,
      ['-P3', '-n1', '/m'],
      new EvaluationContext(new SessionState({ sessionId: 'taken' })),
      text('a\nb\nc\n'),
      { dispatch, registry: new MountRegistry({}, MountMode.WRITE) },
    )
    expect(new TextDecoder().decode(await materialize(out))).toBe('b\n')
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
      'xargs: /m: exited with status 255; aborting\n',
    )
    expect(io.exitCode).toBe(124)
  })
})

async function* chunked(data: Uint8Array, sizes: readonly number[]): AsyncGenerator<Uint8Array> {
  let at = 0
  for (const size of sizes) {
    if (at >= data.length) break
    yield await Promise.resolve(data.subarray(at, at + size))
    at += size
  }
  if (at < data.length) yield await Promise.resolve(data.subarray(at))
}

describe('xargs shared rust parity and lifecycle', () => {
  const unmatchedSingle =
    'xargs: unmatched single quote; by default quotes are special to xargs unless you use the -0 option\n'

  it('produces identical -n 2 groups across whole, one-byte, and tricky splits', async () => {
    const sample = text("'a b' c d")
    const expected = ["echo 'a b' c", 'echo d']
    for (const sizes of [
      [sample.length],
      new Array<number>(sample.length).fill(1),
      [2, 3, 2, 2],
      [4, 5],
    ]) {
      const result = await run(['-n', '2', 'echo'], chunked(sample, sizes))
      expect(result.lines).toEqual(expected)
      expect(result.exitCode).toBe(0)
    }

    const rich = joinBytes(text(`"a\\b" '' "" e\\ f é 😀 `), bytes(0xff, 0x85))
    const expectedRich = [
      shellJoin(['echo', 'a\\b', '']),
      shellJoin(['echo', '', 'e f']),
      shellJoin(['echo', 'é', '😀']),
      shellJoin(['echo', '\udcff\udc85']),
    ]
    for (const sizes of [
      [rich.length],
      new Array<number>(rich.length).fill(1),
      [3, 1, 5, 2, 4, 2, 3, 2],
    ]) {
      const result = await run(['-n', '2', 'echo'], chunked(rich, sizes))
      expect(result.lines).toEqual(expectedRich)
      expect(result.exitCode).toBe(0)
    }

    const broken = text("'a b' c 'unterminated\n")
    for (const sizes of [[broken.length], new Array<number>(broken.length).fill(1), [8, 4, 10]]) {
      const result = await run(['-n', '2', 'echo'], chunked(broken, sizes))
      expect(result.lines).toEqual(["echo 'a b' c"])
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toBe(unmatchedSingle)
    }
  })

  it.each<[string[], string, string[], string, number]>([
    [['-n1', '-E', 'STOP', 'echo'], 'a\nSTOP', ['echo a'], '', 0],
    [['-I{}', '-E', 'STOP', 'echo', '{}'], 'a\nSTOP', ['echo a'], '', 0],
    [['-I', '', 'echo'], 'a\n', ['echo'], '', 0],
    [
      ['-I{}', '-s', '10', 'e', 'aaaa', 'bbbb', '{}{}{}'],
      'ccc\n',
      [],
      'xargs: argument list too long\n',
      1,
    ],
    [['-n', '99999999999999999999', 'echo'], 'a b\n', ['echo a b'], '', 0],
  ])(
    'matches mid-chunk -E, -I order, and huge counts (%j)',
    async (args, data, lines, stderr, code) => {
      const result = await run(args, text(data))
      expect(result.lines).toEqual(lines)
      expect(result.stderr).toBe(stderr)
      expect(result.exitCode).toBe(code)
    },
  )

  it('refuses NO_ROOM before reading stdin', async () => {
    let pulls = 0
    async function* source(): AsyncGenerator<Uint8Array> {
      pulls += 1
      yield await Promise.resolve(text('a\n'))
    }
    const result = await run(['-s', '3', 'echo'], source())
    expect(pulls).toBe(0)
    expect(result.lines).toEqual([])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe(
      'xargs: cannot fit single argument within argument list size limit\n',
    )
  })

  it.each<[number, number]>([
    [1, 2],
    [2, 3],
  ])('bounds read-ahead with gated slow children (-P%d)', async (procs, maxPulled) => {
    let pulled = 0
    let markStarted = (): void => undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const seenPulled: number[] = []
    async function* source(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 10; i += 1) {
        pulled += 1
        yield await Promise.resolve(text(`item${String(i)}\n`))
      }
    }
    const execute = async (line: string): Promise<IOResult> => {
      seenPulled.push(pulled)
      if (seenPulled.length <= procs) {
        if (seenPulled.length === procs) markStarted()
        await gate
      }
      return new IOResult({ stdout: text(`${line}\n`) })
    }
    const [out, io] = await handleXargs(
      execute,
      [`-P${String(procs)}`, '-n1', 'echo'],
      new EvaluationContext(new SessionState({ sessionId: `slow-${String(procs)}` })),
      source(),
    )
    const reading = materialize(out)
    await started
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
    expect(pulled).toBeLessThanOrEqual(maxPulled)
    release()
    const output = new TextDecoder().decode(await reading)
    expect(io.exitCode).toBe(0)
    expect(output.trim().split('\n')).toHaveLength(10)
  })

  it('closes the Rust WASM stream before a rejecting source.return() and leaves open count idle', async () => {
    const probe = await streamModule.openStream('xargs', {
      base: ['echo'],
      width: 1024,
    })
    const exports = streamExports(probe)
    probe.close()
    const idleCount = exports.mirage_rs_open_count()

    let pulled = 0
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<Uint8Array>> => {
          pulled += 1
          if (pulled === 1) return Promise.resolve({ done: false, value: text('a\nb\nc\n') })
          if (pulled === 2) return Promise.resolve({ done: false, value: text('d\n') })
          return Promise.resolve({ done: true, value: undefined })
        },
        return: (): Promise<IteratorResult<Uint8Array>> =>
          Promise.reject(new Error('source close failed')),
      }),
    }
    const lines: string[] = []
    const execute = (line: string): Promise<IOResult> => {
      lines.push(line)
      return Promise.resolve(new IOResult({ exitCode: 255 }))
    }
    const [out] = await handleXargs(
      execute,
      ['-n1', 'sh'],
      new EvaluationContext(new SessionState({ sessionId: 'close-reject' })),
      source,
    )
    await expect(materialize(out)).rejects.toThrow('source close failed')
    expect(lines).toEqual(['sh a'])
    expect(exports.mirage_rs_open_count()).toBe(idleCount)

    const next = await run(['-n1', 'echo'], text('ok\n'))
    expect(next.lines).toEqual(['echo ok'])
    expect(next.exitCode).toBe(0)
  })
})
