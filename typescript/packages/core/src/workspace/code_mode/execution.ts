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

import { currentRequest } from '../../io/web/request.ts'
import type { CodeControl } from '../../runtime/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { Terminal } from '../../shell/console/terminal.ts'
import { hasAborted, makeAbortError, sleep } from '../../utils/abort.ts'
import type { IdSource } from '../../utils/ids.ts'
import { getLogger } from '../../utils/log.ts'
import { withDecision } from '../agent/io_text.ts'
import type { ShellExecution } from '../shell_execution.ts'
import { CellOutput } from './output.ts'

const logger = getLogger('mirage.workspace.code_mode.execution')
const MAX_CELLS = 32
const DEFAULT_YIELD_MS = 10_000

export interface Observation {
  text: string
  isError?: boolean
  cellId?: string
}

/**
 * A program's handler on a line its `postExecute` policies judge: the agent
 * hears from the program only what they let through. What the program notifies
 * is printed with its output, a limit it met goes to the line's stderr, and a
 * yield hands over no output, since none has been judged. Mirrors Python's
 * `judged_control`.
 */
export function judgedControl(control: CodeControl, terminal: Terminal): CodeControl {
  return (kind, text) => {
    if (kind === 'yield') return control(kind, '0')
    if (kind === 'limit') terminal.putBack(new Uint8Array(), encodeText(`${text}\n`))
    return kind === 'notify'
  }
}

/** A running invocation with one output consumer and one transient waiter. */
class CodeCell {
  private readonly request = currentRequest()
  private execution?: ShellExecution
  private readonly output = new CellOutput()
  private written = 0
  private boundary: number | undefined
  private wake: (() => void) | undefined
  private progress: ((text: string) => void) | undefined
  waiting = true
  private terminating = false
  finished = false
  private failed = false
  private failure?: Error
  private task!: Promise<void>

  constructor(
    readonly id: string,
    readonly sessionId: string,
    private notify: ((text: string) => void) | undefined,
  ) {}

  private readonly control: CodeControl = (kind, text) => {
    if (kind === 'limit') this.output.warnings.push(text)
    else if (kind === 'notify') {
      if (this.notify) this.notify(text)
      this.progress?.(text)
      return !this.notify
    } else if (this.waiting && this.boundary === undefined && !this.terminating) {
      this.progress = undefined
      // Both interpreters report the cumulative number of bytes at the yield.
      this.boundary = Math.max(0, this.output.size + Number(text) - this.written)
      if (this.output.size >= this.boundary) this.wake?.()
    }
    return undefined
  }

  run(start: (control: CodeControl) => Promise<ShellExecution>): void {
    this.task = this.drain(start)
  }

  private async drain(start: (control: CodeControl) => Promise<ShellExecution>): Promise<void> {
    try {
      const execution = await start(this.control)
      this.execution = execution
      // On Workers an abort from a later request would resume the guest's
      // pending I/O outside its owner. Only the initiating request cancels.
      let timer: ReturnType<typeof setTimeout> | undefined
      const checkStop = (): void => {
        if (this.terminating) execution.cancel()
        else if (this.request !== null) timer = setTimeout(checkStop, 10)
      }
      try {
        checkStop()
        for await (const event of execution.events) {
          this.written += event.data.length
          this.output.append(event.data)
          if (this.boundary !== undefined && this.output.size >= this.boundary) this.wake?.()
        }
        const result = await execution.wait()
        this.failed = result.exitCode !== 0
        if (result.decision !== null) {
          this.output.append(new TextEncoder().encode(withDecision('', result.decision)))
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        await execution.close()
      }
    } catch (error) {
      if (this.terminating && error instanceof Error && error.name === 'AbortError') {
        logger.debug?.('code cell terminated')
      } else
        this.failure = error instanceof Error ? error : new Error(String(error), { cause: error })
    } finally {
      this.finished = true
      this.notify = undefined
      this.wake?.()
    }
  }

  async stop(): Promise<void> {
    const otherRequest = this.request !== null && this.request !== currentRequest()
    if (!this.finished) {
      this.terminating = true
      if (!otherRequest) this.execution?.cancel()
    }
    if (otherRequest) {
      while (!this.finished) await sleep(10)
    } else await this.task
  }

  /** Workers must wake a later request on its own timer to keep its I/O context. */
  private async poll(ms: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + ms
    for (let left = ms; !this.finished && left > 0; left = deadline - Date.now()) {
      if (this.boundary !== undefined && this.output.size >= this.boundary) return
      await sleep(Math.min(10, left), signal)
    }
  }

  async observe(
    yieldTimeMs: number | undefined,
    maxTokens: number | undefined,
    initial: boolean,
    terminate: boolean,
    signal?: AbortSignal,
    progress?: (text: string) => void,
  ): Promise<Observation> {
    this.waiting = true
    this.progress = progress
    try {
      if (hasAborted(signal)) throw makeAbortError(signal)
      if (terminate) await this.stop()
      else if (this.request !== currentRequest()) {
        await this.poll(yieldTimeMs ?? DEFAULT_YIELD_MS, signal)
      } else if (!this.finished && yieldTimeMs !== 0) {
        const timer = new AbortController()
        const ready = new Promise<void>((resolve) => {
          this.wake = resolve
          if (this.boundary !== undefined && this.output.size >= this.boundary) resolve()
        })
        const cancel = signal ? AbortSignal.any([timer.signal, signal]) : timer.signal
        try {
          await Promise.race([ready, sleep(yieldTimeMs ?? DEFAULT_YIELD_MS, cancel)])
        } finally {
          timer.abort()
        }
      }
      if (hasAborted(signal)) throw makeAbortError(signal)
      if (!this.finished || (this.boundary !== undefined && !this.terminating)) {
        const text = this.output.take(maxTokens, false, this.boundary)
        return { text: `Script running with cell ID ${this.id}\n${text}`, cellId: this.id }
      }
      if (this.failure !== undefined) throw this.failure
      const text = this.output.take(maxTokens, true)
      if (this.terminating) return { text: `Script terminated\n${text}` }
      const status = this.failed ? 'failed' : 'completed'
      return { text: initial ? text : `Script ${status}\n${text}`, isError: this.failed }
    } finally {
      this.progress = undefined
      this.waiting = false
      this.boundary = undefined
      this.wake = undefined
    }
  }
}

/** Session-scoped handles for the lifetime of their owning workspace. */
export class CodeCells {
  private readonly cells = new Map<string, CodeCell>()

