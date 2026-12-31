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

import { workerWasm } from '#worker-wasm'
import { AsyncLineIterator } from '../../io/async_line_iterator.ts'
import type { ByteSource } from '../../io/types.ts'
import { sleep } from '../../utils/abort.ts'
import { boundSystemClock, systemNow } from '../../utils/clock.ts'
import type { Descriptor } from '../files.ts'
import type { OpenMode } from '../handles/mode.ts'
import type { OutputFn, VFSStat } from '../types.ts'
import {
  answerOverBridge,
  type BridgeCall,
  failureText,
  respond,
  serviceWorkerBridge,
} from './transport.ts'
import { capMemory, KEPT_COMPILATIONS, pagesFor, startRefusal } from './limit.ts'
import type { WasiFiles } from './files.ts'
import { getLogger } from '../../utils/log.ts'
import { abortable, makeAbortError } from '../../stdlib/asyncio.ts'

const logger = getLogger('mirage.runtime.wasm.execution')

/** One run the host hands a worker: the module and what the guest starts with. */
export interface GuestRun {
  module: WebAssembly.Module
  argv: string[]
  /** `NAME=value` entries. */
  env: string[]
  /** The run has input, which the guest reads as from a pipe. */
  piped: boolean
  /** Seconds the guest's wall clock runs ahead of the host's: the workspace's system_time. */
  offset: number
  /** The run has a host descriptor (`HOST_FD`), whose lines the host answers. */
  asks: boolean
  /**
   * The bytes the guest's side keeps for that descriptor, a line not ended
   * yet and answers not read yet together: the run's memory cap; null for
   * none.
   */
  room: number | null
  /** The page URL the service worker bridges calls at, where no memory is shared. */
  bridge?: string
}

/**
 * Answers one line a guest wrote to its host descriptor (`HOST_FD`), the
 * guest waiting on its worker for the answer.
 */
export type HostAnswer = (request: Uint8Array) => Promise<Uint8Array>

/** One blocking call the guest makes of the host. */
export interface GuestCall {
  op: 'files' | 'file' | 'stdin' | 'output' | 'sleep' | 'ask'
  method?: string
  /** The open file a `file` call is on: its core handle. */
  file?: number
  args?: unknown[]
}

export type GuestReply =
  | { kind: 'ready' }
  | { kind: 'result'; exitCode: number; trap: string | null; lost: string[] }
  | { kind: 'error'; message: string }

type Message = GuestReply | (GuestCall & BridgeCall)

/** A worker, its messages and failures going to the one run it serves. */
interface Port {
  post(message: unknown): void
  /** Hand its messages and its failure to `receive`, in place of the last run's. */
  listen(receive: (message: Message | Error) => void): void
  terminate(): void
  bridge?: string
}

/** A port over a worker, its listener swapped per run. */
function portOf(
  post: (message: unknown) => void,
  attach: (receive: (message: Message | Error) => void) => void,
  terminate: () => void,
  bridge?: string,
): Port {
  let receive: (message: Message | Error) => void = () => undefined
  attach((message) => {
    receive(message)
  })
  return {
    post,
    listen: (fn) => {
      receive = fn
    },
    terminate,
    ...(bridge !== undefined ? { bridge } : {}),
  }
}

const NO_WORKER =
  'a wasm guest runs on a worker, which this page cannot start: it needs shared memory ' +
  '(a cross-origin isolated page) or mirage’s service worker bridge'

/** Why no guest worker can start here, or null when one can. */
export async function workerUnavailable(): Promise<string | null> {
  const node = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions
    ?.node
  if (node !== undefined || typeof SharedArrayBuffer !== 'undefined') return null
  if (typeof Worker === 'undefined') return NO_WORKER
  return (await serviceWorkerBridge()) === null ? NO_WORKER : null
}

/** A worker for one guest at a time, or null where none can start: a page
 * that shares no memory and has no service worker to bridge its calls. */
