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
import type { Readable } from 'node:stream'
import { buildMachine } from '@struktoai/mirage-core/machine/registry'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configToWorkspaceArgs, loadWorkspaceConfig } from '../../config.ts'
import { Workspace } from '../../workspace.ts'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Limit, MountMode, PathSpec } from '@struktoai/mirage-core/types'
import { E2BMachine } from '@struktoai/mirage-core/machine/e2b/handle'
import type { MachineIdle } from '@struktoai/mirage-core/machine/idle'
import type { E2BConfig } from '@struktoai/mirage-core/machine/e2b/config'
import { ProcessTable } from '@struktoai/mirage-core/execution/process/table'
import { runAsProcess } from '@struktoai/mirage-core/context/session_context'
import type { E2bSdk } from '@struktoai/mirage-core/machine/e2b/sdk'
import {
  BUSY_REFRESH_SECONDS,
  BUSY_TIMEOUT_SECONDS,
  IDLE_TIMEOUT_SECONDS,
  PTY_MARK,
  PTY_RAW,
} from '@struktoai/mirage-core/machine/e2b/constants'
import type { Context } from '@struktoai/mirage-core/commands/config'
import type { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { killLine, unmountLine } from '@struktoai/mirage-core/machine/mounts'
import type {
  MachineMemory,
  MachineOwner,
  MachinePipe,
  MachineStart,
} from '@struktoai/mirage-core/machine/types'
import { answerOf } from '@struktoai/mirage-core/runtime/binding'
import type { OutputFn, RunAnswer, RunResult } from '@struktoai/mirage-core/runtime/types'
import {
  CGROUP_LINE,
  MOUNT_GUARD,
  PIPE_UNSENT_BYTES,
  PROCESS,
  RUN_WRAPPER,
  encodeOutput,
  RUN_PROGRAM_AT,
  isRun,
  runArgv,
  stopLine,
  wrapLine,
} from '@struktoai/mirage-core/machine/constants'
import { captured, machineRuntime, on } from '../../../tests/fixtures/machine.ts'

const DEC = new TextDecoder()

/** `text` as the machine's encoder sends it. */
function b64(text: string): string {
  return `${Buffer.from(text).toString('base64')}\n`
}

function runLine(
  rt: E2BMachine,
  c: string,
  stdin: Uint8Array | null,
  cwd = '/',
  more: Partial<Context> = {},
) {
  const ctx = { stdin, flags: { c }, env: {}, cwd: PathSpec.fromStrPath(cwd), ...more }
  return answerOf((output, errors) =>
    machineRuntime(rt).runLine(undefined, [], [], ctx, output, errors),
  )
}

class FakeExitError extends Error {
  constructor(
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`exit ${String(exitCode)}`)
  }
}
class FakeSandboxError extends Error {}
class FakeNotFoundError extends FakeSandboxError {}
class FakeSandboxNotFoundError extends FakeNotFoundError {}
class FakeTimeoutError extends FakeSandboxError {}
class FakeSandboxNotRunningError extends FakeTimeoutError {}
class FakeRateLimitError extends FakeSandboxError {}
class FakeAuthenticationError extends Error {}
class FakeServiceBusyError extends Error {}

/**
 * The runtime's transport called directly: a run with no tag but the
 * caller's, its answer kept whole.
 */
function execArgv(
  rt: E2BMachine,
  argv: string[],
  stdin: Uint8Array | null,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<RunAnswer> {
  const direct = rt as unknown as {
    execArgv: (...args: unknown[]) => Promise<RunResult>
  }
  return answerOf((output, errors) =>
    direct.execArgv(argv, stdin, env, '/', output, errors, signal),
  )
}

/** The line `wrapLine` dressed, or the one word of its argv, unquoted. */
function lineOf(command: string): string {
  const at = command.lastIndexOf("'-c' ")
  const quoted =
    at < 0 || command.startsWith(`'${RUN_WRAPPER.slice(0, 5)}`, at + "'-c' ".length)
      ? command.slice(command.lastIndexOf(" '") + 1)
      : command.slice(at + "'-c' ".length)
  return quoted.slice(1, -1).replaceAll(`'\\''`, "'")
}

class FakeHandle {
  input: Uint8Array = new Uint8Array()
  disconnected = false
  killed = false
  inputError: Error | null = null
  waitError: Error | null = null
  onStdout: ((text: string) => unknown) | undefined = undefined
  onStderr: ((text: string) => unknown) | undefined = undefined
  private readonly received = deferred<undefined>()
  private readonly closed = deferred<undefined>()
  private readonly sent = deferred<undefined>()
  constructor(
    readonly command: string,
    public eof: boolean,
  ) {}

  sendStdin(data: Uint8Array): Promise<void> {
    this.sent.resolve(undefined)
    if (this.inputError) return Promise.reject(this.inputError)
    this.input = new Uint8Array([...this.input, ...data])
    this.received.resolve(undefined)
    return Promise.resolve()
  }
  closeStdin(): Promise<void> {
    this.eof = true
    this.closed.resolve(undefined)
    return Promise.resolve()
  }
  async wait(): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (this.waitError) throw this.waitError
    if (this.command === 'sleep' || this.command === 'native-sleep')
      return new Promise<{ stdout: string; stderr: string; exitCode: number }>(() => undefined)
    if (this.command === 'exit 3' || this.command === 'exit 0') {
      if (!this.eof) await Promise.race([this.sent.promise, this.closed.promise])
      await new Promise((resolve) => setTimeout(resolve, 0))
      await this.onStdout?.(b64('partial'))
      await this.onStderr?.(b64('boom-err'))
      if (this.command === 'exit 0')
        return { stdout: b64('partial'), stderr: b64('boom-err'), exitCode: 0 }
      throw new FakeExitError(3, b64('partial'), b64('boom-err'))
    }
    const hex = (): string => b64(Buffer.from(this.input).toString('hex'))
    if (this.command === 'head') {
      await this.received.promise
      await this.onStdout?.(hex())
      return { stdout: hex(), stderr: '', exitCode: 0 }
    }
    if (!this.eof) await this.closed.promise
    await this.onStdout?.(hex())
    await this.onStderr?.(b64('warn'))
    return { stdout: hex(), stderr: b64('warn'), exitCode: 0 }
  }
  kill(): Promise<boolean> {
    this.killed = true
    return Promise.resolve(true)
  }
  disconnect(): Promise<void> {
    this.disconnected = true
    return Promise.resolve()
  }
}

class FakeCommands {
  calls: [string, boolean][] = []
  handles: FakeHandle[] = []
  inputError: Error | null = null
  runError: Error | null = null
  waitError: Error | null = null
  run(
    command: string,
    opts: {
      background: boolean
      stdin: boolean
      timeoutMs?: number
      onStdout?: (text: string) => unknown
      onStderr?: (text: string) => unknown
    },
  ) {
    expect([opts.background, opts.timeoutMs]).toEqual([true, 0])
    if (lineOf(command) === CGROUP_LINE) {
      // Asked once before the first program: runs here join no cgroup, and
      // the calls recorded stay the ones a test makes.
      const probe = new FakeHandle(CGROUP_LINE, !opts.stdin)
      probe.onStdout = opts.onStdout
      probe.onStderr = opts.onStderr
      return Promise.resolve(probe)
    }
    this.calls.push([command, opts.stdin])
    if (this.runError) return Promise.reject(this.runError)
    const handle = new FakeHandle(lineOf(command), !opts.stdin)
    handle.inputError = this.inputError
    handle.waitError = this.waitError
    handle.onStdout = opts.onStdout
    handle.onStderr = opts.onStderr
    this.handles.push(handle)
    return Promise.resolve(handle)
  }
}

/**
 * E2B's pty API: the shell echoes its line, then the command speaks. A send
 * returns once `room` settles, as a slow sandbox answers.
 */
class FakePty {
  readonly sent: Uint8Array[] = []
  room: Promise<void> = Promise.resolve()
  created: [number, number, number | undefined] | null = null
  private onData: (data: Uint8Array) => void = () => undefined
  private end: () => void = () => undefined
  ended = false
  refuse = false
  // A PTY whose connection went: it answers neither a kill nor its wait.
  deaf = false
  readonly pid = 7
  // The sandbox paused: the PTY's connection ended and nothing reaches it.
  asleep = false
  // The pid a connection joined after a pause, and whether it has gone since.
  joined: number | null = null
  gone = false
  // What an input on its way waits for before the pause fails it.
  late: Promise<void> | null = null
  // The connection that dropped under an input, which may have landed.
  dropped: Error | undefined = undefined

  create(opts: {
    cols: number
    rows: number
    onData: (data: Uint8Array) => void
    timeoutMs?: number
  }) {
    this.created = [opts.rows, opts.cols, opts.timeoutMs]
    return Promise.resolve(this.follow(opts.onData))
  }

  private follow(onData: (data: Uint8Array) => void) {
    this.onData = onData
    const waiting = new Promise<never>((_, reject) => {
      this.end = () => {
        reject(
          this.asleep ? new FakeSandboxNotRunningError('paused') : new FakeExitError(-1, '', ''),
        )
      }
    })
    return { pid: this.pid, wait: () => waiting, disconnect: () => Promise.resolve() }
  }

  pause(): void {
    this.asleep = true
    this.end()
  }

  connect(pid: number, opts: { onData: (data: Uint8Array) => void }) {
    if (this.gone) return Promise.reject(new Error('process not found'))
    this.joined = pid
    return Promise.resolve(this.follow(opts.onData))
  }

  /** The program writes. */
  say(data: string): void {
    this.onData(new TextEncoder().encode(data))
  }

