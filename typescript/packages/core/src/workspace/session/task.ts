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

import { type util } from 'zod'
import { callerSignal, whilePaused } from '../../context/session_context.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { PolicyDenied } from '../../policy/index.ts'
import { StreamRefusal } from '../../rs/errors.ts'
import { openStreamSync } from '../../rs/stream.ts'
import {
  ArithError,
  BadSubstitution,
  DiscardSignal,
  ExitSignal,
  ReadonlyVariableError,
  UnboundVariable,
} from '../../shell/errors.ts'
import type { FilterStream } from '../../types.ts'
import { concat } from '../../stdlib/bytes.ts'
import { systemNow } from '../../utils/clock.ts'
import type { EvaluationContext } from '../evaluation.ts'
import type { SessionState } from './session.ts'
import { getLogger } from '../../utils/log.ts'
import type { Shell, ShellTask } from '../../rs/wasm/shell.ts'
import type { ShellNode } from '../../rs/wasm/tree.ts'
import type { Item } from '../../rs/wasm/codec.ts'

const logger = getLogger('mirage.workspace.session.task')

// Microseconds in a second, the unit of the clock the shell reads.
const MICROS = 1_000_000

/**
 * What a running shell task asks the host for, on the session whose shell the
 * task holds. Mirrors Python's TaskHost.
 */
export interface TaskHost {
  readonly session: SessionState
  readonly context: EvaluationContext
  /**
   * Run a command substitution's body in the child `shell`, a copy of the
   * task's; `span` is the body's span within the node, for a backtick region
   * holding several, and `read` the words the task's shell expanded the file
   * of `$(< file)` to, glob marks kept; any but one is an ambiguous redirect.
   */
  substitute(
    shell: Shell,
    body: string,
    node: ShellNode,
    span: readonly [number, number] | null,
    read: readonly string[] | null,
  ): Promise<[Uint8Array, Uint8Array, number]>
  /** Start a process substitution in `shell` and name its pipe. */
  process(shell: Shell, node: ShellNode): Promise<string>
  /** Expand a subscript given as text, on the shell the task lent. */
  subscript(text: string): Promise<string>
  /**
   * Run the list a compound command picked, `test` when it is a test or runs
   * inside one, on the shell the task moved here, from statement `start`,
   * those before it having run on the shell and left `pending` (`$?`, and
   * `PIPESTATUS` when they set it); what it leaves joins the construct's
   * result `whole`, or only what it wrote, as a loop's test's does; `framed`
   * when the construct reads the session, so the shell is framed again after;
   * `said`
   * what the construct said since the last list, which goes out first;
   * `nodes` the statements to run in place of list `index`'s, from the first
   * to run, when the list is one the construct found inside its own (a
   * `case` arm's); `unread` what a call the list now runs had read off the
   * construct's input, which goes back to it first. Answers its status, how it
   * left, the levels of a `break` or `continue`, and whether `set -e` is ending
   * the shell.
   */
  run(
    index: number,
    test: boolean,
    whole: boolean,
    start: number,
    pending: readonly [number, readonly number[] | null] | null,
    framed: boolean,
    said: readonly (string | Uint8Array)[],
    nodes: readonly ShellNode[],
    unread: Uint8Array,
  ): Promise<[number, string, number, boolean]>
  /**
   * Whether a command the construct runs itself may run there, on the shell
   * the task lent: `name` is its name, `words` its words expanded and `node`
   * its statement, null for one of a function body the construct runs; false
   * runs the statement on the host. And whether a policy watches it: an
   * admitted command none watches lets every command of its name run unasked
   * until the host runs something.
   */
  admit(name: string, words: readonly string[], node: ShellNode | null): Promise<[boolean, boolean]>
  /**
   * The definition a call the construct runs itself runs there, on the shell
   * the task lent: `name` is the function's name, `words` the call's words
   * expanded and `node` its statement; null runs the statement on the host.
   * Whether a policy watches it: a definition none watches runs every call
   * of its name unasked until the host runs something. And the bytes
   * the session holds beside its variables as a call counts them under
   * max_env, which the shell checks the call's words against. A call in a
   * substitution the construct runs has no statement.
   */
  call(
    name: string,
    words: readonly string[],
    node: ShellNode | null,
  ): Promise<[string | null, boolean, number]>
  /**
   * The stream a pipeline stage the construct runs itself runs as there, on
   * the shell the task lent: `name` is its command's name, `words` its words
   * expanded and `node` its statement, null for one in a substitution the
   * construct runs; null runs the statement on the host. And whether a
   * policy watches the command: a stream none watches runs every stage of
   * its name and words unasked, while the environment it was handed stays,
   * until the host runs something.
   */
  stream(
    name: string,
    words: readonly string[],
    node: ShellNode | null,
  ): Promise<[FilterStream | null, boolean]>
  /**
   * Read the next line of the construct's input when all of it has arrived,
   * running nothing; null for a `read` that waits for it.
   */
  read(): Uint8Array | null
  /**
   * Land `stdout`, what the commands the construct ran itself wrote, where
   * its statements write, after what they wrote before.
   */
  land(stdout: Uint8Array): Promise<void>
}

