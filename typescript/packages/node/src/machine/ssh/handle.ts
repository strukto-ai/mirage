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

import { constants } from 'node:os'
import { Readable } from 'node:stream'
import { once } from 'node:events'
import { connectOptions, hostKeyError } from '../../utils/ssh.ts'
import { ConnectionLostError } from '@struktoai/mirage-core/machine/errors'
import { MachineHandle } from '@struktoai/mirage-core/machine/handle'
import { currentCaller } from '@struktoai/mirage-core/context/session_context'
import { PIPE_TRANSPORT, type PipeTransport } from '@struktoai/mirage-core/machine/mixin'
import { boolOf, requireId } from '@struktoai/mirage-core/machine/config'
import { registerMachine } from '@struktoai/mirage-core/machine/registry'
import type { MachinePipe } from '@struktoai/mirage-core/machine/types'
import type { OutputFn, RunResult } from '@struktoai/mirage-core/runtime/types'
import type { ConfigFields } from '@struktoai/mirage-core/runtime/config'
import { loadOptionalPeer } from '@struktoai/mirage-core/utils/optional_peer'
import type { SshSdk } from './sdk.ts'
import { SSHMachineConfig } from './config.ts'
import { pipeWriter } from '../program.ts'
import { isRun, pipeLine, stopSignal, wrapLine } from '@struktoai/mirage-core/machine/constants'
import { makeAbortError } from '@struktoai/mirage-core/utils/abort'
import { feed } from '@struktoai/mirage-core/io/stream'
import type { ByteSource } from '@struktoai/mirage-core/io/types'
import type { Client, ClientChannel } from 'ssh2'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.machine.ssh.handle')

/**
 * A machine reached over SSH as a whole-line runtime.
 *
 * You run the machine and its sshd yourself; mirage only connects
 * (keys or an agent, never a password) and execs lines. One connection opens on
 * the first captured line and is reused; each line is one exec
 * channel with real byte stdin and separated stderr, streamed both
 * ways, the merged environment and session cwd dressed onto the command
 * by wrapLine, because SSH exec has no docker-style `-w`/`-e`.
 *
 * This is the one provider whose machine usually IS the fileserver:
 * mount the same host's directory over the ssh VFS at a prefix
 * equal to its remote absolute path, and captured lines read and
 * write those files natively, with no FUSE and no mirage installed
 * remotely. Host keys are checked only when `knownHosts` names a
 * file; without it, treat the network path as trusted.
 */
export class SSHMachine extends MachineHandle<SSHMachineConfig> implements PipeTransport {
  static override readonly configFields: ConfigFields = SSHMachineConfig
  readonly [PIPE_TRANSPORT] = true as const
  static override readonly provider = 'ssh'
  private client: Client | null = null

  constructor(name: string, config?: SSHMachineConfig) {
    super(name, config, SSHMachine.configFields)
    requireId('ssh', 'host', this.config.host)
    boolOf('ssh', 'sshConfig', this.config.sshConfig)
  }

  /** The host ssh reaches. */
  override get instance(): string {
    return this.config.host
  }

  // The SDK loader as a seam: tests substitute a fake module here.
  protected loadSdk(): Promise<SshSdk> {
    return loadOptionalPeer(() => import('ssh2'), {
      feature: "the 'ssh' runtime",
      packageName: 'ssh2',
    })
  }

  async connect(): Promise<void> {
    const sdk = await this.loadSdk()
    const client = new sdk.Client()
    const opts = await connectOptions(
      this.config.host,
      this.config.hostname,
      this.config.port,
      this.config.username,
      this.config.identityFile,
      this.config.timeout ?? 30,
      this.config.privateKey,
      this.config.knownHosts,
    )
    await new Promise<void>((resolveFn, rejectFn) => {
      client.on('ready', () => {
        // A mount_type's SFTP rides this connection: requests and replies in
        // small packets, which node's default Nagle holds back until Linux's
        // 40 ms delayed ACK. ssh2 never turns Nagle off; asyncssh does.
        client.setNoDelay(true)
        resolveFn()
      })
      client.on('error', (error) => {
        rejectFn(hostKeyError(error, opts.host ?? this.config.host))
      })
      client.on('close', () => {
        if (this.client === client) {
          this.client = null
          this.disconnected()
        }
      })
      client.connect(opts)
    })
    this.client = client
  }

  protected override execArgv(
    argv: readonly string[],
    stdin: ByteSource | null,
    env: Record<string, string>,
    cwd: string,
    output: OutputFn,
    errors: OutputFn,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    return this.ssh(wrapLine(argv, env, cwd), stdin, output, errors, signal, isRun(argv))
  }

