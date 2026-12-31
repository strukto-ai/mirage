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
import { CommandTimeoutError } from '../../../errors/types.ts'
import { memoryRoom } from '../../../io/memory.ts'
import { HomeConfig, resolveHome, type ConfigFields, type RuntimeOptions } from '../../config.ts'
import { RuntimeFiles } from '../../files.ts'
import { CODE_MODE_RUNTIME, type CodeModeMixin } from '../../mixin.ts'
import { StoredValues } from '../../stored.ts'
import { CODE_MODE } from '../../constants.ts'
import type { OutputFn, Program, RunResult } from '../../types.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { WasmExecution, workerUnavailable } from '../../wasm/execution.ts'
import { loadWasm } from '../../wasm/loader.ts'
import { WasiFiles } from '../../wasm/files.ts'
import { JsRuntime } from '../base.ts'
import { QuickJsUnavailableError } from '../../errors.ts'
import { cwdPreamble, moduleSource, printedSource } from './execution.ts'
import { FunctionCalls, functionsPreamble } from './functions.ts'
import { nodePreamble } from './node.ts'
import { mergeSignals } from '../../../stdlib/asyncio.ts'

export const QUICKJS_HOME_ENV = 'MIRAGE_QUICKJS_HOME'

const WASM_NAME = 'qjs-wasi.wasm'

const BUILD_HINT =
  `the quickjs runtime needs a ${WASM_NAME} module: download a WASI build of quickjs-ng ` +
  "from https://github.com/quickjs-ng/quickjs/releases, and point the machine's `home` " +
  '(yaml `machines: {js: {provider: in_process, runtime: quickjs, home: ...}}`) or the ' +
  `${QUICKJS_HOME_ENV} environment variable at the directory (a URL on a page) holding it`

const ENC = new TextEncoder()
const DEC = new TextDecoder()

/**
 * Run JavaScript on a WASI quickjs-ng, the engine the Python host runs.
 *
 * A modern JS engine (ES2023 syntax, ES modules, `JSON`, regex,
 * `Promise`, top-level await) inside a wasm sandbox, with Node's common
 * APIs laid over its own (`shim.js`: fs, path, process, Buffer, `require`,
 * the timers, node's console): no npm, no network. The `std`/`os` globals
 * are exposed (quickjs-ng `--std`), so scripts read stdin with
 * `std.in.readAsString()` and reach files with `std.open`/`os.readdir`.
 * The engine's filesystem imports are intercepted, so file I/O routes
 * through the workspace dispatch, with the same cache, write modes and
 * session narrowing as shell commands.
 *
 * Each run is on a worker of its own (`WasmExecution`), so a stopped run
 * ends its worker, however busy the guest. The module comes from the
 * config `home` or the MIRAGE_QUICKJS_HOME environment variable, a
 * directory on Node and a URL on a page. Mirrors Python's `QuickJsRuntime`.
 */
export class QuickJsRuntime extends JsRuntime<WasmExecution> implements CodeModeMixin {
  readonly [CODE_MODE_RUNTIME] = 'quickjs' as const
  static override readonly configFields: ConfigFields = HomeConfig
  readonly name = 'quickjs'
  // The engine is a WASI guest whose `std.open`/`os.readdir` wait on the
  // workspace bridge: guest I/O has no way around the gate.
  override readonly reach = 'workspace'
  override readonly filesystem = ['read', 'write', 'list', 'stat'] as const

  constructor(options: RuntimeOptions = {}) {
    super(options, QuickJsRuntime.configFields)
  }

  protected override async openEngine(): Promise<WasmExecution> {
    const home = resolveHome(this.config as HomeConfig, QUICKJS_HOME_ENV)
    if (home === undefined) throw new QuickJsUnavailableError(BUILD_HINT)
    const unavailable = await workerUnavailable()
    if (unavailable !== null) throw new QuickJsUnavailableError(unavailable)
    return new WasmExecution(async () => {
      try {
        return await loadWasm(home, WASM_NAME)
      } catch (err) {
        throw new QuickJsUnavailableError(`no ${WASM_NAME} under ${home}; ${BUILD_HINT}`, {
          cause: err,
        })
      }
    }, 'js')
  }