  /** @internal Bind calls before a cell captures the request that owns its I/O. */
  withinRequest: <T>(answer: () => Promise<T>) => Promise<T> = (answer) => answer()

  constructor(private readonly ids: IdSource) {}

  count(sessionId: string): number {
    let count = 0
    for (const cell of this.cells.values()) if (cell.sessionId === sessionId) count++
    return count
  }

  async run(
    sessionId: string,
    start: (control: CodeControl) => Promise<ShellExecution>,
    yieldTimeMs?: number,
    maxOutputTokens?: number,
    notify?: (text: string) => void,
    signal?: AbortSignal,
    progress?: (text: string) => void,
  ): Promise<Observation> {
    if (hasAborted(signal)) throw makeAbortError(signal)
    if (this.count(sessionId) >= MAX_CELLS) {
      return { text: 'code_execute: collect or terminate an existing cell first\n', isError: true }
    }
    const cell = new CodeCell(this.ids.uuid7(), sessionId, notify)
    this.cells.set(cell.id, cell)
    cell.run(start)
    try {
      const result = await cell.observe(yieldTimeMs, maxOutputTokens, true, false, signal, progress)
      if (!result.cellId) this.cells.delete(cell.id)
      return result
    } catch (error) {
      this.cells.delete(cell.id)
      await cell.stop()
      throw error
    }
  }

  async wait(
    sessionId: string,
    cellId: string,
    yieldTimeMs?: number,
    maxTokens?: number,
    terminate = false,
    signal?: AbortSignal,
    progress?: (text: string) => void,
  ): Promise<Observation> {
    const cell = this.cells.get(cellId)
    if (cell?.sessionId !== sessionId) return { text: 'code_wait: cell not found\n', isError: true }
    if (hasAborted(signal)) throw makeAbortError(signal)
    if (cell.waiting) {
      if (terminate && !cell.finished) {
        await cell.stop()
        // A live waiter owns the final output. If it left while cancellation
        // settled, the terminator collects it instead.
        const retired = this.cells.get(cellId)
        this.cells.delete(cellId)
        if (retired && !retired.waiting) return await retired.observe(0, maxTokens, false, false)
        return { text: 'Script terminated\n' }
      }
      return { text: 'code_wait: cell already has an active waiter\n', isError: true }
    }
    try {
      const result = await cell.observe(yieldTimeMs, maxTokens, false, terminate, signal, progress)
      if (!result.cellId) this.cells.delete(cellId)
      return result
    } catch (error) {
      if (!hasAborted(signal)) this.cells.delete(cellId)
      throw error
    }
  }

  async close(sessionId?: string): Promise<void> {
    const cells = [...this.cells.values()].filter(
      (c) => sessionId === undefined || c.sessionId === sessionId,
    )
    for (const cell of cells) this.cells.delete(cell.id)
    await Promise.all(cells.map((c) => c.stop()))
  }
}