async function startWorker(): Promise<Port | null> {
  const node = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions
    ?.node
  if (node !== undefined) {
    const { Worker } = await import('node:worker_threads')
    const hooks = 'node:async_hooks'
    const { AsyncLocalStorage } = (await import(/* @vite-ignore */ hooks)) as {
      AsyncLocalStorage: { bind<T>(fn: T): T }
    }
    const url = new URL(
      import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js',
      import.meta.url,
    )
    const worker = new Worker(url, {
      workerData: workerWasm('wasi'),
      execArgv: url.pathname.endsWith('.ts')
        ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning']
        : [],
    })
    const port = portOf(
      (m) => {
        worker.postMessage(m)
      },
      (receive) => {
        worker.on('message', receive)
        worker.on('error', (error: Error) => {
          receive(error)
        })
      },
      () => {
        void worker.terminate()
      },
    )
    // Node delivers messages under the context that created this worker.
    // Bind each run's listener so a reused worker enters the current trace
    // and privacy scope when it calls back into the host.
    return {
      ...port,
      listen(receive) {
        port.listen(AsyncLocalStorage.bind(receive))
      },
    }
  }
  if (typeof Worker === 'undefined') return null
  const bridge = typeof SharedArrayBuffer === 'undefined' ? await serviceWorkerBridge() : undefined
  if (bridge === null) return null
  // The worker starts from the bundle core embeds, as pyodide's does: a
  // bundler that moves this module leaves no file a relative URL finds.
  const { default: source } = await import('#wasm-worker')
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  const worker = new Worker(url, { type: 'module' })
  return portOf(
    (m) => {
      worker.postMessage(m)
    },
    (receive) => {
      worker.onmessage = (event: MessageEvent<Message>) => {
        receive(event.data)
      }
      worker.onerror = (event) => {
        receive(new Error(event.message || 'its script did not start'))
      }
    },
    () => {
      worker.terminate()
      URL.revokeObjectURL(url)
    },
    bridge,
  )
}

/** A row as it crosses to the guest: its original backend row stays here. */
function crossing(row: VFSStat | null): VFSStat | null {
  if (row === null) return null
  return Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'source')) as VFSStat
}

/** How a run ended, as its guest reports it. */
export interface GuestEnd {
  exitCode: number
  /** The trap that ended it, or null when it exited. */
  trap: string | null
  /** One line per file whose writes could not land. */
  lost: string[]
}

/**
 * The host's side of one run, wherever its guest runs: it answers each
 * call the guest makes on the run's files, input and output, hands what
 * the guest writes to the run's sinks, and lands the files the guest left
 * open.
 *
 * @param files - the files the guest sees.
 * @param stdin - the run's input, which the guest takes as it reads it.
 * @param output - receives stdout as the guest writes it.
 * @param errors - the same for stderr.
 * @param halt - ends the calls still waiting: the run's stop, or its end.
 * @param trapPrefix - the command name a failure's stderr line starts with.
 */
export class GuestHost {
  private readonly open = new Map<number, Descriptor>()
  private readonly reader: AsyncLineIterator | null

  constructor(
    private readonly files: WasiFiles,
    stdin: ByteSource | null,
    private readonly output: OutputFn,
    private readonly errors: OutputFn,
    private readonly halt: AbortSignal,
    private readonly trapPrefix: string,
    private readonly ask: HostAnswer | null = null,
  ) {
    this.reader = stdin === null ? null : new AsyncLineIterator(stdin)
  }