  async sendInput(pid: number, data: Uint8Array): Promise<void> {
    expect(pid).toBe(this.pid)
    if (this.late !== null) await this.late
    if (this.asleep) throw new FakeSandboxNotRunningError('paused', { cause: this.dropped })
    if (this.refuse) return Promise.reject(new Error('the machine went away'))
    this.sent.push(data)
    if (this.sent.length === 1 && this.joined === null) {
      this.onData(
        new Uint8Array([...new TextEncoder().encode('$ stty raw\r\n'), ...PTY_MARK.slice(0, 3)]),
      )
      this.onData(new Uint8Array([...PTY_MARK.slice(3), 0, 115, 102, 116, 112]))
    }
    return this.room
  }

  kill(pid: number): Promise<boolean> {
    expect(pid).toBe(this.pid)
    if (this.deaf) return new Promise(() => undefined)
    this.ended = true
    this.end()
    return Promise.resolve(true)
  }
}

class FakeMachine {
  static connected: [string, Record<string, unknown>][] = []
  static refusal: Error | null = null
  static last: FakeMachine
  static paused: [string, Record<string, unknown>][] = []
  static pauseRefusal: Error | null = null
  static created: [string, Record<string, unknown>][] = []
  static killed: [string, Record<string, unknown>][] = []
  static timeouts: [string, number][] = []
  static timeoutRefusal: Error | null = null
  static killRefusal: Error | null = null
  // Thrown by create: before it made a sandbox (createRefusal), or after, as
  // an answer lost on its way back (createLost).
  static createRefusal: Error | null = null
  static createLost: Error | null = null
  // Every sandbox create made, with its metadata, as E2B lists them.
  static made: FakeMachine[] = []
  // How many more times each call ('create', 'kill', 'pause') fails before
  // it reaches E2B, as a refused connection does.
  static unreached = new Map<string, number>()
  readonly commands = new FakeCommands()
  readonly pty = new FakePty()
  sandboxId = 'sb-live'
  metadata: Record<string, string> = {}
  static reach(call: string): void {
    const left = FakeMachine.unreached.get(call) ?? 0
    if (left === 0) return
    FakeMachine.unreached.set(call, left - 1)
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
  }
  static async create(template: string, opts: Record<string, unknown>): Promise<FakeMachine> {
    FakeMachine.reach('create')
    FakeMachine.created.push([template, opts])
    await Promise.resolve()
    if (FakeMachine.createRefusal) throw FakeMachine.createRefusal
    const made = new FakeMachine()
    made.sandboxId = `sb-new-${String(FakeMachine.created.length)}`
    made.metadata = { ...(opts.metadata as Record<string, string>) }
    FakeMachine.made.push(made)
    if (FakeMachine.createLost) throw FakeMachine.createLost
    FakeMachine.last = made
    return made
  }
  static list(opts: { query?: { metadata?: Record<string, string> } }): {
    nextItems(): Promise<{ sandboxId: string }[]>
  } {
    const wanted = Object.entries(opts.query?.metadata ?? {})
    const gone = FakeMachine.killed.map(([id]) => id)
    const found = FakeMachine.made
      .filter((box) => wanted.every(([key, value]) => box.metadata[key] === value))
      .filter((box) => !gone.includes(box.sandboxId))
      .map((box) => ({ sandboxId: box.sandboxId }))
    return { nextItems: () => Promise.resolve(found) }
  }
  static async kill(sandboxId: string, params: Record<string, unknown>): Promise<boolean> {
    FakeMachine.reach('kill')
    FakeMachine.killed.push([sandboxId, params])
    await Promise.resolve()
    if (FakeMachine.killRefusal) throw FakeMachine.killRefusal
    return true
  }
  static async setTimeout(sandboxId: string, timeoutMs: number): Promise<void> {
    FakeMachine.timeouts.push([sandboxId, timeoutMs])
    await Promise.resolve()
    if (FakeMachine.timeoutRefusal) throw FakeMachine.timeoutRefusal
  }
  static async connect(sandboxId: string, params: Record<string, unknown>): Promise<FakeMachine> {
    FakeMachine.connected.push([sandboxId, params])
    await Promise.resolve()
    if (FakeMachine.refusal) throw FakeMachine.refusal
    FakeMachine.last = new FakeMachine()
    return FakeMachine.last
  }
  static async pause(sandboxId: string, params: Record<string, unknown>): Promise<boolean> {
    FakeMachine.reach('pause')
    FakeMachine.paused.push([sandboxId, params])
    await Promise.resolve()
    if (FakeMachine.pauseRefusal) throw FakeMachine.pauseRefusal
    return true
  }
}

function fakeSdk() {
  return {
    Sandbox: FakeMachine,
    CommandExitError: FakeExitError,
    NotFoundError: FakeNotFoundError,
    SandboxError: FakeSandboxError,
    SandboxNotFoundError: FakeSandboxNotFoundError,
    SandboxNotRunningError: FakeSandboxNotRunningError,
    TimeoutError: FakeTimeoutError,
    RateLimitError: FakeRateLimitError,
    AuthenticationError: FakeAuthenticationError,
    ServiceBusyError: FakeServiceBusyError,
  }
}

vi.mock('e2b', () => fakeSdk())

class FakedE2BMachine extends E2BMachine {
  lostPipes = 0

  protected override pipesLost(): void {
    this.lostPipes += 1
    super.pipesLost()
  }

  protected override loadSdk(): Promise<E2bSdk> {
    return Promise.resolve(fakeSdk() as unknown as E2bSdk)
  }
}

function makeRuntime() {
  return new FakedE2BMachine('box', { sandboxId: 'sb-live' })
}

beforeEach(() => {
  FakeMachine.connected = []
  FakeMachine.refusal = null
  FakeMachine.last = new FakeMachine()
  FakeMachine.paused = []
  FakeMachine.pauseRefusal = null
  FakeMachine.created = []
  FakeMachine.killed = []
  FakeMachine.timeouts = []
  FakeMachine.timeoutRefusal = null
  FakeMachine.killRefusal = null
  FakeMachine.createRefusal = null
  FakeMachine.createLost = null
  FakeMachine.made = []
  FakeMachine.unreached = new Map()
  vi.restoreAllMocks()
})

/**
 * A workspace's memory of the machines Mirage started, and of the starts
 * under way, in maps; `runs` answers whether a start's owner still runs
 * (null: this process cannot tell, as for a start no process owns).
 */
class MapMemory implements MachineMemory {
  readonly starts = new Map<string, MachineStart>()
  runs: boolean | null = null
  readonly me: MachineOwner = { host: 'host:boot', pid: 4242, started: 1000 }
  constructor(
    readonly kept = new Map<string, string>(),
    readonly workspaceId = 'w1',
  ) {}
  recall(name: string): Promise<string | null> {
    return Promise.resolve(this.kept.get(name) ?? null)
  }
  remember(name: string, instance: string): Promise<void> {
    this.kept.set(name, instance)
    this.starts.delete(name)
    return Promise.resolve()
  }
  forget(name: string): Promise<void> {
    this.kept.delete(name)
    this.starts.delete(name)
    return Promise.resolve()
  }
  remembered(): Promise<Record<string, string>> {
    return Promise.resolve(Object.fromEntries(this.kept))
  }
  machineStarts(): Promise<Record<string, MachineStart>> {
    return Promise.resolve(Object.fromEntries(this.starts))
  }
  startOf(name: string): Promise<MachineStart | null> {
    return Promise.resolve(this.starts.get(name) ?? null)
  }
  beginStart(name: string, start: MachineStart): Promise<MachineStart | null> {
    if (this.kept.has(name)) return Promise.resolve(null)
    if (!this.starts.has(name)) this.starts.set(name, start)
    return Promise.resolve(this.starts.get(name) ?? start)
  }
  adopt(name: string, tag: string, instance: string): Promise<boolean> {
    if (this.starts.get(name)?.tag !== tag) return Promise.resolve(this.kept.get(name) === instance)
    this.kept.set(name, instance)
    this.starts.delete(name)
    return Promise.resolve(true)
  }
  releaseStart(name: string, tag: string): Promise<void> {
    const start = this.starts.get(name)
    if (start?.tag === tag) {
      this.starts.set(name, { tag, owner: { host: '', pid: 0, started: 0 }, at: start.at })
    }
    return Promise.resolve()
  }
  endStart(name: string, tag: string): Promise<void> {
    if (this.starts.get(name)?.tag === tag) this.starts.delete(name)
    return Promise.resolve()
  }
  owner(): Promise<MachineOwner> {
    return Promise.resolve(this.me)
  }
  ownerRuns(owner: MachineOwner): Promise<boolean | null> {
    return Promise.resolve(owner.host === '' ? null : this.runs)
  }
}

/** A machine with no sandbox id, bound to `memory`. */
function startable(memory: MachineMemory, config: Partial<E2BConfig> = {}): FakedE2BMachine {
  const machine = new FakedE2BMachine('box', { apiKey: 'k', ...config })
  machine.bindMemory(memory)
  return machine
}

function started(tag: string): Record<string, unknown> {
  return {
    apiKey: 'k',
    timeoutMs: BUSY_TIMEOUT_SECONDS * 1000,
    lifecycle: { onTimeout: 'pause', autoResume: false },
    metadata: { mirage_machine: 'box', mirage_start: tag, mirage_workspace: 'w1' },
    idempotencyKey: tag,
  }
}

function tagOf(created: [string, Record<string, unknown>]): string {
  return (created[1].metadata as Record<string, string>).mirage_start ?? ''
}

function held(at: number): MachineStart {
  return { tag: 'other-tag', owner: { host: 'elsewhere', pid: 7, started: 1 }, at }
}

