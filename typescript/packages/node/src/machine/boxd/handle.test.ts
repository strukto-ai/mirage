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

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { debuglog } from 'node:util'
import { runAsProcess } from '@struktoai/mirage-core/context/session_context'
import { ProcessTable } from '@struktoai/mirage-core/execution/process/table'
import { buildMachine } from '@struktoai/mirage-core/machine/registry'
import { wrapLine } from '@struktoai/mirage-core/machine/constants'
import { ConnectionLostError } from '@struktoai/mirage-core/machine/errors'
import type { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import type { Context } from '@struktoai/mirage-core/commands/config'
import { answerOf } from '@struktoai/mirage-core/runtime/binding'
import type { OutputFn, RunAnswer, RunResult } from '@struktoai/mirage-core/runtime/types'
import { MountMode, PathSpec } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Workspace } from '../../workspace.ts'
import { machineRuntime, on } from '../../../tests/fixtures/machine.ts'
import type { BoxdConfig } from './config.ts'
import { BoxdMachine } from './handle.ts'
import type { BoxdSdk } from './sdk.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

class FakeBoxdError extends Error {}
class FakeNotFoundError extends FakeBoxdError {}
class FakeConflictError extends FakeBoxdError {}
class FakeAPIConnectionError extends FakeBoxdError {}

/** How a fake stream fails: with `error`, once `after` chunks have come. */
interface StreamFailure {
  error: Error
  after: number
}

/** One of a local process's outputs, failing as `fail` says. */
async function* chunks(
  source: AsyncIterable<Buffer>,
  fail: StreamFailure | null,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    if (fail !== null) {
      if (fail.after === 0) throw fail.error
      fail.after -= 1
    }
    yield new Uint8Array(chunk)
  }
}

/** An input that is always ready: reading it never waits a turn of the loop. */
async function* endless(): AsyncGenerator<Uint8Array> {
  for (;;) {
    await Promise.resolve()
    yield ENC.encode('abcdef'.repeat(1000))
  }
}

async function* idle(): AsyncGenerator<Uint8Array> {
  yield ENC.encode('one\ntwo\n')
  await new Promise(() => undefined)
}

async function* failing(): AsyncGenerator<Uint8Array> {
  yield ENC.encode('first\n')
  await Promise.resolve()
  throw new Error('source went away')
}

/** An input that gives one chunk and then stays open until it is closed. */
class OpenInput implements AsyncIterableIterator<Uint8Array> {
  closed = false
  private sent = false
  private release: () => void = () => undefined
  private readonly released: Promise<void>

  constructor() {
    this.released = new Promise<void>((resolve) => {
      this.release = resolve
    })
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    if (this.sent) {
      await this.released
      return { done: true, value: undefined }
    }
    this.sent = true
    return { done: false, value: ENC.encode('one\ntwo\n') }
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    this.closed = true
    this.release()
    return Promise.resolve({ done: true, value: undefined })
  }
}

/**
 * boxd's exec stream over a local `/bin/sh`: stdin as written, stdout and
 * stderr separately, byte for byte, and `close` ends the command's process
 * group.
 */
class LocalStream {
  readonly child: ChildProcessWithoutNullStreams
  readonly stdout: AsyncIterable<Uint8Array>
  readonly stderr: AsyncIterable<Uint8Array>
  closed = false
  private readonly exited: Promise<number>

  constructor(
    readonly command: string,
    readonly closeStdin: boolean,
    fail: StreamFailure | null,
  ) {
    this.child = spawn('/bin/sh', ['-c', command], { detached: true })
    this.child.stdin.on('error', () => undefined)
    if (closeStdin) this.child.stdin.end()
    this.exited = new Promise((resolve) =>
      this.child.on('close', (code, signal) => {
        resolve(code ?? (signal === null ? -1 : 143))
      }),
    )
    this.stdout = chunks(this.child.stdout, fail)
    this.stderr = chunks(this.child.stderr, fail)
  }

  write(data: Uint8Array): void {
    this.child.stdin.write(data)
  }