  /**
   * Answer one call the guest makes.
   *
   * @param call - the call.
   */
  async answer(call: GuestCall): Promise<unknown> {
    const args = call.args ?? []
    switch (call.op) {
      // The run's files stop with it, and the run's end waits for
      // a call under way, as Python's abort joins it, so a file it
      // opens is among those the end lands.
      case 'files':
        return this.filesCall(call.method ?? '', args)
      case 'file':
        return this.fileCall(call.file ?? -1, call.method ?? '', args)
      case 'stdin':
        return this.reader === null
          ? new Uint8Array()
          : abortable(this.reader.read1(args[0] as number), this.halt)
      case 'output': {
        const fd = args[0] === 2 ? 2 : 1
        const bytes = args[1] as Uint8Array
        const sink = fd === 1 ? this.output : this.errors
        try {
          await abortable(sink(bytes), this.halt)
          return true
        } catch (error) {
          if (this.halt.aborted) throw error
          // A reader that went away fails the guest's write with EPIPE.
          logger.debug?.(`${this.trapPrefix}: the reader went away: ${String(error)}`)
          return false
        }
      }
      case 'sleep':
        return sleep(args[0] as number, this.halt).then(
          () => false,
          () => true,
        )
      case 'ask':
        return this.ask === null
          ? new Uint8Array()
          : abortable(this.ask(args[0] as Uint8Array), this.halt)
    }
  }

  /**
   * The run's exit status, once a line for the trap and each file whose
   * writes were lost is said on stderr.
   *
   * @param end - how the guest ended.
   */
  async result(end: GuestEnd): Promise<number> {
    const lines = [...(end.trap === null ? [] : [end.trap]), ...end.lost]
    if (lines.length > 0)
      await this.errors(
        new TextEncoder().encode(lines.map((line) => `${this.trapPrefix}: ${line}\n`).join('')),
      )
    return end.lost.length > 0 && end.exitCode === 0 ? 1 : end.exitCode
  }

  /** Land the files the guest left open: what they wrote still lands, as a
   * killed process's writes are in its files. A landing that fails has no
   * one left to tell. */
  async land(): Promise<void> {
    for (const file of this.open.values()) {
      try {
        await file.close()
      } catch (error) {
        logger.debug?.(`${this.trapPrefix}: landing an open file failed: ${String(error)}`)
      }
    }
    this.open.clear()
  }

  private async filesCall(method: string, args: unknown[]): Promise<unknown> {
    const files = this.files
    const path = args[0] as string
    switch (method) {
      case 'stat':
        return crossing(await files.stat(path))
      case 'lstat':
        return crossing(await files.lstat(path))
      case 'statOrNull':
        return crossing(await files.statOrNull(path, args[1] === true))
      case 'open': {
        const file = await files.open(path, args[1] as OpenMode)
        this.open.set(file.fd, file)
        return { id: file.fd, opened: file.opened, inode: file.inode }
      }
      case 'unlink':
        return files.unlink(path)
      case 'mkdir':
        return files.mkdir(path)
      case 'rmdir':
        return files.rmdir(path)
      case 'rename':
        return files.rename(path, args[1] as string)
      case 'symlink':
        return files.symlink(path, args[1] as string)
      case 'walked':
        return files.walked(path, args[1] !== false)
      case 'readlink':
        return files.readlink(path)
      case 'setattr':
        return files.setattr(
          path,
          args[1] as string | null,
          args[2] as string | null,
          args[3] === true,
        )
      case 'readdir':
        return files.readdir(path)
    }
    throw new Error(`unknown files call: ${method}`)
  }

  private async fileCall(id: number, method: string, args: unknown[]): Promise<unknown> {
    const file = this.open.get(id)
    if (file === undefined) throw new Error(`no open file ${String(id)}`)
    switch (method) {
      case 'path':
        return file.path
      case 'position':
        return file.pos
      case 'size':
        return file.size()
      case 'read':
        return file.read(args[0] as number)
      case 'pread':
        return file.pread(args[0] as number, args[1] as number)
      case 'write':
        return file.write(args[0] as Uint8Array)
      case 'pwrite':
        return file.pwrite(args[0] as number, args[1] as Uint8Array)
      case 'seek':
        return file.seek(args[0] as number, args[1] as number)
      case 'truncate':
        return file.truncate(args[0] as number)
      case 'land':
        return file.land()
      case 'close':
        this.open.delete(id)
        return file.close()
      case 'fstat':
        return crossing(await file.files.fstat(file.fd))
      case 'unlinked':
        return file.files.unlinked(file.fd)
    }
    throw new Error(`unknown file call: ${method}`)
  }
}