describe('E2BMachine started by Mirage', () => {
  it('starts a sandbox from its template at the first connect and remembers it', async () => {
    const memory = new MapMemory()
    const machine = startable(memory, { template: 'tpl' })
    expect([machine.instance, machine.startedByMirage]).toEqual(['box', false])
    await machine.connect()
    const [first] = FakeMachine.created
    expect(FakeMachine.created).toEqual([['tpl', started(first ? tagOf(first) : '')]])
    expect([machine.instance, machine.startedByMirage]).toEqual(['sb-new-1', true])
    expect([[...memory.kept], memory.starts.size]).toEqual([[['box', 'sb-new-1']], 0])
  })
  it('finds a sandbox whose answer was lost by its tag at the next connect', async () => {
    // The sandbox was made, but the answer naming it never came back: its
    // start stays kept, and the next build adopts that sandbox by the tag it
    // carries instead of starting a second one.
    const memory = new MapMemory()
    FakeMachine.createLost = new FakeTimeoutError('answer lost')
    await expect(startable(memory).connect()).rejects.toThrow('answer lost')
    expect([memory.kept.size, [...memory.starts.keys()]]).toEqual([0, ['box']])
    FakeMachine.createLost = null
    const machine = startable(memory)
    await machine.connect()
    expect(FakeMachine.created).toHaveLength(1)
    expect([machine.instance, [...memory.kept], memory.starts.size]).toEqual([
      'sb-new-1',
      [['box', 'sb-new-1']],
      0,
    ])
  })
  it('drops a start E2B refused, so the next connect starts one', async () => {
    const memory = new MapMemory()
    FakeMachine.createRefusal = new FakeRateLimitError('slow down')
    await expect(startable(memory).connect()).rejects.toThrow('slow down')
    expect(memory.starts.size).toBe(0)
    FakeMachine.createRefusal = null
    await startable(memory).connect()
    expect([...memory.kept]).toEqual([['box', 'sb-new-2']])
  })
  it('keeps a start a gateway failed, owned by no process, for its hold alone', async () => {
    // A 502 may come after E2B made the sandbox, so the tag stays for the
    // next build to find it by; but this attempt is over, so the start no
    // longer names this live process, and a build after the hold starts its
    // own rather than waiting on it for good.
    const memory = new MapMemory()
    memory.runs = true
    FakeMachine.createRefusal = Object.assign(new FakeSandboxError('502: bad gateway'), {
      statusCode: 502,
    })
    await expect(startable(memory).connect()).rejects.toThrow('bad gateway')
    const left = memory.starts.get('box')
    expect(left?.owner).toEqual({ host: '', pid: 0, started: 0 })
    FakeMachine.createRefusal = null
    if (left !== undefined) memory.starts.set('box', { ...left, at: 0 })
    await startable(memory).connect()
    expect([[...memory.kept], memory.starts.size]).toEqual([[['box', 'sb-new-2']], 0])
  })
  it('ends the start of a sandbox it killed unkept, so the same process starts again', async () => {
    const memory = new MapMemory()
    memory.runs = true
    const remember = memory.remember.bind(memory)
    memory.remember = () => {
      memory.remember = remember
      return Promise.reject(new Error('record unwritable'))
    }
    await expect(startable(memory).connect()).rejects.toThrow('record unwritable')
    expect([FakeMachine.killed, memory.starts.size]).toEqual([[['sb-new-1', { apiKey: 'k' }]], 0])
    await startable(memory).connect()
    expect([...memory.kept]).toEqual([['box', 'sb-new-2']])
  })
  it('waits out a start another build has under way and connects to its sandbox', async () => {
    vi.useFakeTimers()
    try {
      const memory = new MapMemory()
      memory.runs = true
      memory.starts.set('box', held(Date.now() / 1000))
      let looks = 0
      const startOf = memory.startOf.bind(memory)
      memory.startOf = async (name: string) => {
        looks += 1
        if (looks === 3) await memory.remember(name, 'sb-theirs')
        return startOf(name)
      }
      const machine = startable(memory)
      const connected = machine.connect()
      await vi.runAllTimersAsync()
      await connected
      expect([FakeMachine.created, machine.instance, looks]).toEqual([[], 'sb-theirs', 3])
    } finally {
      vi.useRealTimers()
    }
  })
  it('drops a start whose owner went without a sandbox, and starts one', async () => {
    const memory = new MapMemory()
    memory.runs = false
    memory.starts.set('box', held(0))
    await startable(memory).connect()
    expect([FakeMachine.created.length, [...memory.kept]]).toEqual([1, [['box', 'sb-new-1']]])
  })
  it('drops a start no build can vouch for once its hold lapses', async () => {
    const memory = new MapMemory()
    memory.starts.set('box', held(0))
    await startable(memory).connect()
    expect([...memory.kept]).toEqual([['box', 'sb-new-1']])
  })
  it('refuses rather than doubles a start whose owner runs too long', async () => {
    const memory = new MapMemory()
    memory.runs = true
    memory.starts.set('box', held(0))
    await expect(startable(memory).connect()).rejects.toThrow('another build has been starting')
    expect(FakeMachine.created).toEqual([])
  })
  it('kills the sandbox a start under way made as the workspace is deleted', async () => {
    const memory = new MapMemory()
    FakeMachine.createLost = new FakeTimeoutError('answer lost')
    await expect(startable(memory).connect()).rejects.toThrow('answer lost')
    await startable(memory).destroy()
    expect(FakeMachine.killed).toEqual([['sb-new-1', { apiKey: 'k' }]])
    expect([memory.kept.size, memory.starts.size]).toEqual([0, 0])
  })
  it('kills a sandbox it starts that the workspace cannot keep', async () => {
    const memory = new MapMemory()
    memory.remember = () => Promise.reject(new Error('store down'))
    const machine = startable(memory)
    await expect(machine.connect()).rejects.toThrow('store down')
    expect(FakeMachine.killed).toEqual([['sb-new-1', { apiKey: 'k' }]])
    expect([machine.instance, machine.startedByMirage]).toEqual(['box', false])
  })
  it('keeps a sandbox it could neither keep nor kill, saving it at the next connect', async () => {
    const memory = new MapMemory()
    const remember = memory.remember.bind(memory)
    memory.remember = () => Promise.reject(new Error('store down'))
    FakeMachine.killRefusal = new Error('kill refused')
    const machine = startable(memory)
    await expect(machine.connect()).rejects.toThrow('store down')
    expect([machine.instance, machine.startedByMirage]).toEqual(['sb-new-1', true])
    memory.remember = remember
    FakeMachine.killRefusal = null
    await machine.connect()
    expect([FakeMachine.created.length, [...memory.kept]]).toEqual([1, [['box', 'sb-new-1']]])
    await machine.destroy()
    expect(FakeMachine.killed.map(([id]) => id)).toEqual(['sb-new-1', 'sb-new-1'])
  })
  it.each(['connect', 'close'] as const)(
    'keeps a sandbox started before the workspace had memory, at the next %s',
    async (then) => {
      // A config's discovery connects the machine before the workspace
      // exists; the workspace's memory keeps that sandbox once it has it.
      const machine = new FakedE2BMachine('box', { apiKey: 'k' })
      await machine.connect()
      const memory = new MapMemory()
      machine.bindMemory(memory)
      expect(memory.kept.size).toBe(0)
      await (then === 'connect' ? machine.connect() : machine.close())
      expect([...memory.kept]).toEqual([['box', 'sb-new-1']])
      const again = startable(memory)
      await again.connect()
      expect([FakeMachine.created.length, again.instance]).toEqual([1, 'sb-new-1'])
    },
  )
  it("starts from E2B's base template when the config names none", async () => {
    await startable(new MapMemory()).connect()
    expect(FakeMachine.created.map(([template]) => template)).toEqual(['base'])
  })
  it('connects again, resuming it, to the sandbox the workspace remembers', async () => {
    const machine = startable(new MapMemory(new Map([['box', 'sb-old']])))
    await machine.connect()
    expect(FakeMachine.connected).toEqual([
      ['sb-old', { apiKey: 'k', timeoutMs: BUSY_TIMEOUT_SECONDS * 1000 }],
    ])
    expect([FakeMachine.created, machine.instance, machine.startedByMirage]).toEqual([
      [],
      'sb-old',
      true,
    ])
  })
  it('starts anew when the sandbox it remembers is gone', async () => {
    const memory = new MapMemory(new Map([['box', 'sb-old']]))
    FakeMachine.refusal = new FakeSandboxNotFoundError('gone')
    await startable(memory).connect()
    expect(FakeMachine.created).toHaveLength(1)
    expect([...memory.kept]).toEqual([['box', 'sb-new-1']])
  })
  it('kills the sandbox it started as the workspace is deleted, and forgets it', async () => {
    const memory = new MapMemory()
    const machine = startable(memory)
    await machine.connect()
    await machine.destroy()
    expect(FakeMachine.killed).toEqual([['sb-new-1', { apiKey: 'k' }]])
    expect([memory.kept.size, machine.startedByMirage]).toEqual([0, false])
  })
  it('kills the one the workspace remembers when this build never connected', async () => {
    const memory = new MapMemory(new Map([['box', 'sb-old']]))
    await startable(memory).destroy()
    expect(FakeMachine.killed).toEqual([['sb-old', { apiKey: 'k' }]])
    expect(memory.kept.size).toBe(0)
  })
  it('never kills a sandbox the config names', async () => {
    const machine = startable(new MapMemory(), { sandboxId: 'sb-live' })
    await machine.connect()
    await machine.destroy()
    expect([FakeMachine.killed, FakeMachine.created, machine.startedByMirage]).toEqual([
      [],
      [],
      false,
    ])
  })
  it('releases the mounts of a sandbox the config names as the workspace is deleted', async () => {
    const machine = new MountingE2BMachine('box', {
      sandboxId: 'sb-live',
      apiKey: 'k',
      mountType: 'ssh',
    })
    machine.table.set('/data', ['mirage-w1.box-0123abcd-1:/data', 'fuse.sshfs'])
    machine.bindMemory(new MapMemory())
    await machine.destroy()
    expect(machine.lines).toContain(killLine('mirage-w1.box-0123abcd-1:/data'))
    expect(machine.lines).toContain(unmountLine('/data', 'mirage-w1.box-0123abcd-1:/data'))
    expect(FakeMachine.killed).toEqual([])
  })
  it('pauses the sandbox it started', async () => {
    const machine = startable(new MapMemory())
    await machine.connect()
    await machine.close()
    await machine.pause()
    expect(FakeMachine.paused).toEqual([['sb-new-1', { apiKey: 'k' }]])
  })
  it('sends a start that never reached E2B once more', async () => {
    const memory = new MapMemory()
    FakeMachine.unreached = new Map([['create', 1]])
    const machine = startable(memory)
    await machine.connect()
    expect(FakeMachine.created).toHaveLength(1)
    expect([machine.instance, [...memory.kept]]).toEqual(['sb-new-1', [['box', 'sb-new-1']]])
  })
  it('sends a kill that never reached E2B once more', async () => {
    const memory = new MapMemory(new Map([['box', 'sb-old']]))
    FakeMachine.unreached = new Map([['kill', 1]])
    await startable(memory).destroy()
    expect(FakeMachine.killed).toEqual([['sb-old', { apiKey: 'k' }]])
    expect(memory.kept.size).toBe(0)
  })
  it('sends a pause that never reached E2B once more', async () => {
    const machine = startable(new MapMemory())
    await machine.connect()
    await machine.close()
    FakeMachine.unreached = new Map([['pause', 1]])
    await machine.pause()
    expect(FakeMachine.paused).toEqual([['sb-new-1', { apiKey: 'k' }]])
  })
  it('sends a kill that twice never reached E2B no third time', async () => {
    // Sent once more, never again: the second refusal propagates and the
    // workspace still keeps the sandbox, so a later delete finds it.
    const memory = new MapMemory(new Map([['box', 'sb-old']]))
    FakeMachine.unreached = new Map([['kill', 2]])
    await expect(startable(memory).destroy()).rejects.toThrow('fetch failed')
    expect([[...FakeMachine.unreached], FakeMachine.killed]).toEqual([[['kill', 0]], []])
    expect([...memory.kept]).toEqual([['box', 'sb-old']])
  })
  it('does not send again a kill whose answer was lost', async () => {
    // E2B got the kill and may have done it: sending it again could only
    // repeat it, so the lost answer propagates as it came.
    const memory = new MapMemory(new Map([['box', 'sb-old']]))
    FakeMachine.killRefusal = new FakeTimeoutError('answer lost')
    await expect(startable(memory).destroy()).rejects.toThrow('answer lost')
    expect(FakeMachine.killed).toEqual([['sb-old', { apiKey: 'k' }]])
  })
  it('sets a started sandbox to its busy timeout while Mirage works there, then idle', async () => {
    const machine = startable(new MapMemory())
    await machine.connect()
    await busyWith(machine, async () => {
      await settled()
      expect(FakeMachine.timeouts).toEqual([['sb-new-1', BUSY_TIMEOUT_SECONDS * 1000]])
    })
    await settled()
    expect(FakeMachine.timeouts).toEqual([
      ['sb-new-1', BUSY_TIMEOUT_SECONDS * 1000],
      ['sb-new-1', IDLE_TIMEOUT_SECONDS * 1000],
    ])
  })
  it('sets the timeouts once for nested and overlapping work', async () => {
    const machine = startable(new MapMemory())
    await machine.connect()
    const piece = () => busyWith(machine, () => new Promise((resolve) => setTimeout(resolve, 10)))
    await busyWith(machine, () => Promise.all([piece(), piece()]))
    await settled()
    expect(FakeMachine.timeouts.map(([, ms]) => ms)).toEqual([
      BUSY_TIMEOUT_SECONDS * 1000,
      IDLE_TIMEOUT_SECONDS * 1000,
    ])
  })
  it('times a sandbox it starts inside work, from that first work on', async () => {
    const machine = startable(new MapMemory())
    await busyWith(machine, () => machine.ensureConnected())
    await settled()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    expect(FakeMachine.timeouts.map(([, ms]) => ms)).toEqual([
      IDLE_TIMEOUT_SECONDS * 1000,
      BUSY_TIMEOUT_SECONDS * 1000,
      IDLE_TIMEOUT_SECONDS * 1000,
    ])
  })
  it('times the remembered sandbox a fresh build reaches through its first program', async () => {
    const machine = startable(new MapMemory(new Map([['box', 'sb-old']])))
    await busyWith(machine, () => machine.ensureConnected())
    await settled()
    expect(FakeMachine.timeouts).toEqual([['sb-old', IDLE_TIMEOUT_SECONDS * 1000]])
  })
  it('lands the busy timeout before work that comes out of idle', async () => {
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    const sent = FakeMachine.timeouts.length
    await busyWith(machine, () => {
      expect(FakeMachine.timeouts.slice(sent)).toEqual([['sb-new-1', BUSY_TIMEOUT_SECONDS * 1000]])
      return machine.ensureConnected()
    })
    expect(FakeMachine.connected).toEqual([])
  })
  it('holds every piece of work that comes out of idle until the busy timeout lands', async () => {
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    const sent = FakeMachine.timeouts.length
    const seen: number[] = []
    const piece = () =>
      busyWith(machine, () => {
        seen.push(FakeMachine.timeouts.length - sent)
        return Promise.resolve()
      })
    await Promise.all([piece(), piece()])
    expect(seen).toEqual([1, 1])
  })
  it('connects again when the busy timeout misses as work comes out of idle', async () => {
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    FakeMachine.timeoutRefusal = new FakeSandboxNotFoundError('paused')
    await busyWith(machine, () => machine.ensureConnected())
    expect(FakeMachine.connected).toEqual([
      ['sb-new-1', { apiKey: 'k', timeoutMs: BUSY_TIMEOUT_SECONDS * 1000 }],
    ])
  })
  it('takes the idle timeout from the config', async () => {
    const machine = startable(new MapMemory(), { idleTimeout: 30 })
    await machine.connect()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    expect(FakeMachine.timeouts.at(-1)).toEqual(['sb-new-1', 30_000])
  })
  it('sends only the newest of the timeouts asked while one is on its way', async () => {
    const machine = startable(new MapMemory())
    await machine.connect()
    const push = (seconds: number) => {
      ;(machine as unknown as { timeout: { push(s: number): void } }).timeout.push(seconds)
    }
    push(600)
    push(20)
    push(30)
    await settled()
    const sent = FakeMachine.timeouts.map(([, ms]) => ms)
    expect(sent).not.toContain(20_000)
    expect(sent.at(-1)).toBe(30_000)
  })
  it('leaves a sandbox the config names on its own timeout', async () => {
    const machine = startable(new MapMemory(), { sandboxId: 'sb-live' })
    await machine.connect()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    expect(FakeMachine.timeouts).toEqual([])
  })
  it('pushes the busy timeout out again while long work lasts', async () => {
    vi.useFakeTimers()
    try {
      const machine = startable(new MapMemory())
      await machine.connect()
      await busyWith(machine, () => vi.advanceTimersByTimeAsync(BUSY_REFRESH_SECONDS * 1000 * 2))
      await vi.advanceTimersByTimeAsync(BUSY_REFRESH_SECONDS * 1000 * 2)
      expect(FakeMachine.timeouts.map(([, ms]) => ms)).toEqual([
        BUSY_TIMEOUT_SECONDS * 1000,
        BUSY_TIMEOUT_SECONDS * 1000,
        BUSY_TIMEOUT_SECONDS * 1000,
        IDLE_TIMEOUT_SECONDS * 1000,
      ])
    } finally {
      vi.useRealTimers()
    }
  })
  it('connects again for work that comes after the idle timeout', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    await busyWith(machine, () => Promise.resolve())
    await settled()
    now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
    const before = FakeMachine.timeouts.length
    await busyWith(machine, () => machine.ensureConnected())
    await settled()
    expect(FakeMachine.connected).toEqual([
      ['sb-new-1', { apiKey: 'k', timeoutMs: BUSY_TIMEOUT_SECONDS * 1000 }],
    ])
    expect(FakeMachine.timeouts.slice(before)).toEqual([['sb-new-1', IDLE_TIMEOUT_SECONDS * 1000]])
  })
  it('runs a disposable workspace without mount pipes before and after the idle pause', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const config = loadWorkspaceConfig({
      mode: 'exec',
      mounts: { '/': '@e2b', '/workspace': '@e2b' },
      machines: {
        e2b: { provider: 'e2b', template: 'tpl', api_key: 'k', captures: ['native-probe'] },
      },
    })
    const { mounts, options } = await configToWorkspaceArgs(config)
    const workspace = new Workspace(mounts, options)
    try {
      const prefixes = () =>
        workspace
          .mounts()
          .map((mount) => mount.prefix)
          .sort()
      const initialMounts = prefixes()
      expect(initialMounts).toEqual(expect.arrayContaining(['/', '/workspace/']))
      const run = () => workspace.shell('native-probe', { cwd: '/workspace', machine: 'e2b' })
      const first = await run()
      expect([first.exitCode, first.stderrText]).toEqual([0, 'warn'])
      const started = FakeMachine.last
      await settled()
      expect(FakeMachine.created).toEqual([
        ['tpl', expect.objectContaining({ lifecycle: { onTimeout: 'pause', autoResume: false } })],
      ])
      expect(FakeMachine.timeouts.at(-1)).toEqual(['sb-new-1', IDLE_TIMEOUT_SECONDS * 1000])
      expect(FakeMachine.connected).toEqual([])

      now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
      const second = await run()
      expect([second.exitCode, second.stderrText]).toEqual([0, 'warn'])
      expect(FakeMachine.connected).toEqual([
        ['sb-new-1', { apiKey: 'k', timeoutMs: BUSY_TIMEOUT_SECONDS * 1000 }],
      ])
      expect(prefixes()).toEqual(initialMounts)
      for (const sandbox of [started, FakeMachine.last]) {
        expect(sandbox.commands.handles.map(({ command }) => command)).toEqual(['native-probe'])
        expect(sandbox.pty.created).toBeNull()
      }
    } finally {
      await workspace.close()
    }
  })
  it('resumes at a connect after the idle timeout, with no work', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    await busyWith(machine, () => Promise.resolve())
    now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
    await machine.ensureConnected()
    await machine.ensureConnected()
    expect(FakeMachine.connected.map(([id]) => id)).toEqual(['sb-new-1'])
  })
  it('waits at a connect after the idle timeout for a timeout still on its way', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    let release = (): void => undefined
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    await busyWith(machine, async () => {
      await settled()
      vi.spyOn(FakeMachine, 'setTimeout').mockImplementation(async (id, ms) => {
        await hold
        FakeMachine.timeouts.push([id, ms])
      })
    })
    await settled()
    now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
    const connecting = machine.ensureConnected()
    await settled()
    expect(FakeMachine.connected).toEqual([])
    release()
    await connecting
    expect(FakeMachine.timeouts.at(-1)).toEqual(['sb-new-1', IDLE_TIMEOUT_SECONDS * 1000])
    expect(FakeMachine.connected.map(([id]) => id)).toEqual(['sb-new-1'])
  })
  it.each([false, true])(
    'keeps a pipe through a pause with a transient failure (%s)',
    async (transientFailure) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
      const machine = startable(new MapMemory())
      await machine.ensureConnected()
      const pty = FakeMachine.last.pty
      const pipe = await machine.openPipe('exec mirage-fuse')
      await busyWith(machine, () => Promise.resolve())
      await settled()
      now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
      pty.pause()
      pipe.writer.write(new TextEncoder().encode('changed a.txt'))
      await settled()
      expect(pty.sent).toHaveLength(1)
      if (transientFailure) {
        FakeMachine.refusal = new FakeServiceBusyError('try again')
        await expect(machine.ensureConnected()).rejects.toThrow('try again')
        expect(machine.lostPipes).toBe(0)
        FakeMachine.refusal = null
      }
      await machine.ensureConnected()
      await settled()
      const woken = FakeMachine.last.pty
      expect(woken).not.toBe(pty)
      expect([woken.joined, woken.sent.map((data) => DEC.decode(data))]).toEqual([
        7,
        ['changed a.txt'],
      ])
      woken.say('reply')
      const reader = pipe.reader.getReader()
      const first = await reader.read()
      const second = await reader.read()
      expect([first, second].map(({ value }) => DEC.decode(value))).toEqual(['\u0000sftp', 'reply'])
    },
  )
  it.each([
    ['sends an input refused once its pipe is joined again there', undefined, ['changed a.txt']],
    ['ends the pipe of an input that may have landed', new Error('dropped'), []],
  ])('%s', async (_, dropped, sent) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    const pty = FakeMachine.last.pty
    const pipe = await machine.openPipe('exec mirage-fuse')
    await busyWith(machine, () => Promise.resolve())
    await settled()
    let fail: () => void = () => undefined
    pty.late = new Promise((resolve) => {
      fail = resolve
    })
    pty.dropped = dropped
    pipe.writer.write(new TextEncoder().encode('changed a.txt'))
    await settled()
    now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
    pty.pause()
    await machine.ensureConnected()
    fail()
    await settled()
    expect(FakeMachine.last.pty.sent.map((data) => DEC.decode(data))).toEqual(sent)
    const read = pipe.reader.getReader().read()
    if (dropped === undefined) expect(DEC.decode((await read).value)).toBe('\u0000sftp')
    else await expect(read).rejects.toThrow('paused')
  })
  it('ends the program of a pipe stopped while it is joined again', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    const pty = FakeMachine.last.pty
    const pipe = await machine.openPipe('exec mirage-fuse')
    await busyWith(machine, () => Promise.resolve())
    await settled()
    now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
    pty.pause()
    await settled()
    const connect = FakeMachine.connect.bind(FakeMachine)
    vi.spyOn(FakeMachine, 'connect').mockImplementation(async (id, params) => {
      const sandbox = await connect(id, params)
      const join = sandbox.pty.connect.bind(sandbox.pty)
      vi.spyOn(sandbox.pty, 'connect').mockImplementation(async (pid, opts) => {
        await pipe.stop()
        return join(pid, opts)
      })
      return sandbox
    })
    await machine.ensureConnected()
    const woken = FakeMachine.last.pty
    expect([woken.joined, woken.ended]).toEqual([7, true])
  })
  it('keeps a pipe through a pause that beats the busy timeout', async () => {
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    const pty = FakeMachine.last.pty
    const pipe = await machine.openPipe('exec mirage-fuse')
    await busyWith(machine, () => Promise.resolve())
    await settled()
    vi.spyOn(FakeMachine, 'setTimeout').mockImplementation(async () => {
      pty.pause()
      await settled()
      throw new FakeSandboxNotRunningError('paused')
    })
    await busyWith(machine, async () => {
      await machine.ensureConnected()
      pipe.writer.write(new TextEncoder().encode('changed a.txt'))
      await settled()
    })
    expect(FakeMachine.last.pty.sent.map((data) => DEC.decode(data))).toEqual(['changed a.txt'])
  })
  it('ends a pipe whose program is gone after a pause', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    const pty = FakeMachine.last.pty
    const pipe = await machine.openPipe('exec mirage-fuse')
    await busyWith(machine, () => Promise.resolve())
    await settled()
    now.mockReturnValue(1_000 + IDLE_TIMEOUT_SECONDS * 1000)
    pty.pause()
    const connect = FakeMachine.connect.bind(FakeMachine)
    vi.spyOn(FakeMachine, 'connect').mockImplementation(async (id, params) => {
      const sandbox = await connect(id, params)
      sandbox.pty.gone = true
      return sandbox
    })
    await machine.ensureConnected()
    const reader = pipe.reader.getReader()
    expect(DEC.decode((await reader.read()).value)).toBe('\u0000sftp')
    expect((await reader.read()).done).toBe(true)
  })
  it('keeps the connection for work within the idle timeout', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const machine = startable(new MapMemory())
    await machine.ensureConnected()
    await busyWith(machine, () => Promise.resolve())
    now.mockReturnValue(1_000 + (IDLE_TIMEOUT_SECONDS * 1000) / 2)
    await busyWith(machine, () => machine.ensureConnected())
    expect(FakeMachine.connected).toEqual([])
  })
  it.each([0, -1, '10', true, Infinity, NaN])('rejects an idleTimeout of %s', (idle) => {
    expect(() => new FakedE2BMachine('box', { idleTimeout: idle as never })).toThrow('idleTimeout')
  })
})

