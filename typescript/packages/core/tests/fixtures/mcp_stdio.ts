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

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { pipeLine } from '../../src/machine/constants.ts'
import { MachineHandle } from '../../src/machine/handle.ts'
import { PIPE_TRANSPORT, type PipeTransport } from '../../src/machine/mixin.ts'
import type { MachineMemory, MachinePipe } from '../../src/machine/types.ts'
import type { RunResult } from '../../src/runtime/types.ts'

/** The command and args of a one-tool MCP server on stdio. */
export const STDIO_SERVER = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./mcp_stdio_server.ts', import.meta.url))],
}

/**
 * A machine whose commands run on this host, each one's stdin and stdout
 * held open; `commands` keeps what it was asked to run, `stopping` counts
 * the stops begun and `stopped` the ones done. With `held`, a stop waits for
 * that promise before it
 * ends its command, as a provider's stop waits before its final kill; `env`
 * is the machine's own, as a `machines:` entry sets it. `events` lists in
 * order the memory a workspace gave it and each pipe it opened.
 */
export class LocalMachine extends MachineHandle implements PipeTransport {
  static override readonly provider = 'local'
  readonly [PIPE_TRANSPORT] = true as const
  readonly commands: string[] = []
  readonly events: string[] = []
  stopping = 0
  stopped = 0
  connected = false

  constructor(
    name = 'box',
    readonly held: Promise<void> | null = null,
    env: Record<string, string> = {},
  ) {
    super(name, { captures: [], env })
  }

  connect(): Promise<void> {
    this.connected = true
    return Promise.resolve()
  }

  override bindMemory(memory: MachineMemory): void {
    super.bindMemory(memory)
    this.events.push('memory')
  }

  protected override execArgv(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 127 })
  }

  openPipe(
    command: string,
    env: Record<string, string> = {},
    cwd: string | null = null,
  ): Promise<MachinePipe> {
    if (!this.connected) return Promise.reject(new Error(`${this.name} is not connected`))
    this.commands.push(command)
    this.events.push('pipe')
    const child = spawn('/bin/sh', ['-c', pipeLine(command, env, cwd)], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const exited = once(child, 'exit')
    return Promise.resolve({
      reader: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      writer: {
        write: (data) => {
          child.stdin.write(data)
        },
        drain: () => Promise.resolve(),
        end: () => {
          child.stdin.end()
        },
      },
      stop: async () => {
        this.stopping += 1
        if (this.held !== null) await this.held
        child.stdin.end()
        child.kill()
        await exited
        this.stopped += 1
      },
    })
  }
}

/** A machine that cannot hold a command's stdin and stdout open. */
export class PlainMachine extends MachineHandle {
  static override readonly provider = 'plain'

  constructor(name = 'box') {
    super(name, { captures: [] })
  }

  connect(): Promise<void> {
    return Promise.resolve()
  }

  protected override execArgv(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 127 })
  }
}