/** The error an operation's stop throws. Mirrors Python's fault_error. */
export function faultError(fault: readonly Item[]): Error {
  const [tag] = fault
  switch (tag) {
    case 'hidden': {
      const name = fault[1] as string
      return new PolicyDenied(`${name}: permission denied`, name)
    }
    case 'readonly':
      return new ReadonlyVariableError(fault[1] as string, fault[2] as boolean)
    case 'arith': {
      const stop = fault[1] as readonly Item[]
      if (stop[0] === 'arith') {
        const error = new ArithError(stop[1] as string, stop[2] as string, stop[3] as string | null)
        error.inSubscript = stop[4] as boolean
        return error
      }
      if (stop[0] === 'readonly')
        return new ReadonlyVariableError(stop[1] as string, stop[2] as boolean)
      if (stop[0] === 'unbound') return new UnboundVariable(stop[1] as string)
      break
    }
    case 'exit':
      return new ExitSignal(fault[1] as number, fault[2] as Uint8Array, null, fault[3] as number)
    case 'discard':
      return new DiscardSignal(fault[1] as Uint8Array, fault[2] as number)
    case 'bad':
      return new BadSubstitution(fault[1] as string).within(fault[1] as string, fault[2] as boolean)
    case 'memory':
      return new MemoryExhausted()
    default:
      break
  }
  return new Error(
    `shell task stopped: ${JSON.stringify(fault, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}`,
  )
}

/**
 * How a pipeline stage's filter, the stream `kind` opened from `config`,
 * comes out over `input`, its standard input, run whole: its status and what
 * it wrote, null for the host to run the statement. The shell's own module
 * carries no stream, so the host runs the steps mirage-rs's `run_filter`
 * runs, which answers the Python binding's: a read of `-` takes the input in
 * one chunk and its end with the read after; any other request, a word on
 * stderr, more than 64 KiB written, past 64 bounded steps, or a stop before
 * the end of the input sends the stage back.
 */