/** Run `work` as Mirage's work on `machine` (its base class's private `idle`). */
function busyWith<T>(machine: E2BMachine, work: () => Promise<T>): Promise<T> {
  return (machine as unknown as { idle: MachineIdle }).idle.busyWith(work)
}

/** Let the timeouts under way reach the fake. */
async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('E2BMachine', () => {
  it('connects by sandbox id with api key', async () => {
    const runtime = new FakedE2BMachine('box', { sandboxId: 'sb-live', apiKey: 'k-123' })
    await runtime.connect()
    expect(FakeMachine.connected).toEqual([['sb-live', { apiKey: 'k-123' }]])
  })
  it('takes a mountType of ssh, mirage, own or both', () => {
    expect(
      () => new FakedE2BMachine('box', { sandboxId: 'sb', mountType: 'nfs' as never }),
    ).toThrow('e2b mountType must be one of ssh, mirage, own, both, not "nfs"')
    expect(() => new FakedE2BMachine('box', { sandboxId: 'sb', mountType: 'both' })).not.toThrow()
  })
  it("opens a pipe as a raw pty past the shell's own output", async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const pty = FakeMachine.last.pty
    const pipe = await runtime.openPipe('exec sshfs x y')
    expect(pty.created).toEqual([24, 80, 0])
    expect(pty.sent.map((d) => DEC.decode(d))).toEqual([`${PTY_RAW}exec sshfs x y\n`])
    const chunks = pipe.reader.getReader()
    expect([...((await chunks.read()).value ?? [])]).toEqual([0, 115, 102, 116, 112])
    for (const part of [[97], [0], [99]]) pipe.writer.write(new Uint8Array(part))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pty.sent.slice(1).map((d) => [...d])).toEqual([[97, 0, 99]])
    await pipe.stop()
    expect(pty.ended).toBe(true)
    expect((await chunks.read()).done).toBe(true)
  })
  it('drains once what the pipe holds unsent is within what it lets wait', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const pty = FakeMachine.last.pty
    const pipe = await runtime.openPipe('exec sshfs x y')
    const chunks = pipe.reader.getReader()
    await chunks.read()
    let release: () => void = () => undefined
    pty.room = new Promise<void>((resolve) => {
      release = resolve
    })
    pipe.writer.write(new Uint8Array([97]))
    await pipe.writer.drain()
    await new Promise((resolve) => setTimeout(resolve, 0))
    pipe.writer.write(new Uint8Array(PIPE_UNSENT_BYTES))
    let drained = false
    const draining = pipe.writer.drain().then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drained).toBe(false)
    expect(pty.sent.slice(1).map((d) => [...d])).toEqual([[97]])
    release()
    await draining
    await pipe.stop()
  })
  it('ends the pipe with the error of a reply it cannot send', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const pty = FakeMachine.last.pty
    const pipe = await runtime.openPipe('exec sshfs x y')
    const chunks = pipe.reader.getReader()
    await chunks.read()
    pty.refuse = true
    pipe.writer.write(new Uint8Array([1]))
    await expect(chunks.read()).rejects.toThrow('the machine went away')
    expect(pty.ended).toBe(true)
  })
  it('ends the reader on a stop the pty never answers', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const pty = FakeMachine.last.pty
    const pipe = await runtime.openPipe('exec sshfs x y')
    const chunks = pipe.reader.getReader()
    await chunks.read()
    pty.deaf = true
    void pipe.stop()
    expect((await chunks.read()).done).toBe(true)
  })
  it('kills the pty on a stop after its reader was cancelled', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const pty = FakeMachine.last.pty
    const pipe = await runtime.openPipe('exec sshfs x y')
    await pipe.reader.cancel()
    await pipe.stop()
    expect(pty.ended).toBe(true)
  })
  it('kills a pty whose command cannot be sent', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const pty = FakeMachine.last.pty
    pty.refuse = true
    await expect(runtime.openPipe('exec sshfs x y')).rejects.toThrow('the machine went away')
    expect(pty.ended).toBe(true)
  })
  it.each([
    null,
    new Uint8Array(),
    new TextEncoder().encode('a\nb\n'),
    Uint8Array.from({ length: 256 }, (_, i) => i),
  ])('preserves native input, EOF and the command: %s', async (data) => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-u-n-i-d')
    const runtime = makeRuntime()
    const result = await runLine(runtime, 'wc -l | cat', data, '/workspace', { env: { E: '1' } })
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe(Buffer.from(data ?? []).toString('hex'))
    expect(DEC.decode(result.stderr)).toBe('warn')
    expect(FakeMachine.last.commands.calls).toEqual([
      [
        encodeOutput(
          wrapLine(
            runArgv(
              'runid',
              'runid',
              ['/bin/sh', '-c', 'wc -l | cat'],
              ['bash: /bin/sh: ', 'command not found', 'bash: '],
            ),
            { E: '1' },
            '/workspace',
          ),
        ),
        data !== null,
      ],
    ])
    expect(FakeMachine.last.commands.handles[0]).toMatchObject({
      eof: true,
      disconnected: true,
      killed: false,
    })
  })
  it.each([
    null,
    new FakeNotFoundError('process exited'),
    new FakeSandboxError(
      "13: [internal] error writing to stdin of process '2815': write |1: broken pipe",
    ),
    new FakeSandboxError(
      "13: [internal] error writing to stdin: error writing to stdin of process '2822': write |1: file already closed",
    ),
  ])('preserves the command exit when stdin races exit: %s', async (inputError) => {
    for (const exitCode of [0, 3]) {
      const runtime = makeRuntime()
      await runtime.connect()
      FakeMachine.last.commands.inputError = inputError
      const result = await runtime.execLine(
        `exit ${String(exitCode)}`,
        new TextEncoder().encode('input'),
        {},
        '/workspace',
      )
      expect([result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]).toEqual([
        exitCode,
        'partial',
        'boom-err',
      ])
      expect(FakeMachine.last.commands.handles[0]).toMatchObject({
        disconnected: true,
        killed: false,
      })
    }
  })
  it('connects once and keeps parallel input separate', async () => {
    const runtime = makeRuntime()
    const payloads = Array.from({ length: 6 }, (_, i) => new Uint8Array(100).fill(i))
    const results = await Promise.all(
      payloads.map((data) => runLine(runtime, 'cat', data, '/workspace')),
    )
    expect(FakeMachine.connected).toHaveLength(1)
    expect(results.map((r) => DEC.decode(r.stdout))).toEqual(
      payloads.map((data) => Buffer.from(data).toString('hex')),
    )
    expect(FakeMachine.last.commands.handles.every((h) => h.disconnected)).toBe(true)
  })
  it('ends the line when its command exits while the input stays open', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    async function* openInput(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode('one\n')
      await new Promise<never>(() => undefined)
    }
    const result = await runtime.execLine('head', openInput(), {}, '/workspace')
    expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([
      0,
      Buffer.from('one\n').toString('hex'),
    ])
    expect(FakeMachine.last.commands.handles[0]).toMatchObject({
      killed: false,
      disconnected: true,
    })
  })
  // An untagged run (the stop's own line) that fails is killed and starts
  // nothing more.
  it.each([
    new Error('stdin transport failed'),
    new FakeSandboxError('13: [internal] stdin transport failed'),
  ])('kills its command and disconnects when sending stdin fails: %s', async (inputError) => {
    const runtime = makeRuntime()
    await runtime.connect()
    FakeMachine.last.commands.inputError = inputError
    await expect(
      execArgv(runtime, ['/bin/sh', '-c', 'cat'], new Uint8Array([1]), {}),
    ).rejects.toThrow('stdin transport failed')
    expect(FakeMachine.last.commands.handles[0]).toMatchObject({ killed: true, disconnected: true })
    expect(FakeMachine.last.commands.calls).toHaveLength(1)
  })
  // A kill reaches only the encoding shell, so a line run with no tag of its
  // caller's gets its own and an aborted one is stopped by it.
  it('stops an aborted line by its own tag', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('l-i-n-e-')
    const runtime = makeRuntime()
    await (runtime as unknown as { ensureConnected(): Promise<void> }).ensureConnected()
    const commands = FakeMachine.last.commands
    const abort = new AbortController()
    const run = runtime.execLine('sleep', null, {}, '/', abort.signal)
    await vi.waitFor(() => {
      expect(commands.handles).toHaveLength(1)
    })
    abort.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    expect(commands.handles[0]).toMatchObject({ killed: true, disconnected: true })
    expect(commands.calls.map(([command]) => lineOf(command))).toEqual([
      'sleep',
      stopLine('line', 15),
    ])
  })
  it('starts no other stop when a stop times out', async () => {
    const runtime = makeRuntime()
    await (runtime as unknown as { ensureConnected(): Promise<void> }).ensureConnected()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort())
    expect(await runtime.stop('t', 15)).toBe(false)
    expect(FakeMachine.last.commands.calls.length).toBeLessThanOrEqual(1)
  })
  // A kill reaches only the shell that encodes the output, so a tagged run
  // that fails for a reason other than a cancel is also stopped by its tag.
  it('stops a tagged run that fails by its tag', async () => {
    const runtime = makeRuntime()
    await (runtime as unknown as { ensureConnected(): Promise<void> }).ensureConnected()
    const commands = FakeMachine.last.commands
    commands.inputError = new Error('stdin transport failed')
    await expect(
      runtime.execLine('cat', new Uint8Array([1]), { [PROCESS]: 'run' }, '/'),
    ).rejects.toThrow('stdin transport failed')
    expect(commands.calls.map(([command]) => lineOf(command))).toEqual(['cat', stopLine('run', 15)])
  })
  const FIX = "create a new sandbox and set the machine's sandbox_id to it"
  const DELETED = `sandbox sb-live is not running: it was killed, reached its timeout or never existed; ${FIX}`
  const ENDED = `sandbox sb-live is not running: it was killed or reached its timeout; ${FIX}`
  it.each([
    [new FakeSandboxNotFoundError('Sandbox sb-live not found'), DELETED],
    [new FakeSandboxNotRunningError('was not found'), ENDED],
  ])('says how to replace a sandbox gone at connect: %s', async (refusal, said) => {
    FakeMachine.refusal = refusal
    const runtime = makeRuntime()
    await expect(runtime.connect()).rejects.toThrow(said)
    FakeMachine.refusal = null
    expect((await runLine(runtime, 'cat', null)).exitCode).toBe(0)
    expect(FakeMachine.connected).toHaveLength(2)
  })
  it.each([
    ['runError', new FakeSandboxNotRunningError('was not found'), ENDED],
    ['waitError', new FakeSandboxNotRunningError('was not found'), ENDED],
    ['inputError', new FakeSandboxNotFoundError('Sandbox sb-live not found'), DELETED],
  ] as const)(
    'loses the connection to a sandbox gone mid-run (%s), and connects again',
    async (where, error, said) => {
      const runtime = makeRuntime()
      await (runtime as unknown as { ensureConnected(): Promise<void> }).ensureConnected()
      const gone = FakeMachine.last.commands
      gone[where] = error
      const result = await runLine(runtime, 'cat', new Uint8Array([1]))
      expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
        129,
        `e2b: ${said}\nbash: lost the connection to e2b:box; it may still be running there\n`,
      ])
      expect(gone.calls).toHaveLength(1)
      expect(gone.handles.some((h) => h.killed)).toBe(false)
      const next = await runLine(runtime, 'cat', new Uint8Array([1]))
      expect([next.exitCode, DEC.decode(next.stdout)]).toEqual([0, '01'])
      expect(FakeMachine.connected).toHaveLength(2)
    },
  )
  it("registers under the config name 'e2b'", () => {
    const machine = buildMachine('box', { provider: 'e2b', sandboxId: 'sb-live' })
    expect(machine).toBeInstanceOf(E2BMachine)
    expect(String(machine.machine)).toBe('e2b:box')
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('E2B cancellation and validation', () => {
  it.each(['', ' \t\n', 0, 1, false, [], {}].map((sandboxId) => ({ sandboxId })))(
    'rejects an invalid sandbox id before connecting: $sandboxId',
    ({ sandboxId }) => {
      expect(() => new E2BMachine('box', { sandboxId: sandboxId as string })).toThrow(
        'nonblank sandboxId',
      )
      expect(FakeMachine.connected).toEqual([])
    },
  )

  it.each(['', ' ', 0])('rejects a blank or non-string template: %j', (template) => {
    expect(() => new E2BMachine('box', { template: template as string })).toThrow(
      'nonblank template',
    )
  })

  it('does not connect for an already aborted call', async () => {
    const abort = new AbortController()
    abort.abort()
    const aborted = runLine(makeRuntime(), 'cat', null, '/', { signal: abort.signal })
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    expect(FakeMachine.connected).toEqual([])
  })

  it('cancels one connection waiter without cancelling another', async () => {
    const connection = deferred<FakeMachine>()
    const connect = vi.spyOn(FakeMachine, 'connect').mockReturnValue(connection.promise)
    const runtime = makeRuntime()
    const abort = new AbortController()
    const cancelled = runLine(runtime, 'sleep', null, '/', { signal: abort.signal })
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    const other = runLine(runtime, 'cat', new Uint8Array([7]))
    abort.abort()
    await rejected
    const sandbox = new FakeMachine()
    connection.resolve(sandbox)
    expect(DEC.decode((await other).stdout)).toBe('07')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(sandbox.commands.calls).toHaveLength(1)
  })

  // A kill that names a gentler signal leaves a run's tagged command to the
  // stop, which sends it that signal first; an untagged one (mount setup, a
  // direct exec) has no stop behind it and is killed. Either way the
  // runtime runs nothing more: an aborted run is the caller's to stop.
  it.each([
    [{ [PROCESS]: 'run' }, false],
    [{}, true],
  ])('leaves only a tagged command to the stop on TERM: %j', async (env, killed) => {
    const runtime = makeRuntime()
    await runtime.connect()
    const abort = new AbortController()
    const runner = new ProcessTable(undefined, undefined, runAsProcess).start({
      sessionId: 's',
      command: 'sleep',
      cwd: PathSpec.fromStrPath('/'),
      cancel: () => {
        abort.abort()
      },
      run: async () =>
        (await execArgv(runtime, ['/bin/sh', '-c', 'sleep'], null, env, abort.signal)).exitCode,
    })
    await vi.waitFor(() => {
      expect(FakeMachine.last.commands.handles).toHaveLength(1)
    })
    expect(runner.terminate(15)).toBe(true)
    expect((await runner.join()).exit).toBe(143)
    expect(FakeMachine.last.commands.handles[0]).toMatchObject({ killed, disconnected: true })
    expect(FakeMachine.last.commands.calls).toHaveLength(1)
  })

  it('kills a handle that arrives after startup was aborted', async () => {
    const runtime = makeRuntime()
    await runtime.connect()
    const startup = deferred<FakeHandle>()
    const start = vi.spyOn(FakeMachine.last.commands, 'run').mockReturnValue(startup.promise)
    const abort = new AbortController()
    const cancelled = runtime.execLine('sleep', null, {}, '/', abort.signal)
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => {
      expect(start).toHaveBeenCalledOnce()
    })
    abort.abort()
    const handle = new FakeHandle('sleep', true)
    startup.resolve(handle)
    await rejected
    expect(handle).toMatchObject({ killed: true, disconnected: true })
  })

  it('cancels an in-flight stdin write and removes its abort listener', async () => {
    const input = deferred<undefined>()
    const send = vi.spyOn(FakeHandle.prototype, 'sendStdin').mockReturnValue(input.promise)
    const runtime = makeRuntime()
    const abort = new AbortController()
    const added = vi.spyOn(abort.signal, 'addEventListener')
    const removed = vi.spyOn(abort.signal, 'removeEventListener')
    const cancelled = runLine(runtime, 'cat', new Uint8Array([1]), '/', { signal: abort.signal })
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledOnce()
    })
    abort.abort()
    await rejected
    expect(FakeMachine.last.commands.handles[0]).toMatchObject({ killed: true, disconnected: true })
    expect(removed).toHaveBeenCalledTimes(added.mock.calls.length)
    input.reject(new Error('late input failure'))
  })

  it('stops only the cancelled command and keeps the machine usable', async () => {
    const runtime = makeRuntime()
    const abort = new AbortController()
    const cancelled = runLine(runtime, 'sleep', null, '/', { signal: abort.signal })
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    const other = runLine(runtime, 'cat', new Uint8Array([9]))
    await vi.waitFor(() => {
      expect(FakeMachine.last.commands.handles).toHaveLength(2)
    })
    abort.abort()
    await rejected
    expect(DEC.decode((await other).stdout)).toBe('09')
    expect(FakeMachine.last.commands.handles.find((h) => h.command === 'sleep')).toMatchObject({
      killed: true,
      disconnected: true,
    })
    expect(FakeMachine.last.commands.handles.find((h) => h.command === 'cat')).toMatchObject({
      killed: false,
      disconnected: true,
    })
    expect((await runLine(runtime, 'cat', null)).exitCode).toBe(0)
    expect(FakeMachine.connected).toHaveLength(1)
  })

  it.each(['caller', 'timeout'])('propagates %s cancellation from a workspace', async (kind) => {
    const runtime = captured(new FakedE2BMachine('box', { sandboxId: 'sb-live' }), ['native-sleep'])
    const abort = new AbortController()
    const workspace = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        ...on(runtime),
        ...(kind === 'timeout'
          ? { commandLimits: { '@line': new Limit({ timeoutSeconds: 0.05 }) } }
          : {}),
      },
    )
    try {
      const run = workspace.shell('native-sleep', { signal: abort.signal })
      if (kind === 'caller') {
        const rejected = expect(run).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(() => {
          expect(FakeMachine.last.commands.handles).toHaveLength(1)
        })
        abort.abort()
        await rejected
      } else {
        const result = await run
        expect(result.exitCode).toBe(124)
        expect(result.stderrText).toContain('line: timed out after 0.05s')
      }
      await vi.waitFor(() => {
        expect(FakeMachine.last.commands.handles[0]).toMatchObject({
          killed: kind === 'caller',
          disconnected: true,
        })
      })
    } finally {
      await workspace.close()
    }
  })
})