  end(): void {
    this.child.stdin.end()
  }

  wait(): Promise<number> {
    return this.exited
  }

  /**
   * TERM the command's process group unless it already ended: macOS refuses
   * (EPERM) a group whose only process exited unreaped, and a reaped one is
   * gone (ESRCH) before Node reports its exit.
   */
  close(): void {
    this.closed = true
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        process.kill(-(this.child.pid ?? 0), 'SIGTERM')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ESRCH' && code !== 'EPERM') throw error
        debuglog('mirage')('the fake command had already ended: %s', error)
      }
    }
  }
}

type BoxdClientOptions = Pick<BoxdConfig, 'apiKey' | 'region'>

class FakeClient {
  static configs: BoxdClientOptions[] = []
  static fetched: string[] = []
  static streams: { machineId: string; stream: LocalStream }[] = []
  static closed = 0
  static status = 'running'
  static getError: Error | null = null
  static streamError: Error | null = null
  static streamErrorAfter = 0

  readonly machines = {
    get: (machineId: string): Promise<{ id: string; status: string }> => {
      FakeClient.fetched.push(machineId)
      if (FakeClient.getError !== null) return Promise.reject(FakeClient.getError)
      return Promise.resolve({ id: machineId, status: FakeClient.status })
    },
    streamExec: (
      machineId: string,
      params: { command: string; closeStdin?: boolean },
    ): LocalStream => {
      const stream = new LocalStream(
        params.command,
        params.closeStdin === true,
        FakeClient.streamError === null
          ? null
          : { error: FakeClient.streamError, after: FakeClient.streamErrorAfter },
      )
      FakeClient.streams.push({ machineId, stream })
      return stream
    },
  }

  constructor(config: BoxdClientOptions) {
    FakeClient.configs.push(config)
  }

  close(): Promise<void> {
    FakeClient.closed += 1
    return Promise.resolve()
  }
}

class FakedBoxdMachine extends BoxdMachine {
  protected override loadSdk(): Promise<BoxdSdk> {
    return Promise.resolve({
      Boxd: FakeClient,
      NotFoundError: FakeNotFoundError,
      ConflictError: FakeConflictError,
      APIConnectionError: FakeAPIConnectionError,
    } as unknown as BoxdSdk)
  }
}

function makeMachine(config: Partial<BoxdConfig> = {}): FakedBoxdMachine {
  return new FakedBoxdMachine('box', { machineId: 'm-live', ...config } as BoxdConfig)
}

function lastStream(): LocalStream {
  const last = FakeClient.streams.at(-1)
  if (last === undefined) throw new Error('no stream')
  return last.stream
}

/** The runtime's transport called directly, with streaming sinks. */
function execArgv(
  machine: BoxdMachine,
  argv: string[],
  output: OutputFn,
  errors: OutputFn,
  signal?: AbortSignal,
): Promise<RunResult> {
  const direct = machine as unknown as {
    execArgv: (...args: unknown[]) => Promise<RunResult>
  }
  return direct.execArgv(argv, null, {}, '/', output, errors, signal)
}

const ignore: OutputFn = () => Promise.resolve()

/** A line run on the machine's remote runtime, its answer kept whole. */
function lineOn(machine: BoxdMachine, ctx: Context): Promise<RunAnswer> {
  return answerOf((output, errors) =>
    machineRuntime(machine).runLine(undefined, [], [], ctx, output, errors),
  )
}

beforeEach(() => {
  FakeClient.configs = []
  FakeClient.fetched = []
  FakeClient.streams = []
  FakeClient.closed = 0
  FakeClient.status = 'running'
  FakeClient.getError = null
  FakeClient.streamError = null
  FakeClient.streamErrorAfter = 0
})

