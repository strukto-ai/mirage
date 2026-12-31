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
import { currentCaller } from '../../../context/session_context.ts'
import { CommandTimeoutError } from '../../../errors/types.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { memoryBudget, memoryRoom } from '../../../io/memory.ts'
import type { StreamName } from '../../../io/types.ts'
import { materialize } from '../../../io/types.ts'
import { boundSystemClock } from '../../../utils/clock.ts'
import { TZ_VAR } from '../../../utils/constants.ts'
import type { RuntimeFiles } from '../../files.ts'
import type { OutputFn, Program, RunResult } from '../../types.ts'
import { mainFilename } from '../execution.ts'
import {
  DEFAULT_PROG,
  LIMITS,
  POOL_WORKERS,
  REMOTE_REQUEST_TIMEOUT,
  SHARED_THREAD_SECONDS,
} from './constants.ts'
import { displayError, MontyUnavailableError } from './errors.ts'
import { MontyFs } from './fs.ts'
import {
  loadMontyModule,
  sharesThread,
  type MontyModuleLike,
  type MontyPoolLike,
  type MontySessionLike,
} from './loader.ts'
import { getLogger } from '../../../utils/log.ts'
import { boundDeadline } from '../../../stdlib/asyncio.ts'

const logger = getLogger('mirage.runtime.python.monty.execution')

const INTERRUPTED = Symbol('interrupted')
const ENC = new TextEncoder()

interface RunInterruption {
  promise: Promise<typeof INTERRUPTED>
  timedOut: { value: boolean }
  // Guest calls end with the feed, whether it returns or is interrupted.
  stop: AbortController
  dispose: () => void
}

/**
 * Hard-stop one monty worker. The engine offers no cancel: feedRun
 * has no signal and session.close() waits for the in-flight turn
 * (probed live), so the only way to stop a busy guest is to kill its
 * worker process — which poisons the session (the pool discards and
 * replaces the worker) and settles the pending feedRun. The pid is
 * only readable while the session is idle, so callers capture it
 * before feeding. Python's runtime does the same reclaim: cancelling
 * a feed leaves the worker running, so its `_kill_worker` SIGKILLs it
 * on cancellation exactly like this.
 */
function killWorker(pid: number | undefined): void {
  if (pid === undefined) return
  const proc = (globalThis as { process?: { kill?: (pid: number, signal?: string) => void } })
    .process
  if (typeof proc?.kill !== 'function') return
  try {
    proc.kill(pid, 'SIGKILL')
  } catch (error) {
    logger.debug?.(`monty worker ${String(pid)} already exited`, error)
  }
}

/**
 * Stop a monty worker for as long as a `kill -STOP` holds the process running
 * it, which holds a program between its calls too. Answers what lets the
 * worker go. Mirrors Python's `hold_worker`.
 */
function holdWorker(pid: number | undefined): () => void {
  const proc = (globalThis as { process?: { kill?: (pid: number, signal?: string) => void } })
    .process
  const runner = currentCaller().process
  if (pid === undefined || typeof proc?.kill !== 'function' || runner == null)
    return () => undefined
  return runner.onHold((held) => {
    try {
      proc.kill?.(pid, held ? 'SIGSTOP' : 'SIGCONT')
    } catch (error) {
      logger.debug?.(`monty worker ${String(pid)} already exited`, error)
    }
  })
}

/**
 * The one pool of monty workers every workspace in the process runs on, so
 * an idle workspace holds no worker of its own. The first runtime that needs
 * it opens it and the last to let go closes it; `POOL_WORKERS` run at once
 * and a run past them waits. Each run still checks out with its own limits.
 * Mirrors Python's `_SharedPool`.
 */
class SharedPool {
  private users = 0
  private opened: Promise<MontyPoolLike> | null = null

  /** The pool, opened by the first caller; every acquire is released once. */
  async acquire(): Promise<MontyPoolLike> {
    this.users += 1
    const opened = (this.opened ??= SharedPool.open())
    try {
      return await opened
    } catch (err) {
      if (this.opened === opened) this.opened = null
      await this.release()
      throw err
    }
  }

  private static async open(): Promise<MontyPoolLike> {
    const module = await loadMontyModule()
    return module.Monty.create({ maxProcesses: POOL_WORKERS })
  }

  /** Let go of the pool, closing it once no runtime holds it. */
  async release(): Promise<void> {
    this.users -= 1
    const opened = this.opened
    if (this.users > 0 || opened === null) return
    this.opened = null
    let pool: MontyPoolLike
    try {
      pool = await opened
    } catch (err) {
      logger.debug?.(`monty: the pool being opened at close failed ${String(err)}`)
      return
    }
    await pool.close()
  }
}

