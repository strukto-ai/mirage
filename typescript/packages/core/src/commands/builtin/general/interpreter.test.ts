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
import { CHUNK_SIZE } from '../../../io/constants.ts'
import { MemoryExhausted, PipeClosed } from '../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { Channel, JobConsole } from '../../../shell/console/index.ts'
import type { LanguageRuntime } from '../../../runtime/language.ts'
import type { OutputFn, RunResult } from '../../../runtime/types.ts'
import { MountMode } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { STOP_WAIT_SECONDS } from '../../../execution/job/constants.ts'
import { ABORT_JOIN_MS } from '../../../utils/constants.ts'
import type { Context } from '../../types.ts'
import { Relay, lineOutput, runInterpreter, runOutput } from './interpreter.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

async function ran(output: OutputFn, errors: OutputFn): Promise<RunResult> {
  await output(ENC.encode('out'))
  await errors(ENC.encode('err'))
  return { exitCode: 3 }
}

async function outThenErr(output: OutputFn, errors: OutputFn): Promise<RunResult> {
  await output(ENC.encode('a'))
  await errors(ENC.encode('e'))
  return { exitCode: 0 }
}

async function saidOnStderr(_output: OutputFn, errors: OutputFn): Promise<RunResult> {
  await errors(ENC.encode('run\n'))
  return { exitCode: 0 }
}

/** An input that ends at once and records its close. */
class Input implements AsyncIterableIterator<Uint8Array> {
  closed = false

