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

import type {
  CommandHandle,
  CommandRequestOpts as RequestOptions,
  CommandResult,
  CommandStartOpts,
  Commands as SDKCommands,
  EntryInfo,
  Filesystem,
  FilesystemReadOpts,
  FilesystemWriteOpts,
  ProcessInfo,
  Sandbox as SDKSandbox,
  SandboxInfo,
  WriteInfo,
} from 'e2b'
import { KeyLock } from '../../cache/lock.ts'
import { abortable, hasAborted, makeAbortError, mergeSignals, sleep } from '../../utils/abort.ts'
import { singleQuote } from '../../utils/quote.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { SYNC_HOME, SYNC_PART_BYTES, SYNC_TRANSFERS } from '../constants.ts'
import {
  FRAME_BYTES,
  GuestChannelLost,
  HELPER_BYTES,
  HELPER_NAME,
  type GuestReach,
  type GuestSyncTransport,
  validFrame,
} from '../sync/guest_helper.ts'
import { BUSY_TIMEOUT_SECONDS } from './constants.ts'

const START_TIMEOUT_SECONDS = 15
// Allow the helper's maximum 30-second freeze request to finish after EOF.
const GRACE_SECONDS = 35
const CLEANUP_TIMEOUT_SECONDS = 5
const EXIT_POLL_SECONDS = 0.25
const SERVE_FAILURES = 2
const ENCODER = new TextEncoder()
export const logger: { debug?: (message: string) => void } = {}
type Mode = 'serve' | 'once'

type CommandProcess = Pick<
  CommandHandle<undefined>,
  'pid' | 'exitCode' | 'sendStdin' | 'closeStdin' | 'wait' | 'disconnect'
>

interface Commands extends Pick<SDKCommands, 'kill'> {
  run(
    command: string,
    options?: RequestOptions,
  ): Promise<Pick<CommandResult<string | undefined>, 'stdout'>>
  run(
    command: string,
    options: Pick<CommandStartOpts, 'requestTimeoutMs' | 'signal'> & {
      background: true
      stdin: true
      timeoutMs: number
      retainOutput: false
      onStdout: (data: string) => void
    },
  ): Promise<CommandProcess>
  list(options?: RequestOptions): Promise<readonly Pick<ProcessInfo, 'pid'>[]>
}

interface Files extends Pick<Filesystem, 'exists' | 'makeDir' | 'remove'> {
  write(
    path: string,
    data: ArrayBuffer,
    options?: FilesystemWriteOpts,
  ): Promise<Pick<WriteInfo, 'path'>>
  rename(
    source: string,
    destination: string,
    options?: Parameters<Filesystem['rename']>[2],
  ): Promise<Pick<EntryInfo, 'path'>>
  read(
    path: string,
    options: FilesystemReadOpts & { format: 'stream' },
  ): Promise<ReadableStream<Uint8Array>>
}

interface Sandbox extends Pick<SDKSandbox, 'sandboxId'> {
  readonly commands: Commands
  readonly files: Files
}

/** Bind these exact-ID SDK operations with the owner's credentials and timeouts. */
export interface E2BSyncProvider {
  connect(id: string, options?: RequestOptions): Promise<Sandbox>
  getInfo(id: string, options?: RequestOptions): Promise<Pick<SandboxInfo, 'sandboxId' | 'state'>>
  pause(id: string, options?: RequestOptions): Promise<boolean>
  kill(id: string, options?: RequestOptions): Promise<boolean>
  readonly SandboxNotFoundError: abstract new (...args: never[]) => Error
}

class ControlFrames {
  private pending: { resolve: (line: string) => void; reject: (error: Error) => void } | null = null
  private buffer = ''
  private failure: GuestChannelLost | null = null