const sharedPool = new SharedPool()

// Where a monty traceback places its error: the frame's line.
const ERROR_LINE = /, line (\d+)/

/** Why monty refuses a program, and the program's own line it names. */
export interface CompileError {
  line: number | null
  message: string
}

/**
 * Why monty would refuse a program before running any of it, or null when
 * it would run it: fed after a `raise SystemExit`, the program is parsed
 * and compiled whole on the shared pool, and the exit stops the feed
 * before the program's first line. So a syntax error, or syntax monty
 * does not support, is found, and nothing the program does at its top
 * level happens. Mirrors the Python `compile_error`.
 */
export async function compileError(code: string): Promise<CompileError | null> {
  const module = await loadMontyModule()
  const pool = await sharedPool.acquire()
  try {
    const session = await pool.checkout({ limits: LIMITS })
    try {
      await session.feedRun(`raise SystemExit\n${code}`)
    } catch (caught) {
      if (
        !(caught instanceof module.MontySyntaxError || caught instanceof module.MontyRuntimeError)
      ) {
        throw caught
      }
      const inner = (caught as { exception?: { typeName: string; message: string } }).exception
      if (inner?.typeName === 'SystemExit') return null
      // One line above the program's own: the exit's.
      const found = ERROR_LINE.exec(displayError(caught))
      return {
        line: found === null ? null : Number(found[1]) - 1,
        message: inner?.message ?? caught.message,
      }
    } finally {
      await session.close()
    }
    return null
  } finally {
    await sharedPool.release()
  }
}

/**
 * Runs on pooled monty workers: the process's shared pool, or one of its own
 * for a run nested in another, which must not queue behind its parent's
 * worker. With a `url` the workers are a remote server's, on a pool of the
 * execution's own, so no run goes out on another workspace's key.
 */
export class MontyExecution {
  private readonly name = 'monty'
  private readonly limits: typeof LIMITS & { maxMemory?: number }
  private module: MontyModuleLike | null = null
  private pool: MontyPoolLike | null = null
  private poolPromise: Promise<MontyPoolLike> | null = null
  private readonly shared: boolean

  /**
   * Args:
   *   maxMemory: the heap one run may use, in bytes; null for no cap.
   *   shared: run on the process's shared pool; a remote execution never
   *     does.
   *   url: the remote server; null for local workers.
   *   apiKey: the remote server's bearer token.
   */
  constructor(
    maxMemory: number | null = null,
    shared = false,
    private readonly url: string | null = null,
    private readonly apiKey: string | null = null,
  ) {
    this.limits = maxMemory === null ? LIMITS : { ...LIMITS, maxMemory }
    // A Durable Object can disappear while it holds the isolate's only
    // worker. Keep its pool with the runtime so other objects can still run.
    this.shared = shared && url === null && !sharesThread()
  }