  next(): Promise<IteratorResult<Uint8Array>> {
    return Promise.resolve({ done: true, value: undefined })
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    this.closed = true
    return Promise.resolve({ done: true, value: undefined })
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('runInterpreter', () => {
  // A kill reaches the interpreter as an abort, which stops the job that
  // ran it; it is no failure of the program's to report on stderr.
  it('lets an abort through rather than reporting it', async () => {
    const abort = new AbortController()
    abort.abort()
    const runtime = {
      execute: () => Promise.reject(new DOMException('execute aborted', 'AbortError')),
    } as unknown as LanguageRuntime
    const ctx = { signal: abort.signal } as unknown as Context
    const out = runInterpreter('python3', runtime, [], [], ctx, null)
    await expect(materialize(out?.[0])).rejects.toMatchObject({ name: 'AbortError' })
  })

  // The run starts as its output is read, so the workspace settles the
  // runtime once that run has ended, not when the command returns.
  it('settles the runtime once the run ends', async () => {
    const said: string[] = []
    const runtime = {
      execute: async (
        _paths: unknown,
        _texts: unknown,
        _ctx: unknown,
        opts: { output: OutputFn },
      ): Promise<RunResult> => {
        said.push('ran')
        await opts.output(ENC.encode('x'))
        return { exitCode: 0 }
      },
    } as unknown as LanguageRuntime
    const settle = (): Promise<void> => {
      said.push('settled')
      return Promise.resolve()
    }
    const ctx = { stdin: null, runtime: { execAllowed: true, settle } } as unknown as Context
    const out = runInterpreter('python3', runtime, [], [], ctx, null)
    expect(said).toEqual([])
    expect(DEC.decode(await materialize(out?.[0]))).toBe('x')
    expect(said).toEqual(['ran', 'settled'])
  })
})

describe('runOutput', () => {
  it('settles the status and stderr as its output ends', async () => {
    const [stdout, io] = runOutput(ran)
    expect(io.output?.settled).toBe(false)
    expect(DEC.decode(await materialize(stdout))).toBe('out')
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([3, 'err'])
    expect(io.output?.settled).toBe(true)
  })

  it('hands each write over as the run makes it', async () => {
    let release = (): void => undefined
    const later = new Promise<void>((resolve) => {
      release = resolve
    })
    const [stdout] = runOutput(async (output) => {
      await output(ENC.encode('first\n'))
      await later
      await output(ENC.encode('second\n'))
      return { exitCode: 0 }
    })
    expect(DEC.decode((await stdout.next()).value as Uint8Array)).toBe('first\n')
    release()
    expect(DEC.decode(await materialize(stdout))).toBe('second\n')
  })

  it('holds the run back while its reader is behind', async () => {
    let wrote = false
    const [stdout] = runOutput(async (output) => {
      await output(new Uint8Array(1 << 20))
      wrote = true
      return { exitCode: 0 }
    })
    const first = (await stdout.next()).value as Uint8Array
    for (let i = 0; i < 20; i++) await tick()
    expect(wrote).toBe(false)
    const rest = await materialize(stdout)
    expect(first.byteLength + rest.byteLength).toBe(1 << 20)
    expect(wrote).toBe(true)
  })

  it('stops the run when its reader goes away', async () => {
    let stopped = false
    const input = new Input()
    const [stdout, io] = runOutput(
      async (output, _errors, signal) => {
        await output(ENC.encode('a'))
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            resolve()
          })
        })
        stopped = true
        return { exitCode: 0 }
      },
      null,
      undefined,
      input,
    )
    expect(DEC.decode((await stdout.next()).value as Uint8Array)).toBe('a')
    await stdout.return()
    expect(stopped).toBe(true)
    expect(io.exitCode).toBe(141)
    expect(input.closed).toBe(true)
  })

  it('keeps the stderr a stopped run had written', async () => {
    const [stdout, io] = runOutput(async (output, errors, signal) => {
      await errors(ENC.encode('warn\n'))
      await output(ENC.encode('a'))
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          resolve()
        })
      })
      await errors(ENC.encode('late\n'))
      return { exitCode: 0 }
    })
    expect(DEC.decode((await stdout.next()).value as Uint8Array)).toBe('a')
    await stdout.return()
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([141, 'warn\nlate\n'])
  })

  it('answers for a run its refused write ended', async () => {
    const [stdout, io] = runOutput(
      async (output) => {
        for (;;) await output(new Uint8Array(CHUNK_SIZE))
      },
      null,
      undefined,
      null,
      undefined,
      [ENC.encode('tool: Broken pipe\n'), 1],
    )
    await stdout.next()
    await stdout.return()
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([
      1,
      'tool: Broken pipe\n',
    ])
  })

  // A sandbox reaps its program after the stop, and the runtime settles
  // after that, so the reader waits for both before the next command.
  it('waits for a stopped run that takes its time to end', async () => {
    let ended = false
    const [stdout] = runOutput(async (output, _errors, signal) => {
      await output(ENC.encode('a'))
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          setTimeout(resolve, ABORT_JOIN_MS * 2)
        })
      })
      ended = true
      return { exitCode: 0 }
    })
    await stdout.next()
    await stdout.return()
    expect(ended).toBe(true)
  })

  // A promise cannot be cancelled, so a run that never looks at its stop is
  // given the stop bound and then left running.
  it('lets its reader go when a stopped run ignores the stop', async () => {
    vi.useFakeTimers()
    try {
      const [stdout, io] = runOutput(async (output) => {
        await output(ENC.encode('a'))
        return new Promise<RunResult>(() => undefined)
      })
      expect(DEC.decode((await stdout.next()).value as Uint8Array)).toBe('a')
      let released = false
      const closing = stdout.return().then(() => {
        released = true
      })
      await vi.advanceTimersByTimeAsync(STOP_WAIT_SECONDS * 1000 - 1)
      expect(released).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await closing
      expect(io.exitCode).toBe(141)
      expect(io.output?.settled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  // A run its reader does not stop goes on past the reader, but the caller's
  // own abort still bounds the wait for it.
  it('lets its reader go when a run it does not stop ignores the abort', async () => {
    vi.useFakeTimers()
    try {
      const caller = new AbortController()
      const [stdout, io] = runOutput(
        async (output) => {
          await output(ENC.encode('a'))
          return new Promise<RunResult>(() => undefined)
        },
        null,
        undefined,
        null,
        caller.signal,
        null,
        false,
      )
      expect(DEC.decode((await stdout.next()).value as Uint8Array)).toBe('a')
      let released = false
      const closing = stdout.return().then(() => {
        released = true
      })
      await vi.advanceTimersByTimeAsync(STOP_WAIT_SECONDS * 1000)
      expect(released).toBe(false)
      caller.abort()
      await vi.advanceTimersByTimeAsync(ABORT_JOIN_MS)
      await closing
      expect(io.output?.settled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps each stderr write as it was written', async () => {
    const [stdout, io] = runOutput(async (_output, errors) => {
      const scratch = ENC.encode('one\n')
      await errors(scratch)
      scratch.set(ENC.encode('two\n'))
      await errors(scratch)
      return { exitCode: 0 }
    })
    await materialize(stdout)
    expect(DEC.decode(await materialize(io.stderr))).toBe('one\ntwo\n')
  })

  it('writes stderr after the stdout before it', async () => {
    const seen: [string, string][] = []
    const errors = (chunk: Uint8Array): Promise<void> => {
      seen.push(['err', DEC.decode(chunk)])
      return Promise.resolve()
    }
    const [stdout, io] = runOutput(outThenErr, null, errors)
    for await (const chunk of stdout) seen.push(['out', DEC.decode(chunk)])
    expect(seen).toEqual([
      ['out', 'a'],
      ['err', 'e'],
    ])
    expect(io.stderr).toBeNull()
  })

  it('counts the stderr it keeps against the memory budget', async () => {
    const run = async (_output: OutputFn, errors: OutputFn): Promise<RunResult> => {
      for (let i = 0; i < 3; i++) await errors(new TextEncoder().encode('abcd'))
      return { exitCode: 0 }
    }
    const [stdout] = runOutput(run)
    await expect(
      runWithMemory(new MemoryBudget(8, () => 0), () => materialize(stdout)),
    ).rejects.toThrow(MemoryExhausted)
  })

  it("writes a line's stderr to the caller's sink in order", async () => {
    const seen: [string, string][] = []
    const errors = (chunk: Uint8Array): Promise<void> => {
      seen.push(['err', DEC.decode(chunk)])
      return Promise.resolve()
    }
    const unused = (chunk: Uint8Array): Promise<void> => {
      throw new Error(DEC.decode(chunk))
    }
    const enc = new TextEncoder()
    const [stdout, io] = lineOutput(
      async (console) => {
        await console.emit(Channel.STDOUT, enc.encode('o1'))
        await console.emit(Channel.STDERR, enc.encode('e1'))
        await console.emit(Channel.STDOUT, enc.encode('o2'))
        return new IOResult()
      },
      0,
      new Relay(unused, errors),
    )
    for await (const chunk of stdout) seen.push(['out', DEC.decode(chunk)])
    expect(seen).toEqual([
      ['out', 'o1'],
      ['err', 'e1'],
      ['out', 'o2'],
    ])
    expect(io.stderr).toBeNull()
  })

  // A line `find -exec` or a wrapper runs writes a stream it was handed from
  // around the command there, behind the stdout it wrote before it.
  it('sends a stream from outside on in its place', async () => {
    const seen: [string, string][] = []
    const shell = Symbol('shell')
    class Around extends JobConsole {
      override emit(_channel: Channel, data: Uint8Array): Promise<void> {
        seen.push(['past', DEC.decode(data)])
        return Promise.resolve()
      }
    }
    const unused = (chunk: Uint8Array): never => {
      throw new Error(DEC.decode(chunk))
    }
    const [stdout] = lineOutput(
      async (console) => {
        await console.emit(Channel.STDOUT, ENC.encode('o1'))
        await console.emitTo({ owner: shell, channel: Channel.STDOUT }, ENC.encode('w'))
        await console.emit(Channel.STDOUT, ENC.encode('o2'))
        return new IOResult()
      },
      0,
      new Relay(unused, unused),
      null,
      true,
      { console: new Around(), owners: new Set([shell]) },
    )
    for await (const chunk of stdout) seen.push(['out', DEC.decode(chunk)])
    expect(seen).toEqual([
      ['out', 'o1'],
      ['past', 'w'],
      ['out', 'o2'],
    ])
  })

  // A relay hands stderr to where errors go and stdout on, and a stdout write
  // its reader refused ends the writer as the refusal does.
  it('passes a refused stdout write on', async () => {
    const said: string[] = []
    const relay = new Relay(
      () => Promise.reject(new PipeClosed()),
      (chunk) => {
        said.push(DEC.decode(chunk))
        return Promise.resolve()
      },
    )
    await relay.emit(Channel.STDERR, ENC.encode('e1'))
    await expect(relay.emit(Channel.STDOUT, ENC.encode('o1'))).rejects.toBeInstanceOf(PipeClosed)
    expect(said).toEqual(['e1'])
  })

  it('keeps what the result already said on stderr', async () => {
    const [stdout, io] = runOutput(saidOnStderr)
    io.stderr = ENC.encode('warning\n')
    await materialize(stdout)
    expect(DEC.decode(await materialize(io.stderr))).toBe('warning\nrun\n')
  })
})

// What xargs, find -exec or a wrapper runs is refused its first write once
// the pipe's reader has left, as a command writing there itself is.
// Outputs from bash 5.2 (debian:stable-slim); mirrors python's test_a_relayed_command_meets_the_closed_pipe_itself.
describe('a relayed command meets the closed pipe itself', () => {
  it.each<[string, string, string, number]>([
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; xargs echo <<< 1; echo "st=$?" >&2; } | true',
      '',
      'xargs: echo: terminated by signal 13\nst=125\n',
      0,
    ],
    [
      "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; xargs -n1 nohup echo <<< '1 2'; echo \"st=$?\" >&2; } | true",
      '',
      'xargs: nohup: terminated by signal 13\nst=125\n',
      0,
    ],
    [
      "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; nohup xargs -n1 echo <<< '1 2'; echo \"st=$?\" >&2; } | true",
      '',
      'xargs: echo: terminated by signal 13\nst=125\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; nohup echo x; echo "st=$?" >&2; } | true',
      '',
      'st=141\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; stdbuf -oL echo x; echo "st=$?" >&2; } | true',
      '',
      'st=141\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; timeout 5 echo x; echo "st=$?" >&2; } | true',
      '',
      'st=141\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; find . -maxdepth 0 -exec echo x \\; ; echo "st=$?" >&2; } | true',
      '',
      "find: 'echo' terminated by signal 13\nst=0\n",
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; find . -maxdepth 0 -exec echo x {} +; echo "st=$?" >&2; } | true',
      '',
      "find: 'echo' terminated by signal 13\nst=1\n",
      0,
    ],
    [
      "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; find . -maxdepth 0 -print -exec sh -c 'echo no >&2' \\; ; echo \"st=$?\" >&2; } | true",
      '',
      'st=141\n',
      0,
    ],
    [
      "{ { trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; find . -maxdepth 0 -exec sh -c 'echo out; echo copy >&3' \\; ; echo \"st=$?\" >&2; } | true; } 3>&1",
      '',
      "find: 'sh' terminated by signal 13\nst=0\n",
      0,
    ],
    [
      "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; trap '' PIPE; nohup echo x; echo \"st=$?\" >&2; } | true",
      '',
      'echo: write error: Broken pipe\nst=1\n',
      0,
    ],
    [
      "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; trap '' PIPE; nice echo x; echo \"st=$?\" >&2; } | true",
      '',
      'echo: write error: Broken pipe\nst=1\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; { xargs echo <<< 1; } 2>&1; echo "st=$?" >&2; } | true',
      '',
      'st=141\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; xargs echo <<< 1 > f; echo "st=$?" >&2; cat f >&2; } | true',
      '',
      'st=0\n1\n',
      0,
    ],
    [
      '{ trap \'\' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; v=$(xargs echo <<< 1); echo "st=$? $v" >&2; } | true',
      '',
      'st=0 1\n',
      0,
    ],
  ])(
    '%s',
    async (line, stdout, stderr, status) => {
      const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('cd /data')
        const io = await ws.shell(line)
        expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
      } finally {
        await ws.close()
      }
    },
    10_000,
  )
})