  wait(): Promise<string> {
    if (this.failure !== null) throw this.failure
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  feed(data: string): void {
    if (this.failure !== null || data.length === 0) return
    this.buffer += data
    const end = this.buffer.indexOf('\n')
    if (
      this.pending === null ||
      this.buffer.length > FRAME_BYTES ||
      ENCODER.encode(this.buffer).byteLength > FRAME_BYTES ||
      (end !== -1 && end !== this.buffer.length - 1)
    ) {
      const error = new GuestChannelLost('Invalid output from the sync helper')
      this.fail(error)
      return
    }
    if (end === -1) return
    this.pending.resolve(this.buffer)
    this.pending = null
    this.buffer = ''
  }

  fail(error: GuestChannelLost): void {
    this.failure ??= error
    this.pending?.reject(this.failure)
    this.pending = null
    this.buffer = ''
  }
}

interface ControlChannel {
  readonly commands: Commands
  readonly process: CommandProcess
  readonly frames: ControlFrames
  state: 'active' | 'retiring'
  readonly exitSignal: AbortSignal
}

function partPath(id: string, part: number): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id) || !Number.isSafeInteger(part) || part < 0) {
    throw new Error('Invalid sync transfer part')
  }
  return `${SYNC_TRANSFERS}/${id}/${String(part)}`
}

/**
 * Sync the recorded E2B sandbox through the helper's command stdin/stdout stream.
 * Archive parts go through envd's file API so a bulk retry rewrites only one part.
 */
export class E2BSyncTransport implements GuestSyncTransport {
  private readonly lock = new KeyLock()
  private sandbox: Sandbox | null = null
  private home: string | null = null
  private channel: ControlChannel | null = null // null is idle.
  private serveFailures = 0

  constructor(
    private readonly sandboxId: string,
    private readonly provider: E2BSyncProvider,
  ) {}