  /**
   * Run one program on a pooled worker.
   *
   * @param program the source and argv to run.
   * @param ctx the run's context: working directory, environment, signal
   *   and limit.
   * @param files the run's file adapter; null outside a workspace.
   * @param output receives stdout as it is printed.
   * @param errors the same for stderr, a traceback or crash note last.
   * @param externalLookup binds host functions to this run's stop signal,
   *   beside the values the program may read by name.
   */
  async run(
    program: Program,
    ctx: Context,
    files: RuntimeFiles | null,
    output: OutputFn,
    errors: OutputFn,
    externalLookup?: (
      signal: AbortSignal,
      fs: MontyFs,
      prints: Pick<Prints, 'size' | 'write'>,
    ) => Readonly<Record<string, unknown>>,
  ): Promise<RunResult> {
    // Monty executes on its own worker process, so the event loop stays
    // live to observe the limit deadline and the kill signal; a trip
    // SIGKILLs the worker (see killWorker). Deadline -> exit 124 via
    // CommandTimeoutError, kill -> exit 1 like the local runtime. Both count
    // from before the checkout, which waits while every worker of the shared
    // pool is busy.
    const interruption = this.installInterruption(ctx.signal, ctx.timeoutSeconds)
    // A host that runs monty on its own thread fires no timer while a run
    // holds it, so the run is held to monty's own clock: the deadline it
    // runs under, or SHARED_THREAD_SECONDS if that is sooner. Past its
    // deadline it fires the deadline itself, as the timer would have.
    const shared = sharesThread()
    try {
      // A pipe's producer may need the last worker in this pool.
      let stdin: Uint8Array | null | typeof INTERRUPTED = null
      try {
        if (program.stdin !== null) {
          // The signal can interrupt a pull, but the producer's return()
          // may never settle. The race also observes a late read failure.
          stdin = await Promise.race([
            materialize(program.stdin, interruption.stop.signal),
            interruption.promise,
          ])
        }
      } catch (error) {
        if (interruption.stop.signal.aborted) return this.interrupted(interruption, ctx)
        throw error
      }
      if (stdin === INTERRUPTED) return this.interrupted(interruption, ctx)
      const due = shared ? boundDeadline() : null
      const left = due === null ? null : Math.max(due.at - performance.now(), 1) / 1000
      const binds = left !== null && left <= SHARED_THREAD_SECONDS
      // A script is Monty's own script_name, which it keeps the last part of
      // for `__file__`, under the directory a feed starts in.
      const checkout = this.checkout(
        program.scriptPath === undefined ? undefined : mainFilename(program, ctx.cwd),
        shared ? (binds ? left : SHARED_THREAD_SECONDS) : null,
        ctx.env,
      )
      let session: MontySessionLike | typeof INTERRUPTED
      try {
        session = await Promise.race([checkout, interruption.promise])
      } catch (caught) {
        const note = this.remoteNote(await this.loadModule(), caught)
        if (note === null) throw caught
        await errors(ENC.encode(note))
        return { exitCode: 1 }
      }
      if (session === INTERRUPTED) {
        // A worker that arrives after the run was stopped goes straight back.
        void checkout
          .then((late) => late.close())
          .catch((err: unknown) => {
            logger.debug?.(
              `monty: a checkout that arrived after its run stopped failed ${this.errorMessage(err)}`,
            )
          })
        return this.interrupted(interruption, ctx)
      }
      const workerPid = session.workerPid
      const letGo = holdWorker(workerPid)
      const { stop } = interruption
      const prints = new Prints(output, errors, (reason) => {
        // A guest may catch a failed notify. Stop its host calls now and
        // retire the worker before Monty can resume the next turn.
        logger.debug?.(`monty: worker ${String(workerPid)} printed past the memory room`)
        stop.abort()
        if (workerPid !== undefined) killWorker(workerPid)
        else if (session.interrupt) session.interrupt(reason)
        else throw reason
      })
      try {
        // The prints are handed on inside the race, so a deadline or a kill
        // still stops a run whose reader holds its last writes back. The
        // kill ends the worker, not a host callback still at work (a scan
        // lists directory after directory), so the file calls stop too.
        const guestFiles = files?.withSignal(stop.signal) ?? null
        const fs = new MontyFs(await this.loadModule(), ctx.env ?? {}, guestFiles)
        const run = this.feedOne(
          session,
          program,
          stdin,
          ctx,
          fs,
          prints,
          externalLookup?.(stop.signal, fs, prints) ?? {},
          binds,
        )
          .finally(() => {
            stop.abort()
          })
          .then(async (outcome): Promise<[number, string] | null> => {
            // The run ends as a program out of memory does, whatever stopping
            // its worker made of the feed, and the write its sink still holds
            // is not waited for.
            let ended = outcome
            if (prints.exhausted !== null) ended = [1, `MemoryError: ${prints.exhausted.message}\n`]
            else await prints.end()
            // What the program still held open to write lands as its exit
            // would land it; a file that cannot is the run's error.
            const lost = await fs.finish()
            if (lost.length === 0 || ended === null) return ended
            const [exitCode, note] = ended
            return [exitCode || 1, note + lost.map((line) => `${this.name}: ${line}\n`).join('')]
          })
        let winner: Awaited<typeof run> | typeof INTERRUPTED
        try {
          winner = await Promise.race([run, interruption.promise])
        } catch (err) {
          // A run whose feed or output failed still lands what it wrote, as
          // one interrupted does.
          prints.stop()
          this.lost(await fs.finish())
          throw err
        }
        if (winner === null) {
          due?.fire()
          this.lost(await fs.finish())
          return this.interrupted(interruption, ctx)
        }
        if (winner !== INTERRUPTED) {
          const [exitCode, note] = winner
          if (note !== '') await errors(ENC.encode(note))
          return { exitCode }
        }
        prints.stop()
        run.catch(() => undefined)
        killWorker(workerPid)
        // What the program wrote still lands, as a killed process's writes
        // do, once its file calls have stopped.
        stop.abort()
        this.lost(await fs.finish())
        return this.interrupted(interruption, ctx)
      } finally {
        letGo()
        await session.close()
      }
    } finally {
      interruption.dispose()
    }
  }