/**
 * Compile-once, run-many WASI module, each run on a worker. Mirrors
 * Python's `WasmExecution`: the module compiles once, each request runs
 * on a worker of its own (an idle one when there is), and a stopped run
 * ends its worker, the only way to stop a guest that never calls out.
 *
 * Filesystem imports are answered here: every fd and path call the guest
 * makes lands in its `WasiFs`, whose files and open files are this run's
 * `WasiFiles` and its descriptors, so the run sees exactly what those
 * serve, only the passed environment, and no network.
 *
 * @param source - the module's bytes.
 * @param trapPrefix - the command name a wasm trap's stderr line starts with.
 */
export class WasmExecution {
  private loaded: Promise<Uint8Array> | null = null
  // The compilations kept, by the pages their memory is held to.
  private readonly compiled = new Map<number | null, Promise<WebAssembly.Module>>()
  private idle: Port[] = []
  private closed = false

  constructor(
    private readonly source: () => Promise<Uint8Array>,
    private readonly trapPrefix: string,
  ) {}

  private load(): Promise<Uint8Array> {
    this.loaded ??= this.source().catch((error: unknown) => {
      this.loaded = null
      throw error
    })
    return this.loaded
  }

  /**
   * The compiled module, its memory held to `maxMemory` bytes when one is
   * named; a load that failed is tried again on the next run.
   */
  private module(maxMemory: number | null): Promise<WebAssembly.Module> {
    const pages = maxMemory === null ? null : pagesFor(maxMemory)
    const known = this.compiled.get(pages)
    if (known !== undefined) return known
    if (this.compiled.size >= KEPT_COMPILATIONS) {
      this.compiled.delete(this.compiled.keys().next().value as number | null)
    }
    const made = this.load()
      .then((bytes) =>
        WebAssembly.compile(
          (pages === null ? bytes : capMemory(bytes, pages)) as Uint8Array<ArrayBuffer>,
        ),
      )
      .catch((error: unknown) => {
        this.compiled.delete(pages)
        throw error
      })
    this.compiled.set(pages, made)
    return made
  }

