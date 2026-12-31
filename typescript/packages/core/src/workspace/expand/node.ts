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

import type { ByteSource, IOResult } from '../../io/types.ts'
import { ShellVars } from '../../rs/session.ts'
import { CallStack } from '../../shell/call_stack.ts'
import { PLAIN_WORD, PLAIN_WORD_TYPES } from '../../shell/constants.ts'
import { parse } from '../../shell/parse/parse.ts'
import { ProgramNode, type ParsedProgram, shellNode } from '../../shell/parse/program.ts'
import { NodeType as NT, type TSNodeLike } from '../../shell/types.ts'
import type { FilterStream } from '../../types.ts'
import { markGlobs } from '../../utils/glob_walk.ts'
import { childContext, type EvaluationContext } from '../evaluation.ts'
import { recordStatus } from '../executor/statement.ts'
import type { ProcessSubLine } from '../frame.ts'
import { envLimit } from '../session/budget.ts'
import type { SessionState } from '../session/session.ts'
import { frame } from '../session/state.ts'
import { drive, type TaskHost } from '../session/task.ts'
import type { ExecuteFn } from './types.ts'
import type { Shell, ShellTask } from '../../rs/wasm/shell.ts'
import type { ShellNode } from '../../rs/wasm/tree.ts'
import type { Item } from '../../rs/wasm/codec.ts'

// `${x:=WORD}` gives the variable WORD, `${x:-WORD}` and `${x:+WORD}` are WORD
// where they use it.
const ASSIGNS: ReadonlySet<string> = new Set([':=', '='])
const STANDS_IN: ReadonlySet<string> = new Set([':-', '-', ':+', '+'])

/**
 * Run a substitution's line in a child shell.
 *
 * The line reaches the executor unwrapped, under the node that named it,
 * so the pass places its commands where they were typed rather than under
 * a subshell of their own. The child runs on a copy of the caller's frames:
 * inside a function it reads the function's `$1`, `return` ends it, and so
 * does a `break` from a loop the caller is in. `span` is the pair's span
 * within the node, for a backtick region holding several; `records` the
 * child shell's variables, the copy the expansion made where the
 * substitution stood; `limit` the most bytes its value may hold, for one that
 * goes whole into a variable (`Capture`).
 */
export async function childLine(
  context: EvaluationContext,
  executeFn: ExecuteFn,
  text: string,
  node: TSNodeLike,
  callStack: CallStack | null,
  span?: readonly [number, number] | null,
  options: NonNullable<Parameters<ProcessSubLine>[1]> & {
    records?: ShellVars
    limit?: number | null
    read?: readonly string[]
  } = {},
): Promise<IOResult> {
  const session = context.session
  return executeFn(text, {
    ...options,
    sessionId: session.sessionId,
    context,
    node,
    substitution: true,
    callStack: (callStack ?? new CallStack()).fork(true, false),
    ...(span === undefined || span === null ? {} : { span }),
  })
}

/**
 * What a word's expansion asks of the shell running it: a command
 * substitution's line and a process substitution's pipe. Mirrors Python's
 * ExpandHost.
 */
export class ExpandHost implements TaskHost {
  private readonly program: ParsedProgram | null
  readonly session: SessionState

  constructor(
    readonly context: EvaluationContext,
    readonly executeFn: ExecuteFn,
    readonly callStack: CallStack | null,
    word: TSNodeLike | null,
  ) {
    this.session = context.session
    this.program = word instanceof ProgramNode ? word.program : null
  }

  private node(node: ShellNode): TSNodeLike {
    return this.program === null ? node : this.program.wrap(node)
  }

  /**
   * The most bytes a substitution's value may hold: max_env where it goes whole
   * into a variable (`x=$(...)`, `x="a$(...)"`, `x=${y:-$(...)}`,
   * `${x:=$(...)}`), null anywhere else.
   */
  private limit(node: ShellNode): number | null {
    let above = node.parent
    for (; above !== null; above = above.parent) {
      if (above.type === NT.EXPANSION) {
        const operators = above.children.map((child) => child.type)
        if (operators.some((type) => ASSIGNS.has(type))) return envLimit()
        if (!operators.some((type) => STANDS_IN.has(type))) return null
      } else if (above.type !== NT.STRING && above.type !== NT.CONCATENATION) {
        break
      }
    }
    return above?.type === NT.VARIABLE_ASSIGNMENT ? envLimit() : null
  }

  async substitute(
    shell: Shell,
    body: string,
    node: ShellNode,
    span: readonly [number, number] | null,
    read: readonly string[] | null,
  ): Promise<[Uint8Array, Uint8Array, number]> {
    const context = this.context
    const io = await childLine(
      context,
      this.executeFn,
      body,
      this.node(node),
      this.callStack,
      span,
      {
        records: new ShellVars(shell),
        limit: this.limit(node),
        ...(read === null ? {} : { read }),
        stdin: this.input(),
        started: (process) => {
          context.frame.writers.push([null, process.record.id.pid])
        },
      },
    )
    const stdout = await io.materializeStdout()
    const stderr = await io.materializeStderr()
    // An assignment-only statement whose value ran substitutions reports the
    // last one's status as its own, and `$?` reads it in the words that
    // follow (`false; echo $(true) $?` prints 0).
    context.frame.cmdsubSeq += 1
    context.frame.cmdsubStatus = io.exitCode
    recordStatus(context.session, io.exitCode, true)
    return [stdout, stderr, io.exitCode]
  }

  subscript(text: string): Promise<string> {
    return expandSubscript(text, this.context, this.executeFn, this.callStack)
  }