  protected override closeEngine(engine: WasmExecution): Promise<void> {
    return engine.close()
  }

  override async version(
    env: Record<string, string>,
    output: OutputFn,
    errors: OutputFn,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    const engine = await this.engine()
    const said: Uint8Array[] = []
    const exitCode = await engine.run(
      ['qjs', '--version'],
      null,
      Object.entries(env),
      new WasiFiles(),
      (data) => Promise.resolve(void said.push(data)),
      errors,
      signal,
    )
    const version = concat(said)
    if (exitCode === 0)
      await output(ENC.encode(`JavaScript (quickjs-ng ${DEC.decode(version).trim()})\n`))
    else if (version.byteLength > 0) await output(version)
    return { exitCode }
  }

  /**
   * Run one program on the install's engine.
   *
   * @param engine - the install's compiled module and its workers.
   * @param program - the source and argv to run.
   * @param ctx - the run's context.
   * @param output - receives stdout as it is written; absent returns it.
   * @param errors - the same for stderr.
   */
  async interpret(
    engine: WasmExecution,
    program: Program,
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    const module = ctx.flags.module === true
    // --std exposes the std/os globals (stdin via std.in); -m selects
    // ES-module mode for .mjs sources, and --script names classic mode for
    // the rest, since qjs takes -e source for a module unless told (a
    // sloppy `x = 5` then fails strict). Trailing args become scriptArgs.
    // A named program takes scriptArgs[0], the slot qjs fills with a
    // script's path when it runs a file; unnamed -e leaves the args alone.
    // `--` is load-bearing: qjs's -e does not end its option parsing, so a
    // program argument that spells a qjs switch would be read as one.
    const named = program.prog !== undefined && program.prog !== '' ? [program.prog] : []
    const cwd = ctx.cwd
    let source = program.code
    // Node's globals go first, so the program no longer starts the source.
    // The program is evaluated on its own, so its errors name its own lines
    // and columns, and a script's directive prologue still controls strict
    // mode; modules are already strict.
    if (ctx.flags.print === true) source = printedSource(source)
    else if (module) source = moduleSource(source)
    else source = `std.evalScript(${JSON.stringify(source)}, { backtrace_barrier: true });`
    const script = program.scriptPath?.virtual ?? null
    const functions = ctx.runtime?.functions ?? {}
    const stored = ctx.runtime?.stored ?? new StoredValues()
    source = functionsPreamble(Object.keys(functions), ctx.runtime?.codeMode ?? CODE_MODE) + source
    source =
      nodePreamble(['node', ...(script !== null ? [script] : []), ...program.args], script) + source
    if (cwd.virtual !== '/') source = cwdPreamble(cwd) + source
    const argv = [
      'qjs',
      '--std',
      module ? '-m' : '--script',
      '-e',
      source,
      '--',
      ...named,
      ...program.args,
    ]
    const deadline =
      ctx.timeoutSeconds !== undefined && ctx.timeoutSeconds > 0
        ? AbortSignal.timeout(Math.min(Math.ceil(ctx.timeoutSeconds * 1000), 2 ** 31 - 1))
        : undefined
    const stop = mergeSignals(ctx.signal, deadline)
    const files = RuntimeFiles.of(ctx, this.binding)
    const room = memoryRoom()
    const calls = new FunctionCalls(
      functions,
      stored,
      ctx.runtime?.catalog,
      room,
      ctx.runtime?.budget,
      ctx.runtime?.codeControl,
    )
    try {
      const exitCode = await engine.run(
        argv,
        program.stdin,
        Object.entries(ctx.env ?? {}),
        new WasiFiles(stop === undefined ? files : (files?.withSignal(stop) ?? null)),
        calls.track(output),
        calls.track(errors),
        stop,
        room,
        (request) => calls.answer(request),
      )
      return { exitCode }
    } catch (err) {
      if (ctx.signal?.aborted === true) {
        // A cancelled run's stop is no error of the program's: it ends as a
        // killed one does, saying nothing, as Monty's does.
        return { exitCode: 1 }
      }
      if (deadline?.aborted === true && ctx.timeoutSeconds !== undefined)
        throw new CommandTimeoutError(this.name, ctx.timeoutSeconds)
      throw err
    } finally {
      await calls.close()
    }
  }
}
