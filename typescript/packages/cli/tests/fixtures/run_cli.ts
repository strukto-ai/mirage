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

import { Readable } from 'node:stream'
import { format } from 'node:util'
import { vi } from 'vitest'
import { main } from '../../src/main.ts'

/** What one CLI run printed and how it ended. */
export interface CliRun {
  code: number
  stdout: string
  bytes: Buffer
  stderr: string
}

/** Thrown by the stubbed process.exit to unwind the run at the exit. */
class Exited extends Error {
  constructor(readonly code: number) {
    super(`exit ${String(code)}`)
  }
}

/**
 * Finish a stubbed write as a stream does: its callback, the last
 * argument when one is given, runs on the next tick with no error.
 */
function written(rest: unknown[]): true {
  const done = rest.at(-1)
  if (typeof done === 'function') process.nextTick(done as () => void)
  return true
}

/**
 * The exit code a run left on the process. It is read through a call
 * because the compiler holds `process.exitCode` at the value it was given
 * before the run, across the awaited run that changes it.
 */
function exitCodeOf(proc: NodeJS.Process): number {
  return Number(proc.exitCode ?? 0)
}

/** How a run's stdin and stdout look to the CLI. */
export interface RunOptions {
  /** The run's stdin. */
  stdin?: string | Uint8Array
  /** Whether stdout is a terminal, which picks the human output. */
  tty?: boolean
  /**
   * Whether stdin is a terminal: each line of `stdin` is then typed in
   * answer to a prompt, once the prompt is on stderr.
   */
  terminal?: boolean
}

/**
 * Stdin as a person at a terminal gives it: nothing until a prompt asks,
 * then the next line. Each prompt opens a reader of its own, so a line
 * typed ahead would go to a reader already closed.
 */
class Typed extends Readable {
  readonly isTTY = true

  constructor(private readonly lines: string[]) {
    super()
  }

  override _read(): void {
    return undefined
  }

  /** Answer the prompt just shown with the next line. */
  answer(): void {
    const line = this.lines.shift()
    if (line !== undefined) setImmediate(() => this.push(line))
  }
}

/**
 * Run `mirage <args>` in this process, as the binary would: `env` set for
 * the run and put back after (undefined unsets a name), stdin and stdout's
 * terminal flag from `opts`, stdout and stderr captured, and process.exit
 * or process.exitCode taken as the run's exit code.
 *
 * It runs in the test's own process so coverage sees the CLI's code: a
 * spawned binary runs dist, which coverage cannot map back to its source.
 * main's own report of a failure still prints: only the stub's unwinding
 * is kept out of stderr.
 */
export async function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  opts: RunOptions = {},
): Promise<CliRun> {
  const { stdin = '', tty = false, terminal = false } = opts
  const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = v
  }
  const input = terminal
    ? new Typed(
        Buffer.from(stdin)
          .toString()
          .split(/(?<=\n)/),
      )
    : Readable.from([Buffer.from(stdin)])
  const out: Buffer[] = []
  let stderr = ''
  let code: number | null = null
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    out.push(Buffer.from(chunk))
    return written(rest)
  }) as typeof process.stdout.write)
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    const text = Buffer.from(chunk).toString()
    stderr += text
    if (input instanceof Typed && text.endsWith(': ')) input.answer()
    return written(rest)
  }) as typeof process.stderr.write)
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    if (parts[0] instanceof Exited) return
    stderr += format(...parts) + '\n'
  })
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((given?: number) => {
    code ??= given ?? 0
    throw new Exited(code)
  }) as never)
  const savedStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
  Object.defineProperty(process, 'stdin', { value: input, configurable: true })
  const savedTty = process.stdout.isTTY
  process.stdout.isTTY = tty
  const savedExitCode = process.exitCode
  process.exitCode = undefined
  try {
    await main(args)
  } catch (err) {
    if (!(err instanceof Exited)) throw err
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
    errorSpy.mockRestore()
    exitSpy.mockRestore()
    if (savedStdin !== undefined) Object.defineProperty(process, 'stdin', savedStdin)
    process.stdout.isTTY = savedTty
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
    code ??= exitCodeOf(process)
    process.exitCode = savedExitCode
  }
  const bytes = Buffer.concat(out)
  return { code, stdout: bytes.toString(), bytes, stderr }
}