  /**
   * The stderr line for a remote server that refused, could not be reached or
   * was lost, or null for any other failure. Mirrors the remote clause of
   * Python's `run`.
   */
  private remoteNote(module: MontyModuleLike, caught: unknown): string | null {
    const remote = [
      module.MontyRefusedError,
      module.MontyConnectError,
      module.MontyDisconnectError,
      module.MontyShutdown,
    ]
    if (!remote.some((cls) => cls !== undefined && caught instanceof cls)) return null
    return `${this.name}: remote server: ${this.errorMessage(caught)}\n`
  }

  private errorMessage(caught: unknown): string {
    const said = caught instanceof Error ? caught.message : String(caught)
    // A gateway may echo the rejected bearer token in its status text.
    const shown = this.apiKey ? said.replaceAll(this.apiKey, '<redacted>') : said
    return shown.replace(/\r\n?|\n/g, ' ')
  }

  // How a stopped run ends: past its deadline it throws, killed it exits 1.
  private interrupted(interruption: RunInterruption, ctx: Context): RunResult {
    if (interruption.timedOut.value && ctx.timeoutSeconds !== undefined) {
      throw new CommandTimeoutError(this.name, ctx.timeoutSeconds)
    }
    return { exitCode: 1 }
  }

  private installInterruption(
    signal: AbortSignal | undefined,
    timeoutSeconds: number | undefined,
  ): RunInterruption {
    const timedOut = { value: false }
    let timer: ReturnType<typeof setTimeout> | null = null
    let removeAbort: (() => void) | null = null
    const stop = new AbortController()
    const promise = new Promise<typeof INTERRUPTED>((resolve) => {
      const interrupt = (): void => {
        stop.abort()
        resolve(INTERRUPTED)
      }
      if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
        timer = setTimeout(() => {
          timedOut.value = true
          interrupt()
        }, timeoutSeconds * 1000)
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          interrupt()
          return
        }
        const onAbort = (): void => {
          interrupt()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => {
          signal.removeEventListener('abort', onAbort)
        }
      }
    })
    return {
      promise,
      timedOut,
      stop,
      dispose: () => {
        if (timer !== null) clearTimeout(timer)
        if (removeAbort !== null) removeAbort()
      },
    }
  }

  async close(): Promise<void> {
    // A pool still being opened must be awaited before teardown, or its
    // workers outlive the runtime that asked for them. One that fails to
    // open has nothing to close; the command that asked already reported it.
    if (this.pool === null && this.poolPromise !== null) {
      try {
        this.pool = await this.poolPromise
      } catch (err) {
        logger.debug?.(`monty: the pool being opened at close failed ${this.errorMessage(err)}`)
      }
    }
    this.poolPromise = null
    if (this.pool !== null) {
      const pool = this.pool
      this.pool = null
      if (this.shared) await sharedPool.release()
      else await pool.close()
    }
  }

  private async ensurePool(): Promise<MontyPoolLike> {
    if (this.pool !== null) return this.pool
    const opening = (this.poolPromise ??= this.loadPool())
    try {
      this.pool = await opening
    } catch (err) {
      if (this.poolPromise === opening) this.poolPromise = null
      throw err
    }
    return this.pool
  }

  private async loadPool(): Promise<MontyPoolLike> {
    if (this.shared) return sharedPool.acquire()
    const module = await this.loadModule()
    if (this.url === null) return module.Monty.create()
    if (module.MontyRemote === undefined)
      throw new MontyUnavailableError("a remote monty needs @pydantic/monty's Node build")
    const key = this.apiKey
    return module.MontyRemote.create(this.url, {
      requestTimeout: REMOTE_REQUEST_TIMEOUT,
      ...(key === null ? {} : { metadata: () => ({ authorization: `Bearer ${key}` }) }),
    })
  }

  private async loadModule(): Promise<MontyModuleLike> {
    this.module ??= await loadMontyModule()
    return this.module
  }

  private async checkout(
    scriptName: string | null | undefined,
    seconds: number | null,
    env: Readonly<Record<string, string>> | undefined,
  ): Promise<MontySessionLike> {
    const pool = await this.ensurePool()
    const room = memoryRoom()
    const own = this.limits.maxMemory
    const limits =
      room === null
        ? this.limits
        : { ...this.limits, maxMemory: own === undefined ? room : Math.min(own, room) }
    return pool.checkout({
      ...(scriptName === undefined ? {} : { scriptName }),
      limits: seconds === null ? limits : { ...limits, maxFeedDurationSecs: seconds },
      assertMessageAnnotations: false,
      // A workspace's system_time and a session's TZ answer the wall clocks
      // (MontyFs).
      osPolicy:
        boundSystemClock() === null && env?.[TZ_VAR] === undefined
          ? { sleepSystemMax: Infinity }
          : { sleepSystemMax: Infinity, datetime: 'call_host' },
    })
  }

  /**
   * Each file an interrupted or failed run held open whose writes could not
   * land, for the host: nobody else hears of it.
   */
  private lost(lines: readonly string[]): void {
    for (const line of lines) {
      logger.warn?.(`${this.name}: an interrupted run's file did not land: ${line}`)
    }
  }

  /** Feed the program to a worker; its status and what to add to its stderr. */
  private async feedOne(
    session: MontySessionLike,
    program: Program,
    stdin: Uint8Array | null,
    ctx: Context,
    fs: MontyFs,
    prints: Prints,
    externalLookup: Readonly<Record<string, unknown>>,
    atDeadline: boolean,
  ): Promise<[number, string] | null> {
    const module = await this.loadModule()
    const options: Record<string, unknown> = {
      // argv[0] is the program's own name when the caller has one (a
      // CLI install's head word), else the interpreter's placeholder.
      // `??`, not `||`: "" is CPython's own argv[0] for a program piped in
      // with no operand, so an empty prog is an answer.
      inputs: { argv: [program.prog ?? DEFAULT_PROG, ...program.args], stdin },
      cwd: ctx.cwd.virtual,
      printCallback: prints.write,
      os: fs.handle,
      ...(Object.keys(externalLookup).length > 0 ? { externalLookup: { ...externalLookup } } : {}),
    }
    try {
      await session.feedRun(program.code, options)
    } catch (caught) {
      if (caught instanceof module.MontySyntaxError || caught instanceof module.MontyRuntimeError) {
        const inner = (caught as { exception?: { typeName: string; message: string } }).exception
        if (inner?.typeName === 'SystemExit') {
          return inner.message ? [1, inner.message + '\n'] : [0, '']
        }
        // Monty's own clock stopped the run at the deadline it was handed:
        // null, for the run to fire that deadline.
        if (
          atDeadline &&
          inner?.typeName === 'TimeoutError' &&
          inner.message.startsWith('feed time limit exceeded')
        ) {
          return null
        }
        return [1, displayError(caught) + '\n']
      }
      if (caught instanceof module.MontyCrashedError) {
        return [1, `${this.name}: worker ${caught.timedOut ? 'timed out' : 'crashed'}\n`]
      }
      const note = this.remoteNote(module, caught)
      if (note !== null) return [1, note]
      throw caught
    }
    return [0, '']
  }
}

