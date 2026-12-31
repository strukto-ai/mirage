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

import type { Context } from '../../../commands/types.ts'
import { MachineName } from '../../../execution/types.ts'
import { REMOTE } from '../../constants.ts'
import { PythonRuntime } from '../base.ts'
import { FunctionError } from '../../errors.ts'
import type { FunctionCall, OutputFn, Program, RunResult } from '../../types.ts'
import type { JsonValue } from '../../../types.ts'
import { runCancellable } from '../../../utils/abort.ts'
import {
  memoryLimit,
  type ConfigField,
  type ConfigFields,
  type RuntimeOptions,
} from '../../config.ts'
import { RuntimeFiles } from '../../files.ts'
import { CODE_MODE_RUNTIME, type CodeModeMixin } from '../../mixin.ts'
import { StoredValues } from '../../stored.ts'
import { unhonoredNotice } from '../flags.ts'
import { remoteUrl, type MontyConfig } from './config.ts'
import { MontyExecution } from './execution.ts'
import { makeAbortError } from '../../../stdlib/asyncio.ts'

const ENC = new TextEncoder()

function exit(): never {
  throw Object.assign(new Error(''), { name: 'SystemExit' })
}

// A value as Monty hands it, read as the JSON value it is: a dict comes as a
// `Map`, a list or a tuple as an array, and a call's keywords as one plain
// object. A value JSON cannot hold as it is, such as a set, bytes, a date, a
// function, an instance, a key that is not a string, a number that is not
// finite, an int past 2**53 or a value inside itself, throws a TypeError, as
// the python host refuses it.
function plain(value: unknown, inside: readonly unknown[] = []): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || inside.includes(value))
    throw new TypeError('the value is not JSON serializable')
  const within = [...inside, value]
  if (Array.isArray(value)) return value.map((item: unknown) => plain(item, within))
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value].map(([key, item]: [unknown, unknown]) => {
        if (typeof key !== 'string') throw new TypeError('the value is not JSON serializable')
        return [key, plain(item, within)]
      }),
    )
  }
  if (
    [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null) &&
    !Object.hasOwn(value, '__monty_type__')
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item, within)]),
    )
  }
  throw new TypeError('the value is not JSON serializable')
}

/**
 * One function call a program makes, as Python spells it: its arguments as
 * one dict, as keywords, or both, a keyword winning. Monty hands a dict as
 * a `Map` and the keywords as one last plain object. An argument JSON
 * cannot hold throws a TypeError, and a call that fails throws
 * `RuntimeError`, the builtin Monty hands on with its message. Mirrors
 * Python's `called`.
 *
 * @param call the function.
 * @param signal stops the call with the Monty run.
 * @param raw at most one dict of arguments, then the keywords.
 */
export async function called(
  call: FunctionCall,
  signal: AbortSignal,
  ...raw: unknown[]
): Promise<JsonValue> {
  if (signal.aborted) throw makeAbortError(signal)
  if (raw.length > 2 || (raw.length === 2 && (!(raw[0] instanceof Map) || raw[1] instanceof Map)))
    throw new TypeError('takes one dict of arguments, or keywords')
  const given: Record<string, JsonValue> = {}
  for (const one of raw) {
    const read = plain(one)
    if (typeof read !== 'object' || read === null || Array.isArray(read))
      throw new TypeError('takes one dict of arguments, or keywords')
    // Defined, not assigned: an argument named `__proto__` stays a key.
    Object.defineProperties(given, Object.getOwnPropertyDescriptors(read))
  }
  try {
    return await runCancellable(call(given, signal), signal)
  } catch (error) {
    if (!(error instanceof FunctionError)) throw error
    throw Object.assign(new Error(error.message), { name: 'RuntimeError' })
  }
}

/**
 * Run Python code on the Monty sandboxed interpreter (`@pydantic/monty`).
 *
 * Code executes in a crash-isolated Monty worker: no host filesystem,
 * environment, or network access. `pathlib` I/O is serviced through the
 * workspace bridge, so the code sees the workspace mounts and nothing
 * else, and the run's env is readable both ways python's monty spells
 * it: `os.getenv` and `os.environ` (a dict copy, so the two hosts run
 * the same program). Command-line arguments are exposed as the
 * `argv` global (`argv[0]` is the script name) and piped input as the
 * `stdin` global (bytes, None when nothing was piped). The builtin
 * `open()` is bridged (@pydantic/monty carries a
 * `MontyFileHandle` back from the `os` callback), and a path no mount
 * serves is refused, as on the python host: the guest sees the
 * workspace and nothing else. `Path.stat()` is bridged too, as a class instance carrying
 * CPython's `stat_result` fields; only its sequence half (`st[6]`,
 * `len(st)`) is the python host's alone. Monty implements a Python
 * subset; host-only features (`sys.stdin`, `sys.argv`, third-party
 * imports) are unavailable; supported stdlib modules are listed under
 * "Python subset" in docs/home/setup/runtime/monty.mdx. The parser
 * refuses class inheritance, method decorators and `yield` — use the
 * pyodide runtime for a program that needs those.
 *
 * `externalLookup` is the host functions the code may call by name, empty
 * unless the one who built the runtime hands it some, as a policy does for
 * its own programs. `shared` runs it on the process's shared worker pool; a
 * policy's own runtime keeps a pool of its own, since its programs judge the
 * reads runs on the shared pool make and must not wait behind them.
 *
 * A `url`, or a Logfire `apiKey` that names its region, runs the interpreter
 * on that remote Monty server instead, on a pool of the install's own, and its
 * file and environment calls still come back through the workspace dispatch.
 */