// A sandbox that answers its mount table, takes sshfs pipes and records the
// lines it runs.
class MountingE2BMachine extends FakedE2BMachine {
  readonly table = new Map<string, [string, string]>()
  readonly lines: string[] = []

  protected override async execArgv(
    argv: readonly string[],
    _stdin: unknown,
    _env: unknown,
    _cwd: unknown,
    output: OutputFn,
  ): Promise<RunResult> {
    const inner = isRun(argv) ? argv.slice(RUN_PROGRAM_AT) : argv
    const run = inner[2] === MOUNT_GUARD ? inner.slice(inner.indexOf('--', 5) + 1) : inner
    const done = await this.execLine(run[0] === '/bin/sh' ? (run[2] ?? '') : run.join(' '))
    if (done.stdout.byteLength > 0) await output(done.stdout)
    return { exitCode: done.exitCode }
  }

  override execLine(line: string): Promise<RunAnswer> {
    this.lines.push(line)
    const rows = [...this.table].map(([p, [source, t]]) => `${source} ${p} ${t} rw 0 0\n`).join('')
    const stdout =
      line === 'cat /proc/mounts' ? rows : line.startsWith('d=$(PATH=') ? '/home/user/.mirage' : ''
    return Promise.resolve({
      exitCode: 0,
      stdout: new TextEncoder().encode(stdout),
      stderr: new Uint8Array(),
    })
  }

