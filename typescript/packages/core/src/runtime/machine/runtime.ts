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

import type { Context } from '../../commands/config.ts'
import { currentCaller } from '../../context/session_context.ts'
import type { MachineTable } from '../../execution/machine/table.ts'
import type { MachineName } from '../../execution/types.ts'
import { MACHINE_LINE, RUN_DRAIN_SECONDS, fifoLine } from '../../machine/constants.ts'
import { MachineUnreachableError } from '../../machine/errors.ts'
import type { MachineHandle } from '../../machine/handle.ts'
import { servedPrefixes } from '../../machine/mounts.ts'
import type { PathSpec } from '../../types.ts'
import { shellQuote } from '../../utils/quote.ts'
import type { Files } from '../../workspace/files.ts'
import { Runtime } from '../base.ts'
import type { RuntimeOptions } from '../config.ts'
import { EXTERNAL_COMMANDS } from '../constants.ts'
import {
  LINE_EXECUTOR,
  PROCESS_EXECUTOR,
  type LineExecutorMixin,
  type ProcessExecutorMixin,
} from '../mixin.ts'
import type { OutputFn, RunAnswer, RunResult } from '../types.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.runtime.machine.runtime')

/**
 * Stream a process substitution into the named pipe on the machine that
 * stands for it, while the pipe is still there. Mirrors Python's `_feed`.
 */
async function feed(
  handle: MachineHandle,
  files: Files,
  text: string,
  fifo: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<RunAnswer> {
  const quoted = shellQuote(fifo)
  return handle.execLine(
    `[ -p ${quoted} ] && exec cat > ${quoted}`,
    await files.read(text, { stream: true }),
    env,
    '/',
    signal,
  )
}

/**
 * Remove the named pipes a run's substitutions fed, then stop their feeds,
 * each given `RUN_DRAIN_SECONDS` to end, whatever the machine answers.
 * Mirrors Python's `_unfeed`.
 */
async function unfeed(
  handle: MachineHandle,
  feeds: (readonly [string, Promise<void>])[],
  env: Record<string, string>,
  stop: AbortController,
): Promise<void> {
  try {
    for (const [fifo] of feeds) {
      const quoted = shellQuote(fifo)
      try {
        await handle.execLine(`exec 3<>${quoted}; exec 3>&-; rm -f ${quoted}`, null, env, '/')
      } catch (err) {
        logger.debug?.(`${fifo}: not removed ${String(err)}`)
      }
    }
    if (feeds.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all(feeds.map(([, fed]) => fed)),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, RUN_DRAIN_SECONDS * 1000))),
      ])
      clearTimeout(timer)
    }
  } finally {
    stop.abort()
    await Promise.all(feeds.map(([, fed]) => fed))
  }
}

/**
 * Run a machine's own programs through that machine's exec.
 *
 * The runtime is the same whatever the provider: the machine handle a
 * workspace declares under `machines:` is the transport. Each machine entry
 * builds one, named for the machine, capturing what the entry's `captures`
 * lists: `@external` by default, the programs nothing in Mirage resolves; an
 * explicit `@line` sends whole lines, run as `/bin/sh -c`. Mirrors Python's
 * `RemoteRuntime`.
 */