function runFilter(
  kind: string,
  config: Uint8Array,
  requests: boolean,
  input: Uint8Array,
): readonly [number, Uint8Array] | null {
  const room = 64 * 1024
  // Whatever stops the stream, the stage goes to the host, which runs it as
  // it runs any statement and reports what it finds.
  const handBack = (err: unknown): null => {
    if (!(err instanceof StreamRefusal)) logger.debug?.(`filter ${kind}: ${String(err)}`)
    return null
  }
  let engine: ReturnType<typeof openStreamSync>
  try {
    engine = openStreamSync(
      kind,
      JSON.parse(new TextDecoder().decode(config)) as Record<string, util.JSONType>,
    )
  } catch (err) {
    return handBack(err)
  }
  const wrote: Uint8Array[] = []
  let size = 0
  let steps = 0
  let ended = input.byteLength === 0
  let opened: util.JSONType | null = null
  const held = (piece: Uint8Array): boolean => {
    wrote.push(piece)
    size += piece.byteLength
    return engine.takeStderr().byteLength === 0 && size <= room
  }
  const drained = (): boolean => {
    while (engine.busy()) {
      steps += 1
      if (steps > 64 || !held(engine.drain())) return false
    }
    return true
  }
  const plain = (header: Record<string, util.JSONType>, keys: readonly string[]): boolean =>
    Object.keys(header).every((key) => keys.includes(key))
  try {
    if (!requests) {
      if (!held(engine.feed(input)) || (engine.done() && !ended)) return null
      ended = true
    }
    for (;;) {
      if (!drained()) return null
      if (!requests) break
      const taken = engine.request()
      if (taken === null) break
      const [header] = taken
      let reply: Uint8Array
      if (header.op === 'close' || header.op === 'unread') {
        reply = engine.respond({}, [])
      } else if (
        header.op === 'read' &&
        header.path === '-' &&
        opened === null &&
        plain(header, ['op', 'fd', 'path', 'least'])
      ) {
        opened = header.fd ?? null
        reply = input.byteLength > 0 ? engine.respond({}, input) : engine.respond({ end: true }, [])
      } else if (
        header.op === 'read' &&
        header.path === undefined &&
        opened !== null &&
        header.fd === opened &&
        plain(header, ['op', 'fd', 'least'])
      ) {
        ended = true
        reply = engine.respond({ end: true }, [])
      } else {
        return null
      }
      if (!held(reply)) return null
    }
    if (!held(engine.finish()) || !drained()) return null
    return ended ? [engine.status(), concat(wrote)] : null
  } catch (err) {
    return handBack(err)
  } finally {
    engine.close()
  }
}

/**
 * Run a task to its end, answering what it asks. A failure of the host's
 * stops the task and throws once the shell is back with its owner; so does
 * the task's own stop. Its warnings go to `diagnostics`, in order, whether it
 * ends or stops. The session's own shell is the task's until it ends, so while
 * the host answers, whatever reads the session by its id (a policy's view, a
 * call forking it, the store's flush) reads a copy as the task left it: the
 * pause's view, or a copy of the child shell it hands on. A long list of
 * fields comes in slices, the host letting others run between them. Mirrors
 * Python's drive.
 */