  override openPipe(command: string): Promise<MachinePipe> {
    const words = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '')
    const at = words.indexOf('exec')
    this.table.set(words[at + 6] ?? '', [words[at + 5] ?? '', 'fuse.sshfs'])
    let end: () => void = () => undefined
    const reader = new ReadableStream<Uint8Array>({
      start(controller) {
        end = () => {
          controller.close()
        }
      },
    })
    return Promise.resolve({
      reader,
      writer: { write: () => undefined, drain: () => Promise.resolve(), end: () => undefined },
      stop: () => {
        end()
        return Promise.resolve()
      },
    })
  }
}

const RESTRICTIONS: SessionProfile[] = [
  { paths: { hide: ['/data/secret'] } },
  { mounts: new Map([['/data', { mode: MountMode.READ }]]) },
]

function restricted(runtime: E2BMachine, profile: SessionProfile): Workspace {
  return new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.EXEC, profiles: { agent: profile }, ...on(runtime) },
  )
}

describe('E2BMachine under session restrictions', () => {
  it.each(RESTRICTIONS)('refuses a line with no mount type', async (profile) => {
    const runtime = new MountingE2BMachine('box', { sandboxId: 'sb-live' })
    const ws = restricted(runtime, profile)
    try {
      const agent = await ws.session('agent', { profile: 'agent' })
      const result = await agent.shell('tool run')
      expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
        126,
        'e2b: Permission denied\n',
      ])
      expect(FakeMachine.connected).toEqual([])
      expect((await (await ws.session('other')).shell('tool run')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it.each(RESTRICTIONS)('refuses a line on own mounts', async (profile) => {
    const runtime = new MountingE2BMachine('box', { sandboxId: 'sb-live', mountType: 'own' })
    const ws = restricted(runtime, profile)
    try {
      const agent = await ws.session('agent', { profile: 'agent' })
      const result = await agent.shell('tool run')
      expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([
        126,
        'e2b: Permission denied\n',
      ])
      expect(runtime.lines).not.toContain('tool run')
    } finally {
      await ws.close()
    }
  })

  it.each(RESTRICTIONS)(
    'serves a restricted session its files over ssh mounts',
    async (profile) => {
      const runtime = new MountingE2BMachine('box', { sandboxId: 'sb-live', mountType: 'ssh' })
      const ws = restricted(runtime, profile)
      try {
        const agent = await ws.session('agent', { profile: 'agent' })
        const result = await agent.shell('tool run')
        expect(result.exitCode).toBe(0)
        expect([...runtime.table].map(([p, [, kind]]) => [p, kind])).toEqual([
          ['/data', 'fuse.sshfs'],
        ])
        expect(runtime.lines).toContain('tool run')
      } finally {
        await ws.close()
      }
    },
  )
})

/**
 * E2B's command handle over a local sh, its output decoded as the SDK
 * decodes it (streaming TextDecoder) and read in small slices.
 */
class ShellHandle {
  private readonly chunks = { out: [] as string[], err: [] as string[] }
  private readonly pumps: Promise<unknown>
  private readonly exited: Promise<number>
  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    onStdout?: (text: string) => unknown,
    onStderr?: (text: string) => unknown,
  ) {
    this.exited = new Promise((resolve) =>
      child.on('exit', (code) => {
        resolve(code ?? -1)
      }),
    )
    this.pumps = Promise.all([
      this.pump(child.stdout, onStdout, this.chunks.out),
      this.pump(child.stderr, onStderr, this.chunks.err),
    ])
  }
  private async pump(
    stream: Readable,
    callback: ((text: string) => unknown) | undefined,
    chunks: string[],
  ): Promise<void> {
    const decoder = new TextDecoder()
    for await (const data of stream as AsyncIterable<Buffer>) {
      for (let at = 0; at < data.length; at += 7) {
        const text = decoder.decode(data.subarray(at, at + 7), { stream: true })
        if (text === '') continue
        chunks.push(text)
        await callback?.(text)
      }
    }
    const tail = decoder.decode()
    if (tail !== '') {
      chunks.push(tail)
      await callback?.(tail)
    }
  }
  sendStdin(data: Uint8Array): Promise<void> {
    this.child.stdin.write(data)
    return Promise.resolve()
  }
  closeStdin(): Promise<void> {
    this.child.stdin.end()
    return Promise.resolve()
  }
  async wait(): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    await this.pumps
    const exitCode = await this.exited
    const [stdout, stderr] = [this.chunks.out.join(''), this.chunks.err.join('')]
    if (exitCode !== 0) throw new FakeExitError(exitCode, stdout, stderr)
    return { stdout, stderr, exitCode }
  }
  kill(): Promise<boolean> {
    return Promise.resolve(this.child.kill('SIGKILL'))
  }
  disconnect(): Promise<void> {
    return Promise.resolve()
  }
}

class ShellCommands {
  run(
    command: string,
    opts: {
      stdin: boolean
      onStdout?: (text: string) => unknown
      onStderr?: (text: string) => unknown
    },
  ): Promise<ShellHandle> {
    const child = spawn('/bin/sh', ['-c', command])
    if (!opts.stdin) child.stdin.end()
    return Promise.resolve(new ShellHandle(child, opts.onStdout, opts.onStderr))
  }
}

class ShellSandbox {
  readonly commands = new ShellCommands()
  static connect(): Promise<ShellSandbox> {
    return Promise.resolve(new ShellSandbox())
  }
}

class ShellE2BMachine extends E2BMachine {
  protected override loadSdk(): Promise<E2bSdk> {
    return Promise.resolve({
      Sandbox: ShellSandbox,
      CommandExitError: FakeExitError,
      NotFoundError: FakeNotFoundError,
      SandboxError: FakeSandboxError,
      SandboxNotFoundError: FakeSandboxNotFoundError,
      SandboxNotRunningError: FakeSandboxNotRunningError,
    } as unknown as E2bSdk)
  }
}

const BYTES_LINE = "printf 'a\\377\\000b\\r\\n\\303'; printf 'e\\376\\000\\r\\n' >&2; exit 5"

describe('E2BMachine output bytes', () => {
  // Program output is bytes: invalid UTF-8, NUL and CRLF reach the host's
  // sinks unchanged on stdout and stderr, with the program's status.
  it('writes arbitrary bytes and returns the exit code exactly', async () => {
    const runtime = new ShellE2BMachine('box', { sandboxId: 'sb-live' })
    const result = await runLine(runtime, BYTES_LINE, null)
    expect([result.exitCode, [...result.stdout], [...result.stderr]]).toEqual([
      5,
      [0x61, 0xff, 0x00, 0x62, 0x0d, 0x0a, 0xc3],
      [0x65, 0xfe, 0x00, 0x0d, 0x0a],
    ])
  })
  // A program's output reaches the host while it still runs: here it
  // waits for input that is only sent once its first line has arrived.
  it('streams output while the program runs', async () => {
    const runtime = new ShellE2BMachine('box', { sandboxId: 'sb-live' })
    let said = ''
    const first = deferred<undefined>()
    async function* reply(): AsyncGenerator<Uint8Array> {
      await first.promise
      yield new TextEncoder().encode('two\n')
    }
    const ctx = {
      stdin: reply(),
      flags: { c: 'echo one; head -n 1' },
      env: {},
      cwd: PathSpec.fromStrPath('/'),
    }
    const result = await machineRuntime(runtime).runLine(
      undefined,
      [],
      [],
      ctx,
      (chunk) => {
        said += DEC.decode(chunk)
        if (said.includes('one\n')) first.resolve(undefined)
        return Promise.resolve()
      },
      () => Promise.resolve(),
    )
    expect([result.exitCode, said]).toEqual([0, 'one\ntwo\n'])
  }, 10_000)
})

/** A command that streams the pid line, then a line and a tail with no newline on stdout and on stderr. */
class TailSandbox {
  readonly commands = {
    async run(
      _command: string,
      opts: {
        onStdout?: (text: string) => Promise<void>
        onStderr?: (text: string) => Promise<void>
      },
    ) {
      await opts.onStderr?.(b64('\x1emirage-pid 9 1\n'))
      await opts.onStdout?.(b64('a').slice(0, 3))
      await opts.onStdout?.(`${b64('a').slice(3)}mirage: tail`)
      await opts.onStderr?.(b64('b').slice(0, 3))
      await opts.onStderr?.(`${b64('b').slice(3)}mirage: etail`)
      return new FakeHandle('x', true)
    },
  }
  static connect(): Promise<TailSandbox> {
    return Promise.resolve(new TailSandbox())
  }
}

class TailE2BMachine extends E2BMachine {
  protected override loadSdk(): Promise<E2bSdk> {
    return Promise.resolve({
      Sandbox: TailSandbox,
      CommandExitError: FakeExitError,
      NotFoundError: FakeNotFoundError,
      SandboxError: FakeSandboxError,
      SandboxNotFoundError: FakeSandboxNotFoundError,
      SandboxNotRunningError: FakeSandboxNotRunningError,
    } as unknown as E2bSdk)
  }
}

// Streamed text decodes a whole line at a time; what is left when the
// stream ends without a newline still comes out, once.
it('passes on a streamed tail without a newline', async () => {
  const runtime = new TailE2BMachine('box', { sandboxId: 'sb-live' })
  const said = { out: [] as string[], err: [] as string[] }
  const ctx = { stdin: null, flags: { c: 'x' }, env: {}, cwd: PathSpec.fromStrPath('/') }
  const collect = (into: string[]) => (chunk: Uint8Array) => {
    into.push(DEC.decode(chunk))
    return Promise.resolve()
  }
  const result = await machineRuntime(runtime).runLine(
    undefined,
    [],
    [],
    ctx,
    collect(said.out),
    collect(said.err),
  )
  expect([result.exitCode, said]).toEqual([
    0,
    { out: ['a', 'mirage: tail\n'], err: ['b', 'mirage: etail\n'] },
  ])
})

async function reached(config: Partial<E2BConfig> = {}): Promise<FakedE2BMachine> {
  const machine = new FakedE2BMachine('box', { sandboxId: 'sb-live', apiKey: 'k-123', ...config })
  await machine.connect()
  await machine.close()
  return machine
}

/** Whether an E2B machine built with `config` asks the workspace to pause it. */
function asksToPause(config: Partial<E2BConfig>): boolean {
  return new E2BMachine('box', { sandboxId: 'sb', ...config }).configAsksToPause()
}

describe('E2BMachine pause', () => {
  it('pauses the sandbox it reached whatever onPause says', async () => {
    await (await reached()).pause()
    expect(FakeMachine.paused).toEqual([['sb-live', { apiKey: 'k-123' }]])
  })
  it('asks the workspace to pause it only with onPause: pause', () => {
    expect([asksToPause({ onPause: 'pause' }), asksToPause({})]).toEqual([true, false])
  })
  it('leaves alone a sandbox it never reached', async () => {
    const machine = new FakedE2BMachine('box', { sandboxId: 'sb-live', onPause: 'pause' })
    await machine.pause()
    expect(FakeMachine.paused).toEqual([])
  })
  it('leaves alone a sandbox its connect never reached', async () => {
    const machine = new FakedE2BMachine('box', { sandboxId: 'sb-live', onPause: 'pause' })
    FakeMachine.refusal = new Error('refused')
    await expect(machine.connect()).rejects.toThrow('refused')
    await machine.pause()
    expect(FakeMachine.paused).toEqual([])
  })
  it('leaves alone a sandbox only an earlier workspace reached', async () => {
    const machine = await reached({ onPause: 'pause' })
    await machine.close()
    await machine.pause()
    expect(FakeMachine.paused).toEqual([])
  })
  it('pauses a sandbox a connect still under way at close reached', async () => {
    const machine = new FakedE2BMachine('box', { sandboxId: 'sb-live', onPause: 'pause' })
    const connecting = (
      machine as unknown as { ensureConnected(): Promise<void> }
    ).ensureConnected()
    await machine.close()
    await connecting
    await machine.pause()
    expect(FakeMachine.paused).toEqual([['sb-live', {}]])
  })
  it('takes no onPause other than pause', () => {
    expect(() => new FakedE2BMachine('box', { sandboxId: 'sb', onPause: 'stop' as never })).toThrow(
      'e2b onPause must be one of pause, not "stop"',
    )
  })
  it('counts a sandbox already gone as paused', async () => {
    const machine = await reached({ onPause: 'pause' })
    FakeMachine.pauseRefusal = new FakeSandboxNotFoundError('gone')
    await expect(machine.pause()).resolves.toBeUndefined()
  })
  it('raises any other pause failure', async () => {
    const machine = await reached({ onPause: 'pause' })
    FakeMachine.pauseRefusal = new Error('node busy')
    await expect(machine.pause()).rejects.toThrow('node busy')
  })
})