/**
 * What a program prints, in the order it printed it: each write handed to
 * its stream's sink as it comes.
 *
 * Monty calls back without waiting, so a write for a sink is chained
 * behind the one before it; the first that fails stops the rest, and
 * `end` reports it. A reader that falls behind holds nothing back, so what
 * is chained counts against the memory room of the workspace the run began
 * in, as any object a command builds does: the write that passes it stops
 * the worker and drops the rest.
 */
class Prints {
  private readonly sinks: Record<StreamName, OutputFn>
  private readonly budget = memoryBudget()
  private writing: Promise<void> = Promise.resolve()
  private failure: { error: unknown } | null = null
  private stopped = false
  private held = 0
  size = 0
  /** The error to report if queued writes exceeded the memory room. */
  exhausted: MemoryExhausted | null = null

  /**
   * @param output where stdout goes.
   * @param errors where stderr goes.
   * @param exhaust stops the run when queued writes no longer fit.
   */
  constructor(
    output: OutputFn,
    errors: OutputFn,
    private readonly exhaust: (reason: MemoryExhausted) => void,
  ) {
    this.sinks = { stdout: output, stderr: errors }
  }

  readonly write = (stream: StreamName, text: string): void => {
    if (this.failure !== null || this.stopped) return
    const sink = this.sinks[stream]
    const data = ENC.encode(text)
    this.held += data.length
    if (this.budget !== null && this.held > this.budget.room()) {
      this.exhausted = new MemoryExhausted()
      this.stopped = true
      this.exhaust(this.exhausted)
      return
    }
    this.size += data.length
    this.writing = this.writing
      .then(async () => {
        if (this.failure !== null || this.stopped) return
        await sink(data)
        this.held -= data.length
      })
      .catch((error: unknown) => {
        this.failure ??= { error }
      })
  }

  /** Skip the writes still queued once the run is interrupted. */
  stop(): void {
    this.stopped = true
  }

  /** Wait until every write has been handed on. */
  async end(): Promise<void> {
    await this.writing
    if (this.failure !== null) throw this.failure.error
  }
}