export class MontyRuntime extends PythonRuntime<MontyExecution> implements CodeModeMixin {
  readonly [CODE_MODE_RUNTIME] = 'monty' as const
  static override readonly configFields: ConfigFields = {
    maxMemory: { type: 'string' },
    url: { type: 'string' },
    apiKey: { type: 'string' },
  } satisfies Record<keyof MontyConfig, ConfigField>
  readonly name = 'monty'
  protected override readonly versionSuffix = ' (monty)'
  // The interpreter is an in-process guest with no host syscalls: its
  // file I/O can only travel the VFS bridge, so every effect passes
  // the workspace gate (mount modes, policy, recording).
  override readonly reach = 'workspace'
  override readonly filesystem = ['read', 'write', 'list', 'stat'] as const
  // No import system to resolve a module with, so `-m` has nothing to
  // run; the refusal names this runtime rather than inventing a
  // "No module named" that would imply a search happened.
  override readonly runsModules = false
  declare config: MontyConfig
  externalLookup: Readonly<Record<string, (...args: never[]) => unknown>> = {}
  shared = true
  private readonly maxMemory: number | null
  private readonly url: string | null

  constructor(options: RuntimeOptions<MontyConfig> = {}) {
    super(options, MontyRuntime.configFields)
    this.maxMemory = memoryLimit(this.config.maxMemory)
    this.url = remoteUrl(this.config)
    if (typeof this.config.apiKey === 'string' && this.url === null)
      throw new Error('monty: apiKey needs a url, unless it is a Logfire key from a known region')
  }

  /**
   * The `remote` machine of its entry's name when it runs on a remote
   * server, else the `in_process` one.
   */
  override get machine(): MachineName | null {
    return this.url === null ? super.machine : new MachineName(REMOTE, this.name)
  }

  private execution(shared = false): MontyExecution {
    return new MontyExecution(this.maxMemory, shared, this.url, this.config.apiKey ?? null)
  }

  protected override openEngine(): Promise<MontyExecution> {
    return Promise.resolve(this.execution(this.shared))
  }

  protected override closeEngine(engine: MontyExecution): Promise<void> {
    return engine.close()
  }

  /**
   * Run one program, reporting any switch this engine cannot honor.
   *
   * Monty implements a Python subset with no `compile`, no `warnings`
   * and no `sys.path`, so the interpreter-init switches have nothing to
   * act on here even though every real-CPython engine honors them. The
   * notice rides on stderr, ahead of what the program writes there, and
   * the program's own exit code stands.
   *
   * @param engine the install's worker pool.
   * @param program the source and argv to run.
   * @param ctx the run's context.
   * @param output receives stdout as it is printed.
   * @param errors receives stderr as it is printed.
   */
  async interpret(
    engine: MontyExecution,
    program: Program,
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    const notice = unhonoredNotice(ctx.flags, this.name)
    if (notice.length > 0) await errors(notice)
    // A nested call must not queue behind a parent holding this pool.
    const execution = (ctx.processes?.depth ?? 0) > 0 ? this.execution() : engine
    // Every file call is the guest's own: none is left to land at the end.
    const files = RuntimeFiles.of(ctx, this.binding)
    const live = ctx.signal === undefined ? files : (files?.withSignal(ctx.signal) ?? null)
    const stored = ctx.runtime?.stored ?? new StoredValues()
    const pending = new Set<Promise<JsonValue>>()
    let active = 0
    const budget = ctx.runtime?.budget
    const control = ctx.runtime?.codeControl
    const functions = ctx.runtime?.functions ?? {}
    return await execution
      .run(program, ctx, live, output, errors, (signal, fs, prints) => {
        const tools = Object.fromEntries(
          Object.entries(functions).map(([name, fn]) => {
            const callback = (...raw: unknown[]) => {
              const task = called(
                async (given) => {
                  budget?.admit(name, ENC.encode(JSON.stringify(given)).length, active)
                  active++
                  try {
                    await fs.beforeCall()
                    return budget
                      ? await budget.invoke(name, fn, given, signal)
                      : await fn(given, signal)
                  } finally {
                    active--
                  }
                },
                signal,
                ...raw,
              )
              pending.add(task)
              return task.finally(() => {
                pending.delete(task)
              })
            }
            return [name, Object.defineProperty(callback, 'name', { value: name })] as const
          }),
        )
        return {
          ...tools,
          tools,
          ...((ctx.runtime?.codeMode ?? 'codex') === 'codex'
            ? {
                yield_control: () => control?.('yield', String(prints.size)),
                notify: (value: unknown) => {
                  const message = typeof value === 'string' ? value : JSON.stringify(plain(value))
                  if (!message.trim()) throw new TypeError('notify expects non-empty text')
                  if (control?.('notify', message))
                    prints.write('stdout', `[Notification] ${message}\n`)
                },
                exit,
              }
            : {}),
          store: (key: unknown, value: unknown) => {
            let read: JsonValue | undefined
            try {
              read = plain(value)
            } catch (error) {
              if (!(error instanceof TypeError)) throw error
            }
            try {
              stored.store(key, read)
            } catch (error) {
              if (!(error instanceof RangeError)) throw error
              throw Object.assign(new Error(error.message), { name: 'ValueError' })
            }
          },
          load: (key: unknown) => stored.load(key),
          // Monty resolves external names lazily, including those read through eval().
          ...(ctx.runtime?.catalog !== undefined ? { ALL_TOOLS: ctx.runtime.catalog() } : {}),
          ...this.externalLookup,
        }
      })
      .finally(async () => {
        await Promise.allSettled(pending)
        if (execution !== engine) await execution.close()
      })
  }
}