  private async withTimeout<T>(
    seconds: number,
    run: (signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal,
  ): Promise<T> {
    const deadline = new AbortController()
    const signal = mergeSignals(deadline.signal, caller) ?? deadline.signal
    const timeout = new DOMException('Sync sandbox request timed out', 'TimeoutError')
    const timer = setTimeout(() => {
      deadline.abort(timeout)
    }, seconds * 1000)
    try {
      signal.throwIfAborted()
      return await abortable(run(signal), signal)
    } catch (error) {
      if (hasAborted(caller)) throw makeAbortError(caller)
      if (deadline.signal.aborted) throw timeout
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  reach(signal?: AbortSignal): Promise<GuestReach> {
    return this.lock.withLock(
      'sandbox',
      async () => {
        try {
          const info = await this.withTimeout(
            START_TIMEOUT_SECONDS,
            (request) => this.provider.getInfo(this.sandboxId, { signal: request }),
            signal,
          )
          if (info.sandboxId !== this.sandboxId || !['running', 'paused'].includes(info.state)) {
            throw new Error('Unexpected response for the recorded sync sandbox')
          }
          if (info.state === 'paused') this.sandbox = null
          await this.withTimeout(
            START_TIMEOUT_SECONDS,
            (request) => this.connection(request),
            signal,
          )
          if (info.state === 'paused' && this.channel?.state === 'active')
            await this.retireChannel()
          return { state: 'running' }
        } catch (error) {
          if (!(error instanceof this.provider.SandboxNotFoundError)) throw error
          logger.debug?.(`Sync sandbox ${this.sandboxId} is gone: ${String(error)}`)
          this.sandbox = null
          const channel = this.channel
          this.channel = null
          if (channel?.state === 'active') {
            channel.frames.fail(new GuestChannelLost('Sync sandbox is gone'))
            await this.disconnectProcess(channel.process)
          }
          return { state: 'destroyed' }
        }
      },
      signal,
    )
  }

  async exchange(line: string, signal?: AbortSignal): Promise<string> {
    if (!validFrame(line)) {
      throw new RangeError('Invalid input frame for the sync helper')
    }
    return this.lock.withLock(
      'sandbox',
      async () => {
        const mode = this.serveFailures >= SERVE_FAILURES ? 'once' : 'serve'
        try {
          await this.requireTermination(signal)
          const channel =
            this.channel ??
            (await this.withTimeout(
              START_TIMEOUT_SECONDS,
              (request) => this.openChannel(mode, request),
              signal,
            ))
          const [reply] = await this.withTimeout(
            BUSY_TIMEOUT_SECONDS,
            async (request) => {
              const sending = new AbortController()
              try {
                return await Promise.all([
                  channel.frames.wait(),
                  abortable(
                    channel.process.sendStdin(line, {
                      signal: AbortSignal.any([request, sending.signal]),
                    }),
                    request,
                  ),
                ])
              } finally {
                sending.abort()
              }
            },
            signal,
          )
          if (mode === 'once') {
            await this.retireChannel()
            if (this.channel !== null)
              throw new GuestChannelLost('Sync helper termination is uncertain')
          } else {
            this.serveFailures = 0
          }
          return reply
        } catch (cause) {
          if (!hasAborted(signal) && mode === 'serve') this.serveFailures++
          await this.retireChannel()
          if (hasAborted(signal)) throw makeAbortError(signal)
          if (cause instanceof GuestChannelLost) throw cause
          if (cause instanceof DOMException && cause.name === 'TimeoutError') {
            throw new GuestChannelLost('Sync helper control channel timed out', { cause })
          }
          throw new GuestChannelLost('Sync helper control channel failed', { cause })
        }
      },
      signal,
    )
  }

  async upload(id: string, part: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const path = partPath(id, part)
    if (bytes.byteLength === 0 || bytes.byteLength > SYNC_PART_BYTES) {
      throw new RangeError('Invalid sync transfer part size')
    }
    return this.withBulkConnection(async (sandbox, home) => {
      const options = signal === undefined ? undefined : { signal }
      await abortable(sandbox.files.makeDir(`${home}/${SYNC_TRANSFERS}/${id}`, options), signal)
      const staged = `${home}/${SYNC_TRANSFERS}/.stage/${crypto.randomUUID()}`
      await this.publishFile(sandbox.files, staged, `${home}/${path}`, bytes, signal)
    }, signal)
  }

  async download(id: string, part: number, signal?: AbortSignal): Promise<Uint8Array> {
    const path = partPath(id, part)
    return this.withBulkConnection(async (sandbox, home) => {
      const stream = await sandbox.files.read(`${home}/${path}`, {
        format: 'stream',
        ...(signal === undefined ? {} : { signal }),
      })
      const reader = stream.getReader()
      const data = new Uint8Array(SYNC_PART_BYTES)
      let size = 0
      try {
        for (;;) {
          const chunk = await abortable(reader.read(), signal)
          if (chunk.done) return size === data.byteLength ? data : data.slice(0, size)
          if (size + chunk.value.byteLength > data.byteLength) {
            throw new RangeError('Invalid sync transfer part size')
          }
          data.set(chunk.value, size)
          size += chunk.value.byteLength
        }
      } catch (error) {
        try {
          await this.withTimeout(CLEANUP_TIMEOUT_SECONDS, () => reader.cancel())
        } catch (closeError) {
          logger.debug?.(`Sync transfer stream was not closed: ${String(closeError)}`)
        }
        throw error
      } finally {
        reader.releaseLock()
      }
    }, signal).catch((error: unknown) => {
      if (hasAborted(signal)) throw makeAbortError(signal)
      throw error
    })
  }

  pause(signal?: AbortSignal): Promise<void> {
    return this.lock.withLock(
      'sandbox',
      async () => {
        await this.retireChannel()
        await this.requireTermination(signal)
        try {
          await this.withTimeout(
            START_TIMEOUT_SECONDS,
            (request) => this.provider.pause(this.sandboxId, { signal: request }),
            signal,
          )
        } catch (error) {
          if (!(error instanceof this.provider.SandboxNotFoundError)) throw error
          logger.debug?.(
            `Sync sandbox ${this.sandboxId} is gone, nothing to pause: ${String(error)}`,
          )
        }
      },
      signal,
    )
  }

  stop(signal?: AbortSignal): Promise<void> {
    return this.lock.withLock(
      'sandbox',
      async () => {
        await this.retireChannel()
        try {
          await this.withTimeout(
            START_TIMEOUT_SECONDS,
            (request) => this.provider.kill(this.sandboxId, { signal: request }),
            signal,
          )
        } catch (error) {
          if (!(error instanceof this.provider.SandboxNotFoundError)) throw error
          logger.debug?.(
            `Sync sandbox ${this.sandboxId} is gone, nothing to stop: ${String(error)}`,
          )
        }
        this.channel = null
      },
      signal,
    )
  }

  private withBulkConnection<T>(
    run: (sandbox: Sandbox, home: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.lock.withLock(
      'sandbox',
      async () => {
        try {
          await this.requireTermination(signal)
          const sandbox = await this.connection(signal)
          const home = await this.syncHome(sandbox, signal)
          return await run(sandbox, home)
        } catch (error) {
          this.sandbox = null
          throw error
        }
      },
      signal,
    )
  }

  private async connection(signal?: AbortSignal): Promise<Sandbox> {
    signal?.throwIfAborted()
    if (this.sandbox === null) {
      const sandbox = await abortable(
        this.provider.connect(this.sandboxId, signal === undefined ? undefined : { signal }),
        signal,
      )
      signal?.throwIfAborted()
      if (sandbox.sandboxId !== this.sandboxId)
        throw new Error('Connected to the wrong sync sandbox')
      this.sandbox = sandbox
    }
    return this.sandbox
  }

  private async syncHome(sandbox: Sandbox, signal?: AbortSignal): Promise<string> {
    if (this.home === null) {
      signal?.throwIfAborted()
      const { stdout } = await abortable(
        sandbox.commands.run('printf \'%s\' "$HOME"', {
          ...(signal === undefined ? {} : { signal }),
          requestTimeoutMs: START_TIMEOUT_SECONDS * 1000,
        }),
        signal,
      )
      signal?.throwIfAborted()
      if (stdout === undefined || !stdout.startsWith('/') || /[\0\r\n]/u.test(stdout)) {
        throw new Error('The sandbox user has no absolute HOME')
      }
      this.home = `${rstripSlash(stdout)}/${SYNC_HOME}`
    }
    return this.home
  }

  private async openChannel(mode: Mode, signal: AbortSignal): Promise<ControlChannel> {
    const sandbox = await this.connection(signal)
    const home = await this.syncHome(sandbox, signal)
    const helper = `${home}/${await HELPER_NAME}`
    signal.throwIfAborted()
    await this.installHelper(sandbox.files, helper, signal)
    signal.throwIfAborted()
    const frames = new ControlFrames()
    // Forward the startup cancellation only until the SDK gives us the handle.
    const starting = new AbortController()
    const cancelStartup = (): void => {
      starting.abort(signal.reason)
    }
    signal.addEventListener('abort', cancelStartup, { once: true })
    const process = await sandbox.commands
      .run(`exec python3 -I ${singleQuote(helper)} ${mode} --home ${singleQuote(home)}`, {
        background: true,
        stdin: true,
        timeoutMs: 0,
        requestTimeoutMs: START_TIMEOUT_SECONDS * 1000,
        signal: starting.signal,
        retainOutput: false,
        onStdout: (data: string) => {
          frames.feed(data)
        },
      })
      .finally(() => {
        signal.removeEventListener('abort', cancelStartup)
      })
    if (signal.aborted) {
      // A late start never received a frame. It cannot race a replay.
      try {
        await this.closeStdin(process)
      } finally {
        await this.disconnectProcess(process)
      }
      throw makeAbortError(signal)
    }
    const exited = new AbortController()
    const channel: ControlChannel = {
      commands: sandbox.commands,
      process,
      frames,
      state: 'active',
      exitSignal: exited.signal,
    }
    this.channel = channel
    void process.wait().then(
      () => {
        exited.abort()
        frames.fail(new GuestChannelLost('Sync helper control channel ended'))
      },
      (cause: unknown) => {
        if (process.exitCode !== undefined) exited.abort()
        frames.fail(new GuestChannelLost('Sync helper control channel failed', { cause }))
      },
    )
    return channel
  }

  private async installHelper(files: Files, helper: string, signal: AbortSignal): Promise<void> {
    if (await abortable(files.exists(helper, { signal }), signal)) return
    const staged = `${helper}.${crypto.randomUUID()}.tmp`
    await this.publishFile(files, staged, helper, HELPER_BYTES, signal)
  }

  private async publishFile(
    files: Files,
    staged: string,
    destination: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    const options = signal === undefined ? undefined : { signal }
    try {
      signal?.throwIfAborted()
      await abortable(files.write(staged, new Uint8Array(bytes).buffer, options), signal)
      signal?.throwIfAborted()
      await abortable(files.rename(staged, destination, options), signal)
    } catch (error) {
      try {
        await this.withTimeout(CLEANUP_TIMEOUT_SECONDS, (request) =>
          files.remove(staged, { signal: request }),
        )
      } catch (cleanupError) {
        logger.debug?.(`Sync staging file was not removed: ${String(cleanupError)}`)
      }
      throw error
    }
  }

  private async retireChannel(): Promise<void> {
    this.sandbox = null
    const channel = this.channel
    if (channel === null || channel.state === 'retiring') return
    channel.state = 'retiring'
    channel.frames.fail(new GuestChannelLost('Sync helper control channel closed'))
    let exited = this.hasExitResult(channel)
    try {
      if (!exited) {
        await this.closeStdin(channel.process)
        exited =
          (await this.waitForExit(channel)) ||
          (await this.killUnlessExited(channel)) ||
          (await this.hasExited(channel))
      }
    } finally {
      if (exited) this.channel = null
      await this.disconnectProcess(channel.process)
    }
  }

  private async requireTermination(signal?: AbortSignal): Promise<void> {
    const channel = this.channel
    if (channel === null || channel.state === 'active') return
    if (!(await this.hasExited(channel, signal))) {
      // Retry EOF if the first retirement attempt could not reach the helper.
      await this.closeStdin(channel.process, signal)
      if (!(await this.hasExited(channel, signal))) {
        throw new GuestChannelLost('Sync helper termination is uncertain')
      }
    }
    this.channel = null
  }

  private async closeStdin(process: CommandProcess, signal?: AbortSignal): Promise<void> {
    try {
      await this.withTimeout(
        CLEANUP_TIMEOUT_SECONDS,
        (request) => process.closeStdin({ signal: request }),
        signal,
      )
    } catch (error) {
      if (hasAborted(signal)) throw makeAbortError(signal)
      logger.debug?.(`Could not close sync helper stdin: ${String(error)}`)
    }
  }

  private hasExitResult(channel: ControlChannel): boolean {
    return channel.exitSignal.aborted || channel.process.exitCode !== undefined
  }

  private async hasExited(channel: ControlChannel, signal?: AbortSignal): Promise<boolean> {
    if (this.hasExitResult(channel)) return true
    try {
      const running = await this.withTimeout(
        CLEANUP_TIMEOUT_SECONDS,
        (request) => channel.commands.list({ signal: request }),
        mergeSignals(signal, channel.exitSignal),
      )
      return (
        this.hasExitResult(channel) ||
        !running.some((command) => command.pid === channel.process.pid)
      )
    } catch (error) {
      if (hasAborted(signal)) throw makeAbortError(signal)
      if (this.hasExitResult(channel)) return true
      logger.debug?.(`Could not verify sync helper exit: ${String(error)}`)
      return false
    }
  }

  private async waitForExit(channel: ControlChannel): Promise<boolean> {
    try {
      return await this.withTimeout(GRACE_SECONDS, async (signal) => {
        while (!(await this.hasExited(channel, signal)))
          await sleep(EXIT_POLL_SECONDS * 1000, signal)
        return true
      })
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'TimeoutError')) throw error
      return false
    }
  }

  private async killUnlessExited(channel: ControlChannel): Promise<boolean> {
    if (await this.hasExited(channel)) return true
    try {
      return !(await this.withTimeout(CLEANUP_TIMEOUT_SECONDS, (signal) =>
        channel.commands.kill(channel.process.pid, { signal }),
      ))
    } catch (error) {
      logger.debug?.(`Sync helper in ${this.sandboxId} was not killed: ${String(error)}`)
      return false
    }
  }

  private async disconnectProcess(process: CommandProcess): Promise<void> {
    try {
      await this.withTimeout(CLEANUP_TIMEOUT_SECONDS, () => process.disconnect())
    } catch (error) {
      logger.debug?.(`Sync helper in ${this.sandboxId} was not disconnected: ${String(error)}`)
    }
  }
}