  run(
    index: number,
    test: boolean,
    _whole: boolean,
    _start: number,
    _pending: readonly [number, readonly number[] | null] | null,
    _framed: boolean,
    _said: readonly (string | Uint8Array)[],
    _nodes: readonly ShellNode[],
    _unread: Uint8Array,
  ): Promise<[number, string, number, boolean]> {
    return Promise.reject(new Error(`no list ${String(index)} to run (test: ${String(test)})`))
  }

  /** No construct runs here, so no command runs inside one. */
  admit(
    _name: string,
    _words: readonly string[],
    _node: ShellNode | null,
  ): Promise<[boolean, boolean]> {
    return Promise.resolve([false, true])
  }

  /** No construct runs here, so no call runs inside one. */
  call(
    _name: string,
    _words: readonly string[],
    _node: ShellNode | null,
  ): Promise<[string | null, boolean, number]> {
    return Promise.resolve([null, true, 0])
  }

  /** No construct runs here, so no pipeline runs inside one. */
  stream(
    _name: string,
    _words: readonly string[],
    _node: ShellNode | null,
  ): Promise<[FilterStream | null, boolean]> {
    return Promise.resolve([null, true])
  }

  /** What a substitution in the word reads. */
  protected input(): ByteSource | null {
    return this.context.frame.fd0
  }

  /** No construct runs here, so none reads a line. */
  read(): Uint8Array | null {
    return null
  }

  /** No construct runs here, so nothing a construct wrote lands. */
  land(stdout: Uint8Array): Promise<void> {
    return Promise.reject(new Error(`no construct wrote ${String(stdout.byteLength)} bytes here`))
  }

  async process(shell: Shell, node: ShellNode): Promise<string> {
    const context = this.context
    const named = this.node(node)
    const processSub = context.frame.processSub
    if (processSub === null) return named.text
    // The child shell is taken where the word expands, its function's
    // locals included, so the substitution sees the shell as it stood then
    // while the command naming it goes on.
    const stdin = this.input()
    const child = childContext(context, new ShellVars(shell))
    return processSub(named, (text, options) =>
      childLine(child, this.executeFn, text, named, this.callStack, null, { stdin, ...options }),
    )
  }
}

function literal(node: TSNodeLike): string {
  let at = node
  while (at.type !== 'raw_string' && at.children[0] !== undefined) at = at.children[0]
  return at.type === 'raw_string' ? at.text.slice(1, -1) : at.text
}

/**
 * Expand one word on the session's shell, as `mode` reads it: `fields`
 * (argument words, each glob-ready with quoting as marks), `assigned` (an
 * argument bash reads as an assignment: one word, every glob character
 * under its mark), `text` (nothing splits), `assignment`, `pattern` (runs,
 * each quoted or live), `regex` or `arith` (the expression text).
 */
export async function expand(
  word: TSNodeLike,
  mode: string,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null = null,
): Promise<Item> {
  const node = shellNode(word)
  if (node === null) {
    const text = literal(word)
    if (mode === 'fields' || mode === 'assigned') return [markGlobs(text)]
    return mode === 'pattern' ? [[text, true]] : text
  }
  const session = context.session
  frame(session, callStack)
  if (mode === 'fields' && PLAIN_WORD_TYPES.has(word.type)) {
    const text = word.text
    if (PLAIN_WORD.test(text)) return [text]
  }
  const task = session.vars.shell.expand(node, mode)
  const host = new ExpandHost(context, executeFn, callStack, word)
  return drive(task, host, context.frame.diagnostics)
}

/**
 * Run an operation on the session's shell and answer what it asks. Mirrors
 * Python's run_on_shell.
 */
export function runOnShell(
  start: (shell: Shell) => ShellTask,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null = null,
): Promise<Item> {
  const session = context.session
  frame(session, callStack)
  const host = new ExpandHost(context, executeFn, callStack, null)
  return drive(start(session.vars.shell), host, context.frame.diagnostics)
}

/**
 * Expand a parsed node to the string it stands for, where nothing splits:
 * a splat reads as its elements joined (`$@` on a space, `$*` on IFS's
 * first character).
 */
export async function expandNode(
  tsNode: TSNodeLike,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null = null,
): Promise<string> {
  return (await expand(tsNode, 'text', context, executeFn, callStack)) as string
}

/**
 * An assignment's value, where nothing splits and a tilde prefix expands at
 * its start and after each unquoted `:` (`PATH=/a:~/b`).
 */
export async function expandAssignment(
  tsNode: TSNodeLike,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null = null,
): Promise<string> {
  return (await expand(tsNode, 'assignment', context, executeFn, callStack)) as string
}

/**
 * An arithmetic command's expression text: `$`-expansions substitute
 * textually, as bash expands before it evaluates, while bare names stay
 * names for the evaluator to read and assign.
 */
export async function expandArith(
  tsNode: TSNodeLike,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null,
): Promise<string> {
  return (await expand(tsNode, 'arith', context, executeFn, callStack)) as string
}

/**
 * A subscript a builtin was given as text (`unset 'a[$i]'`, `read 'm[$k]'`),
 * expanded as one typed in `${a[...]}` is: an associative key with its
 * quoting removed, an indexed one the text its arithmetic reads. One with no
 * expansion, quote or escape stays as typed.
 */
export async function expandSubscript(
  text: string,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null = null,
): Promise<string> {
  if (!/[$`'"\\]/.test(text)) return text
  const word = parse('${x[' + text + ']}')
  return (await expand(word, 'subscript', context, executeFn, callStack)) as string
}