export class RemoteRuntime
  extends Runtime<undefined>
  implements LineExecutorMixin<undefined>, ProcessExecutorMixin<undefined>
{
  /** The machine's name. */
  name: string
  // Programs execute on the machine and act on its world (its filesystem,
  // its network); the workspace gate never sees those effects, however well
  // isolated the machine itself is.
  override readonly reach = 'remote'
  readonly [LINE_EXECUTOR] = true as const
  readonly [PROCESS_EXECUTOR] = true as const
  /** The machine every run goes to. */
  readonly defaultMachine: string
  private machines: MachineTable | null = null

  constructor(machine: string, options: RuntimeOptions = {}) {
    super(options, [EXTERNAL_COMMANDS])
    this.name = machine
    this.defaultMachine = machine
  }

  /**
   * Reach the workspace's machines.
   *
   * Throws:
   *   Error: the entry's `machine` is none of them.
   */
  bindMachines(machines: MachineTable): void {
    machines.get(this.defaultMachine)
    this.machines = machines
  }

  /**
   * The machine every run goes to.
   *
   * Throws:
   *   Error: the runtime is not in a workspace.
   */
  handle(): MachineHandle {
    return this.machineTable().get(this.defaultMachine)
  }

  /** The machine a program lookup reaches, after checking sync readiness. */
  guestHandle(): MachineHandle {
    return this.machineTable().guestHandle(this.defaultMachine)
  }

  private machineTable(): MachineTable {
    if (this.machines === null) throw new Error(`${this.name}: runtime is not in a workspace`)
    return this.machines
  }

  override get machine(): MachineName | null {
    if (this.machines === null) return null
    return this.machines.get(this.defaultMachine).machine
  }

  /**
   * The provider of the machine its runs go to, as a refusal of its mounts
   * names it; the runtime's name before it is bound.
   */
  override get refusalName(): string {
    if (this.machines === null) return this.name
    return this.machines.get(this.defaultMachine).provider
  }

  override get fileEffectsDispatched(): boolean {
    return this.machines !== null && this.handle().fileEffectsDispatched(this.binding)
  }

  protected override servesSession(restrictedMounts: readonly string[]): boolean {
    return this.handle().servesSession(restrictedMounts)
  }

  /**
   * Run one raw line on the machine, connecting once.
   *
   * The line, cwd, and paths pass through verbatim: the machine is expected
   * to serve the workspace at the same prefixes as the host, so nothing is
   * rewritten. The session environment merges over the machine's.
   *
   * @param _engine none; a machine keeps its own connection.
   * @param _paths unused; the line names its paths.
   * @param _texts unused.
   * @param ctx the line in `flags.c`, the bytes piped into it, the session
   *   environment and working directory, the signal that stops it.
   * @param output receives stdout as it arrives.
   * @param errors receives stderr as it arrives.
   */
  runLine(
    _engine: undefined,
    _paths: PathSpec[],
    _texts: string[],
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    const line = ctx.flags.c
    return this.handle().run(
      [...MACHINE_LINE, typeof line === 'string' ? line : ''],
      ctx,
      this.binding,
      output,
      errors,
    )
  }

  /**
   * Run one program on the machine. A process substitution it reads by path
   * (`node read.js <(python3 gen.py)`) becomes a named pipe on that machine,
   * which Mirage feeds while the program runs, as bash hands a program a pipe
   * it shares. Mirrors Python's `run_process`.
   */
  async runProcess(
    _engine: undefined,
    _paths: PathSpec[],
    texts: string[],
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    const handle = this.handle()
    const env = { ...handle.config.env }
    const { evaluation } = currentCaller()
    const reads = new Set(
      (evaluation?.frame.writers ?? []).flatMap(([path]) => (path === null ? [] : [path])),
    )
    const argv = [...texts]
    const feeds: (readonly [string, Promise<void>])[] = []
    const stop = new AbortController()
    const binding = this.binding
    const mountPrefixes = binding?.mountPrefixes ?? null
    const prefixes =
      binding === null || mountPrefixes === null
        ? []
        : servedPrefixes(mountPrefixes(), binding.machinePrefixes(handle.name))
    if (ctx.vfs != null && texts.some((text) => reads.has(text))) {
      const refusal = await handle.localRefusal(ctx, binding, errors)
      if (refusal !== null) return refusal
    }
    try {
      for (const [at, text] of texts.entries()) {
        if (ctx.vfs == null || !reads.has(text)) continue
        if (!handle.takesInput) return await handle.inputRefused(errors)
        try {
          await handle.ensureConnected(ctx.signal)
        } catch (error) {
          if (!(error instanceof MachineUnreachableError)) throw error
          return await handle.unreached(argv, error, errors)
        }
        const made = await handle.execLine(
          fifoLine(crypto.randomUUID().replaceAll('-', ''), prefixes),
          null,
          env,
          '/',
        )
        const fifo = new TextDecoder().decode(made.stdout)
        if (made.exitCode !== 0 || fifo === '') {
          logger.debug?.(
            `${handle.machine.toString()}: named pipe not made: exit ${String(made.exitCode)}`,
          )
          continue
        }
        argv[at] = fifo
        feeds.push([
          fifo,
          feed(handle, ctx.vfs, text, fifo, env, stop.signal).then(
            () => undefined,
            (err: unknown) => {
              if (!stop.signal.aborted) logger.debug?.(`${fifo}: feed failed ${String(err)}`)
            },
          ),
        ])
      }
      return await handle.run(argv, ctx, this.binding, output, errors)
    } finally {
      await unfeed(handle, feeds, env, stop)
    }
  }

  /** Land what a line's programs left on every machine. */
  override async settle(): Promise<void> {
    for (const handle of this.machines?.handles() ?? []) await handle.settle()
  }
}