describe('BoxdMachine', () => {
  it('connect gets the user machine by id', async () => {
    const machine = makeMachine()
    await machine.connect()
    expect(FakeClient.fetched).toEqual(['m-live'])
    expect(machine.instance).toBe('m-live')
  })

  it('machineId is required', () => {
    expect(() => new BoxdMachine('box', {} as BoxdConfig)).toThrow('machineId')
  })

  it('the apiKey and region reach the client', async () => {
    await makeMachine({ apiKey: 'k-123', region: 'nyc' }).connect()
    expect(FakeClient.configs).toEqual([{ apiKey: 'k-123', region: 'nyc' }])
  })

  it('leaves an unset apiKey and region to the SDK', async () => {
    await makeMachine().connect()
    expect(FakeClient.configs).toEqual([{}])
  })

  it('a missing machine fails with what to do', async () => {
    FakeClient.getError = new FakeNotFoundError('VM not found')
    await expect(makeMachine().connect()).rejects.toThrow('machine m-live is not running: ')
  })

  it('a stopped machine fails with what to do', async () => {
    FakeClient.status = 'stopped'
    await expect(makeMachine().connect()).rejects.toThrow('boxd machine start')
  })

  it('a destroyed machine fails with what to do', async () => {
    FakeClient.status = 'destroyed'
    await expect(makeMachine().connect()).rejects.toThrow('deleted, never existed')
  })

  it.each(['suspended', 'hibernated'])(
    'leaves a %s machine to wake on the line',
    async (status) => {
      FakeClient.status = status
      await makeMachine().connect()
    },
  )

  it('runs a line as one streamed exec of the wrapped argv', async () => {
    const machine = makeMachine()
    await machine.connect()
    const result = await machine.execLine('echo hi', null, { E: '1' }, '/tmp')
    expect([result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]).toEqual([
      0,
      'hi\n',
      '',
    ])
    const [only] = FakeClient.streams
    expect(only?.machineId).toBe('m-live')
    expect(only?.stream.command).toBe(
      wrapLine(['/bin/sh', '-c', 'echo hi'], { E: '1', PWD: '/tmp' }, '/tmp'),
    )
    expect(only?.stream.closeStdin).toBe(true)
  })

  it.each([{ stdin: null }, { stdin: new Uint8Array([0x69, 0x6e, 0xff, 0x00]) }])(
    'returns arbitrary bytes and the exit code exactly (stdin: $stdin)',
    async ({ stdin }) => {
      const machine = makeMachine()
      await machine.connect()
      const line =
        "printf 'a\\377\\000b\\r\\n'; printf 'e\\376\\000' >&2; " +
        (stdin === null ? 'exit 5' : 'cat; exit 5')
      const result = await machine.execLine(line, stdin, {}, '/')
      expect([result.exitCode, [...result.stdout], [...result.stderr]]).toEqual([
        5,
        [0x61, 0xff, 0x00, 0x62, 0x0d, 0x0a, ...(stdin ?? [])],
        [0x65, 0xfe, 0x00],
      ])
      expect(lastStream().closeStdin).toBe(stdin === null)
    },
  )

  it('ends the line when the program stops reading', async () => {
    const machine = makeMachine()
    await machine.connect()
    const result = await machine.execLine('head -c 3', ENC.encode('abcdef'.repeat(100000)), {}, '/')
    expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, 'abc'])
  })

  it('the exit ends a line whose input never ends', async () => {
    const machine = makeMachine()
    await machine.connect()
    const result = await machine.execLine('head -c 3', endless(), {}, '/')
    expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, 'abc'])
  })

  it('the exit ends a line whose input stays open', async () => {
    const machine = makeMachine()
    await machine.connect()
    const result = await machine.execLine('head -n 1', idle(), {}, '/')
    expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, 'one\n'])
  })

  it('an input that fails as it is read ends the line', async () => {
    const machine = makeMachine()
    await machine.connect()
    await expect(machine.execLine('cat; sleep 30', failing(), {}, '/')).rejects.toThrow(
      'source went away',
    )
    const stream = lastStream()
    expect(stream.closed).toBe(true)
    await stream.wait()
  })

  it('a finished line closes an input that stays open', async () => {
    const machine = makeMachine()
    await machine.connect()
    const source = new OpenInput()
    const result = await machine.execLine('head -n 1', source, {}, '/')
    expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, 'one\n'])
    await vi.waitFor(() => {
      expect(source.closed).toBe(true)
    })
  })

  it('an aborted line closes an input that stays open', async () => {
    const machine = makeMachine()
    await machine.connect()
    const source = new OpenInput()
    const abort = new AbortController()
    const line = machine.execLine('cat; sleep 30', source, {}, '/', abort.signal)
    while (FakeClient.streams.length === 0) await new Promise((r) => setTimeout(r, 10))
    abort.abort()
    await expect(line).rejects.toThrow('aborted')
    await vi.waitFor(() => {
      expect(source.closed).toBe(true)
    })
    await lastStream().wait()
  })

  it('streams output to the caller as it arrives', async () => {
    const machine = makeMachine()
    await machine.connect()
    const out: string[] = []
    const err: string[] = []
    const result = await execArgv(
      machine,
      ['/bin/sh', '-c', 'echo out; echo err >&2'],
      (data) => {
        out.push(DEC.decode(data))
        return Promise.resolve()
      },
      (data) => {
        err.push(DEC.decode(data))
        return Promise.resolve()
      },
    )
    expect([result.exitCode, out.join(''), err.join('')]).toEqual([0, 'out\n', 'err\n'])
  })

  it('an aborted line ends its stream', async () => {
    const machine = makeMachine()
    await machine.connect()
    const abort = new AbortController()
    // Once the shell writes, exec leaves no fork racing the group's TERM
    // that could inherit the output pipes and keep the stream open.
    const line = execArgv(
      machine,
      ['/bin/sh', '-c', 'printf ready; exec sleep 30'],
      () => {
        abort.abort()
        return Promise.resolve()
      },
      ignore,
      abort.signal,
    )
    await expect(line).rejects.toThrow('aborted')
    const stream = lastStream()
    expect(stream.closed).toBe(true)
    await stream.wait()
  })

  // A kill with a gentler signal reaches the program before the stream ends,
  // which would end it with TERM.
  it.skipIf(!existsSync('/proc'))('a kill sends its signal before the stream ends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-boxd-'))
    const [ready, seen] = [join(dir, 'ready'), join(dir, 'seen')]
    const machine = makeMachine()
    const abort = new AbortController()
    const ctx = {
      stdin: null,
      flags: {
        c:
          `trap 'echo INT >> ${seen}; exit 0' INT; ` +
          `trap 'echo TERM >> ${seen}; exit 0' TERM; ` +
          `echo up > ${ready}; while :; do sleep 1; done`,
      },
      env: {},
      cwd: PathSpec.fromStrPath('/'),
      signal: abort.signal,
    }
    const runner = new ProcessTable(undefined, undefined, runAsProcess).start({
      sessionId: 's',
      command: 'sh',
      cwd: ctx.cwd,
      cancel: () => {
        abort.abort()
      },
      run: async () => (await lineOn(machine, ctx)).exitCode,
    })
    await vi.waitFor(
      () => {
        expect(existsSync(ready)).toBe(true)
      },
      { timeout: 10000 },
    )
    expect(runner.terminate(2)).toBe(true)
    expect((await runner.join()).exit).toBe(130)
    expect(readFileSync(seen, 'utf8')).toBe('INT\n')
  })

  // What a line read before the drop reached its sinks as it came; the
  // transport's hint follows on stderr before the error.
  it('a dropped connection keeps what the line read', async () => {
    const machine = makeMachine()
    await machine.connect()
    FakeClient.streamError = new FakeAPIConnectionError('connection reset')
    FakeClient.streamErrorAfter = 2
    const [out, err]: [Uint8Array[], Uint8Array[]] = [[], []]
    const lost = await execArgv(
      machine,
      ['/bin/sh', '-c', 'echo out; echo err >&2; sleep 0.3; echo more'],
      (data) => Promise.resolve(void out.push(data)),
      (data) => Promise.resolve(void err.push(data)),
    ).catch((error: unknown) => error)
    expect(lost).toBeInstanceOf(ConnectionLostError)
    expect([DEC.decode(Buffer.concat(out)), DEC.decode(Buffer.concat(err))]).toEqual([
      'out\n',
      'err\nboxd: connection reset\n',
    ])
  })

  it('a dropped connection loses the line, and the next line connects again', async () => {
    FakeClient.streamError = new FakeAPIConnectionError('connection reset')
    const machine = makeMachine()
    const ctx = { stdin: null, flags: { c: 'echo hi' }, env: {}, cwd: PathSpec.fromStrPath('/') }
    const result = await lineOn(machine, ctx)
    expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
      129,
      'boxd: connection reset\nbash: lost the connection to boxd:box; it may still be running there\n',
    ])
    FakeClient.streamError = null
    const again = await lineOn(machine, ctx)
    expect(again.exitCode).toBe(0)
    expect(FakeClient.fetched).toEqual(['m-live', 'm-live'])
  })

  it('a refused exec loses the line, and the next line connects again', async () => {
    const machine = makeMachine()
    const ctx = { stdin: null, flags: { c: 'echo hi' }, env: {}, cwd: PathSpec.fromStrPath('/') }
    FakeClient.streamError = new FakeConflictError('machine is not running')
    const result = await lineOn(machine, ctx)
    expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
      129,
      'boxd: machine is not running\nbash: lost the connection to boxd:box; it may still be running there\n',
    ])
    FakeClient.streamError = null
    FakeClient.status = 'stopped'
    const stopped = await lineOn(machine, ctx)
    expect(stopped.exitCode).toBe(126)
    expect(DEC.decode(stopped.stderr)).toContain('so it did not run: machine m-live is not running')
    expect(FakeClient.fetched).toEqual(['m-live', 'm-live'])
  })

  it('a machine deleted under a line says what to do', async () => {
    const machine = makeMachine()
    await machine.connect()
    FakeClient.streamError = new FakeNotFoundError('VM not found')
    await expect(machine.execLine('echo hi', null, {}, '/')).rejects.toThrow(
      'machine m-live is not',
    )
  })

  it('refuses a mountType', async () => {
    const machine = makeMachine({ mountType: 'ssh' })
    const ctx = { stdin: null, flags: { c: 'echo hi' }, env: {}, cwd: PathSpec.fromStrPath('/') }
    await expect(lineOn(machine, ctx)).rejects.toThrow('boxd: mountType needs a pipe transport')
    expect(FakeClient.streams).toEqual([])
  })

  it('close releases the client, never the machine', async () => {
    const machine = makeMachine()
    await machine.connect()
    await machine.close()
    // The fake exposes no delete or stop: close only drops the client.
    expect(FakeClient.closed).toBe(1)
  })

  it("registers under the config name 'boxd'", () => {
    const machine = buildMachine('box', { provider: 'boxd', machineId: 'm-1' })
    expect(machine).toBeInstanceOf(BoxdMachine)
    expect(String(machine.machine)).toBe('boxd:box')
  })
})

const RESTRICTIONS: SessionProfile[] = [
  { paths: { hide: ['/data/secret'] } },
  { mounts: new Map([['/data', { mode: MountMode.READ }]]) },
]

it.each(RESTRICTIONS)('refuses every line under a session restriction', async (profile) => {
  const machine = makeMachine()
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.EXEC, profiles: { agent: profile }, ...on(machine) },
  )
  try {
    const agent = await ws.session('agent', { profile: 'agent' })
    const result = await agent.shell('tool run')
    expect([result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]).toEqual([
      126,
      '',
      'boxd: Permission denied\n',
    ])
    expect(FakeClient.fetched).toEqual([])
    const other = await ws.session('other')
    // The line reaches the machine, whose shell has no `tool`.
    expect((await other.shell('tool run')).exitCode).toBe(127)
    expect(FakeClient.fetched).toEqual(['m-live'])
  } finally {
    await ws.close()
  }
})