  /**
   * Run the module once and return its exit status; what it wrote went to
   * the sinks, a trap's or a lost landing's line last on `errors`. A guest
   * write waits until the sink takes it, so a reader that falls behind
   * holds the guest back, as a full pipe would. A stop ends the guest where
   * it is: the files it left open land, and the run rejects with the stop.
   *
   * @param argv - full argv, the program name included.
   * @param stdin - the run's input, which the guest takes as it reads it.
   * @param env - the environment as `[name, value]` pairs.
   * @param files - the files the guest sees.
   * @param output - receives stdout as the guest writes it.
   * @param errors - the same for stderr.
   * @param stop - ends the run.
   * @param maxMemory - the linear memory this run may grow to, in bytes.
   */
  async run(
    argv: string[],
    stdin: ByteSource | null,
    env: [string, string][],
    files: WasiFiles,
    output: OutputFn,
    errors: OutputFn,
    stop?: AbortSignal,
    maxMemory: number | null = null,
    ask: HostAnswer | null = null,
  ): Promise<number> {
    this.checkOpen()
    const refusal =
      maxMemory === null ? null : startRefusal(await abortable(this.load(), stop), maxMemory)
    if (refusal !== null) {
      const said = `${this.trapPrefix}: cannot start within max_memory (${String(maxMemory)} bytes): ${refusal}\n`
      await errors(new TextEncoder().encode(said))
      return 1
    }
    const module = await abortable(this.module(maxMemory), stop)
    const port = this.idle.pop() ?? (await this.started(stop))
    const buffers = new Set<SharedArrayBuffer>()
    const answers = new Set<Promise<void>>()
    // A call still waiting when the run ends (input that has not come)
    // ends with it.
    const ended = new AbortController()
    const halt = stop === undefined ? ended.signal : AbortSignal.any([stop, ended.signal])
    const host = new GuestHost(files, stdin, output, errors, halt, this.trapPrefix, ask)
    const state = { stopped: false }
    let fail = (error: Error): void => {
      throw error
    }
    const answer = (message: GuestCall & BridgeCall): void => {
      if (message.buffer !== undefined) buffers.add(message.buffer)
      const work = (): Promise<unknown> => host.answer(message)
      const done =
        message.buffer !== undefined
          ? respond(message.buffer, work)
          : answerOverBridge(port.bridge ?? '', message.id ?? '', work)
      const settled: Promise<void> = done
        .catch((error: unknown) => {
          // An answer that cannot reach the guest leaves it waiting forever.
          fail(error instanceof Error ? error : new Error(failureText(error)))
        })
        .finally(() => {
          answers.delete(settled)
          if (message.buffer !== undefined) buffers.delete(message.buffer)
        })
      answers.add(settled)
    }
    let end = (): void => undefined
    const result = new Promise<Extract<GuestReply, { kind: 'result' }>>((resolve, reject) => {
      fail = (error) => {
        state.stopped = true
        port.terminate()
        reject(error)
      }
      port.listen((message) => {
        if (message instanceof Error) reject(message)
        else if (message.kind === 'vfs') answer(message)
        else if (message.kind === 'result') resolve(message)
        else if (message.kind === 'error') reject(new Error(message.message))
      })
      end = () => {
        state.stopped = true
        port.terminate()
        // A call the guest waits on never sees its answer now.
        for (const buffer of buffers) {
          const cells = new Int32Array(buffer, 0, 4)
          Atomics.store(cells, 0, -1)
          Atomics.notify(cells, 0)
        }
        reject(makeAbortError(stop))
      }
    })
    if (stop?.aborted === true) end()
    else stop?.addEventListener('abort', end, { once: true })
    try {
      port.post({
        module,
        argv,
        env: env.map(([name, value]) => `${name}=${value}`),
        piped: stdin !== null,
        offset: boundSystemClock() === null ? 0 : systemNow() - Date.now() / 1000,
        asks: ask !== null,
        room: maxMemory,
        ...(port.bridge !== undefined ? { bridge: port.bridge } : {}),
      } satisfies GuestRun)
      return await host.result(await result)
    } catch (error) {
      // A worker that failed is not reused.
      state.stopped = true
      throw error
    } finally {
      stop?.removeEventListener('abort', end)
      ended.abort()
      await Promise.all(answers)
      // A stopped guest left its files open; what they wrote still lands.
      await host.land()
      if (state.stopped || this.closed) port.terminate()
      else this.idle.push(port)
    }
  }

  private checkOpen(): void {
    if (this.closed) throw new Error('WASM execution is closed')
  }

  /** A started worker, or the stop; one that starts after the stop goes. */
  private async started(stop?: AbortSignal): Promise<Port> {
    const starting = this.ready()
    try {
      return await abortable(starting, stop)
    } catch (error) {
      if (stop?.aborted === true)
        void starting.then(
          (port) => {
            port.terminate()
          },
          (failure: unknown) => {
            logger.debug?.(`${this.trapPrefix}: a stopped run's worker failed: ${String(failure)}`)
          },
        )
      throw error
    }
  }

  /** A started worker, listening; one that fails to start is let go,
   * its blob URL with it. */
  private async ready(): Promise<Port> {
    const port = await startWorker()
    if (port === null) throw new Error(NO_WORKER)
    try {
      await new Promise<void>((resolve, reject) => {
        port.listen((message) => {
          if (message instanceof Error) reject(message)
          else if (message.kind === 'ready') resolve()
        })
      })
    } catch (error) {
      port.terminate()
      throw error
    }
    return port
  }

  /** Let the idle workers go. */
  close(): Promise<void> {
    this.closed = true
    for (const port of this.idle) port.terminate()
    this.idle = []
    return Promise.resolve()
  }
}