  /**
   * One exec channel on the shared connection; the seam tests override.
   * Input is written as it is read, waiting out the channel's window, and
   * ended at its end, or at once when nothing is piped: a finite command
   * waits for that EOF. Output goes to `output` as it arrives, the channel
   * paused until each chunk is taken. An abort signals
   * the command and closes its channel, so a line abandoned to a timeout
   * neither waits for the remote side nor leaves the channel open, which
   * sshd counts against its sessions per connection; any other failure
   * closes the channel.
   *
   * @param output receives stdout as it arrives.
   * @param errors receives stderr as it arrives.
   * @param tagged whether the command is a program's run, so a
   *   cancelled run's stop ends it.
   */
  protected ssh(
    command: string,
    stdin: ByteSource | null,
    output: OutputFn,
    errors: OutputFn,
    signal?: AbortSignal,
    tagged = false,
  ): Promise<RunResult> {
    const client = this.client
    if (client === null) return Promise.reject(new Error('ssh runtime not connected'))
    // Read now: an abort's listener runs as the caller that aborted.
    const runner = currentCaller().process
    return new Promise((resolveFn, rejectFn) => {
      client.exec(command, (err: Error | undefined, stream: ClientChannel) => {
        if (err !== undefined) {
          rejectFn(err)
          return
        }
        const state = { done: false, closed: false }
        const fail = (error: unknown): void => {
          if (state.done) return
          state.done = true
          signal?.removeEventListener('abort', abort)
          stream.close()
          rejectFn(error instanceof Error ? error : new Error(String(error)))
        }
        const abort = (): void => {
          // A tagged command a kill stopped with a gentler signal is left
          // to the stop, which sends it that signal first.
          if (!state.done && (!tagged || stopSignal(runner) === null)) stream.signal('KILL')
          fail(makeAbortError(signal))
        }
        if (signal?.aborted === true) {
          abort()
          return
        }
        signal?.addEventListener('abort', abort, { once: true })
        let code: number | null = null
        // ssh2 closes stdout and stderr separately as each one drains.
        // A paused reader may still have buffered bytes when the other closes.
        const deliver = async (source: Readable, sink: OutputFn): Promise<void> => {
          let pending = Promise.resolve()
          source.on('data', (chunk: Buffer) => {
            source.pause()
            pending = sink(chunk).then(() => {
              if (!state.done) source.resume()
            }, fail)
          })
          await once(source, 'close')
          await pending
        }
        stream.on('exit', (c: number | null, signalName?: string) => {
          code =
            c ??
            (signalName
              ? 128 + constants.signals[`SIG${signalName.replace(/^SIG/, '')}` as NodeJS.Signals]
              : null)
        })
        stream.once('close', () => {
          state.closed = true
        })
        void Promise.all([deliver(stream, output), deliver(stream.stderr, errors)]).then(() => {
          if (state.done) return
          state.done = true
          signal?.removeEventListener('abort', abort)
          if (code === null) {
            rejectFn(new ConnectionLostError('the channel closed with no exit status'))
            return
          }
          resolveFn({ exitCode: code })
        }, fail)
        stream.on('error', fail)
        const drained = (): Promise<void> =>
          new Promise((resolve) => {
            const go = (): void => {
              stream.off('drain', go)
              stream.off('close', go)
              resolve()
            }
            stream.on('drain', go)
            stream.on('close', go)
          })
        const write = (chunk: Uint8Array): Promise<void> =>
          stream.write(chunk) ? Promise.resolve() : drained()
        const end = (): Promise<void> => {
          stream.end()
          return Promise.resolve()
        }
        feed(stdin, write, end, () => state.done || state.closed).catch(fail)
      })
    })
  }

  openPipe(
    command: string,
    env: Record<string, string> = {},
    cwd: string | null = null,
  ): Promise<MachinePipe> {
    const client = this.client
    if (client === null) return Promise.reject(new Error('ssh runtime not connected'))
    return new Promise((resolve, reject) => {
      client.exec(
        pipeLine(command, env, cwd),
        (error: Error | undefined, stream: ClientChannel) => {
          if (error !== undefined) {
            reject(error)
            return
          }
          stream.stderr.resume()
          const exited = once(stream, 'close').catch((err: unknown) => {
            logger.debug?.(`ssh helper closed ${String(err)}`)
          })
          resolve({
            reader: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
            writer: pipeWriter(stream),
            stop: async () => {
              stream.close()
              await exited
            },
          })
        },
      )
    })
  }

  override async close(): Promise<void> {
    await super.close()
    this.disconnected()
    if (this.client !== null) {
      this.client.end()
      this.client = null
    }
  }
}

registerMachine('ssh', SSHMachine)