export async function drive(
  task: ShellTask,
  host: TaskHost,
  diagnostics: (string | Uint8Array)[],
): Promise<Item> {
  let failure: unknown = undefined
  let failed = false
  let budget: YieldBudget | undefined
  const records = host.session.vars
  const shown = host.session.visibility
  let told = shown
  for (let ask = task.step(); ask !== null; ask = task.step()) {
    if (ask[0] === 'read') {
      task.answerRead(host.read())
      continue
    }
    if (ask[0] === 'filter') {
      // Every filter gets an answer, so the task always finishes: a stream
      // that fails even as it closes hands the statement to the host.
      let ran: readonly [number, Uint8Array] | null = null
      try {
        ran = runFilter(ask[1], ask[2], ask[3], ask[4])
      } catch (err) {
        logger.debug?.(`filter ${ask[1]}: ${String(err)}`)
      }
      task.answerFiltered(ran)
      continue
    }
    const held = records.shell
    const moved =
      ask[0] === 'subscript' ||
      ask[0] === 'run' ||
      ask[0] === 'admit' ||
      ask[0] === 'call' ||
      ask[0] === 'stream'
        ? ask[1]
        : null
    const lent = ask[0] === 'pause' || ask[0] === 'land' || moved !== null ? ask[1] : ask[1].fork()
    records.shell = lent
    const giveUp = (): void => {
      if (moved === null) task.answerFailed()
      else if (ask[0] === 'run') task.answerRan(moved, 0, 'stop', 0, false)
      // A host that failed to say stops the construct, as a failed run does,
      // with the shell back.
      else if (ask[0] === 'admit') task.answerAdmitted(moved, null)
      else if (ask[0] === 'call') task.answerCalled(moved, null, true, 0, true)
      else if (ask[0] === 'stream') task.answerStreamed(moved, null, true, true)
      else task.answerSubscript(null, moved)
    }
    let answer = giveUp
    try {
      switch (ask[0]) {
        case 'substitute': {
          try {
            const [stdout, stderr, status] = await host.substitute(
              ask[1],
              ask[2],
              ask[3],
              ask[4],
              ask[5],
            )
            // The words after it read the time it ended at
            // (`"$(sleep 1)$SECONDS"`).
            const clock = Math.trunc(systemNow() * MICROS)
            answer = () => {
              task.answerSubstituted(stdout, stderr, status, clock)
            }
          } finally {
            // The child shell ends with its substitution.
            ask[1].close()
          }
          break
        }
        case 'process': {
          const path = await host.process(ask[1], ask[2])
          answer = () => {
            task.answerPath(path, host.session.lastBgJobId)
          }
          break
        }
        case 'subscript': {
          const text = await host.subscript(ask[2])
          answer = () => {
            task.answerSubscript(text, ask[1])
          }
          break
        }
        case 'run': {
          const ran = await host.run(
            ask[2],
            ask[3],
            ask[4],
            ask[5],
            ask[6],
            ask[7],
            ask[8],
            ask[9],
            ask[10],
          )
          answer = () => {
            task.answerRan(ask[1], ...ran)
          }
          break
        }
        case 'admit': {
          const [admitted, watched] = await host.admit(ask[2], ask[3], ask[4])
          answer = () => {
            task.answerAdmitted(ask[1], admitted, watched)
          }
          break
        }
        case 'call': {
          const [source, watched, outside] = await host.call(ask[2], ask[3], ask[4])
          answer = () => {
            task.answerCalled(ask[1], source, watched, outside)
          }
          break
        }
        case 'stream': {
          const [stream, watched] = await host.stream(ask[2], ask[3], ask[4])
          const answered =
            stream === null
              ? null
              : ([
                  stream.kind,
                  // Encoded as the host's own streams open theirs.
                  new TextEncoder().encode(JSON.stringify(stream.config)),
                  stream.requests,
                ] as const)
          answer = () => {
            task.answerStreamed(ask[1], answered, watched)
          }
          break
        }
        case 'land': {
          await host.land(ask[2])
          answer = () => {
            task.answerLanded()
          }
          break
        }
        default:
          budget ??= new YieldBudget(callerSignal(host.context))
          await budget.run()
          await (whilePaused() ?? undefined)
          {
            // The clock it goes on at, whether a signal's trap waits for the
            // next statement to end, and what a profile taken on meanwhile
            // hides, which the copy lent took and the next statement takes.
            const clock = Math.trunc(systemNow() * MICROS)
            const session = host.session
            const waiting = session.pendingSignals.size > 0 && !session.signalTrapRunning
            let hidden: [string[], string[]] | null = null
            if (session.visibility !== told) {
              told = session.visibility
              hidden = session.hiddenVars()
            }
            answer = () => {
              task.answerResumed(clock, waiting, hidden)
            }
          }
      }
    } catch (err) {
      failure = err
      failed = true
      answer = giveUp
    } finally {
      records.shell = held
      if (moved === null) lent.close()
    }
    // The copies the request lent are dropped ahead of the answer, so a
    // write the task lands shares its records with none and copies nothing.
    try {
      answer()
    } catch (err) {
      failure = err
      failed = true
      task.answerFailed()
    }
  }
  const [result, said] = task.finish()
  // A profile changed while the host answered hid its names on a copy lent
  // meanwhile; the shell, back with its owner, takes them now.
  if (host.session.visibility !== shown) host.session.hideVars()
  diagnostics.push(...said)
  if (failed) throw failure
  if (result[0] !== 'ok') throw faultError(result)
  if (!task.more()) return result[1] ?? null
  const fields = [...(result[1] as readonly Item[])]
  try {
    while (task.more()) {
      budget ??= new YieldBudget(callerSignal(host.context))
      await budget.run()
      fields.push(...task.slice())
    }
  } finally {
    task.close()
  }
  return fields
}
