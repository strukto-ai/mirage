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

import { shellVoice } from '../../../../shell/voice.ts'
import type { RedirectResult } from '../../../../context/session_context.ts'
import { pinHead } from '../../../../context/session_context.ts'
import type { ByteSource } from '../../../../io/types.ts'
import type { Runtime } from '../../../../runtime/base.ts'
import type { RouteDecision } from '../../../../runtime/types.ts'
import { IOResult } from '../../../../io/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { CallStack } from '../../../../shell/call_stack.ts'
import type { JobConsole } from '../../../../shell/console/index.ts'
import { shellJoin } from '../../../../shell/join.ts'
import type { ParseScope } from '../../../../shell/parse/scope.ts'
import { singleQuote } from '../../../../utils/quote.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import type { SessionState } from '../../../session/session.ts'
import { sessionEntry } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import { aliasesOn } from '../alias/alias.ts'
import { lastOf, scanOptions } from '../getopt.ts'
import { classify, describe, programFile } from '../lookup/index.ts'
import { pathFiles } from '../lookup/classify.ts'
import { askedMachines } from '../lookup/lookup.ts'
import { NameKind, type OnPath } from '../lookup/types.ts'
import { STANDARD_PATH } from '../../../../shell/constants.ts'
import { builtinUsage, result, written } from '../shared.ts'
import { BASH_BUILTINS, KEYWORDS, SHELL_ONLY_BUILTINS } from '../../../lookup/constants.ts'
import { withoutCapture } from '../../../lookup/lookup.ts'
import type { MachineAnswer } from '../../../lookup/types.ts'
import type { BuiltinCall } from '../types.ts'
import type { ExecuteFn } from '../../../expand/types.ts'

/**
 * Run the `-v`/`-V` introspection modes.
 *
 * The exit status is 0 when no names are given, otherwise 0 if any name
 * resolved and 1 if none did (bash's `command` uses this any-found rule,
 * unlike `type`'s all-found rule). `-v` prints a program's file and any
 * other resolvable name bare (a builtin, a function); `-V` prints a
 * verbose line. Not-found names are silent under `-v` and warn on stderr
 * under `-V`. A name a machine runs is the machine's own `command` to
 * report, wherever Mirage holds no alias, function or builtin of it first.
 *
 * @param mode `"v"` or `"V"`.
 * @param rest operand words to classify.
 * @param session shell session state.
 * @param registry mount registry.
 * @param answers what the machine that runs each name answered, by name.
 * @param parser the scope a function's body is printed under.
 * @param files what PATH holds for each name (`pathFiles`); empty reads
 *   Mirage's own programs.
 */
function probe(
  mode: string,
  rest: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  answers: ReadonlyMap<string, MachineAnswer>,
  parser?: ParseScope,
  files: ReadonlyMap<string, OnPath> = new Map(),
): RedirectResult {
  const pieces: [boolean, string][] = []
  let anyFound = false
  for (const name of rest) {
    const onPath = files.get(name)
    const kind = classify(
      name,
      session,
      registry,
      onPath === undefined ? null : onPath.files.length > 0,
    )
    const answer = answers.get(name)
    if (answer !== undefined && (kind === null || kind === NameKind.FILE)) {
      if (answer.found) {
        anyFound = true
        for (const line of answer.lines) pieces.push([false, `${line}\n`])
      } else if (mode === 'V') pieces.push([true, `${shellVoice()}command: ${name}: not found\n`])
      continue
    }
    if (kind === null) {
      if (mode === 'V') pieces.push([true, `${shellVoice()}command: ${name}: not found\n`])
      continue
    }
    anyFound = true
    // `command -v` prints an alias as its definition, the one form that
    // is not just the name.
    const line =
      mode === 'V'
        ? describe(name, kind, session, parser, onPath)
        : kind === NameKind.ALIAS
          ? `alias ${name}=${singleQuote(sessionEntry(session.aliases, name) ?? '')}`
          : kind === NameKind.FILE
            ? (onPath?.files[0] ?? programFile(name))
            : name
    pieces.push([false, `${line}\n`])
  }
  // The status and the diagnostics are independent: bash prints `command:
  // nope: not found` for a missing name and still exits 0 when another name
  // resolved.
  const code = rest.length === 0 || anyFound ? 0 : 1
  return written('command', pieces, code)
}

/**
 * Run the `command` builtin (`command [-pVv] name [arg ...]`).
 *
 * Without `-v`/`-V` it runs the target ignoring any shell function of the
 * same name (bash's function bypass): the name is masked in the session
 * function table for the inner run so a shadowing function is skipped
 * while builtins and mount commands still resolve. Already expanded
 * operands are re-joined with shellJoin so they survive re-parsing as one
 * token each; the pipe stdin flows to the inner command, and it writes where
 * the statement writes (`sink`), as it runs, as `eval`'s line does: `command
 * yes | head -n1` ends once head has read its line. `-p` searches the
 * standard PATH instead of the session's, the environment's PATH left as it
 * is, and the last of `-v`/`-V` wins. `answers` holds, under `-v` or `-V`,
 * what the machine that runs each name answered, by name, and `files` what
 * PATH holds for each name (`pathFiles`), the standard PATH under `-p`,
 * which the run under `-p` takes its program from too.
 */
export async function handleCommandBuiltin(
  executeFn: ExecuteFn,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  stdin: ByteSource | null = null,
  // The caller's frames: the target runs in them, as a builtin does in
  // bash, so an `exit` in it ends the shell and a `return` the function.
  // Null runs the target as a line of its own.
  callStack: CallStack | null = null,
  parser?: ParseScope,
  answers: ReadonlyMap<string, MachineAnswer> = new Map(),
  files: ReadonlyMap<string, OnPath> = new Map(),
  sink?: JobConsole,
): Promise<RedirectResult> {
  const scan = scanOptions(args, 'pvV')
  if (scan.bad !== null) {
    const err = encodeText(
      `${shellVoice()}command: ${scan.bad}: invalid option\n${builtinUsage('command')}`,
    )
    return [
      null,
      new IOResult({ exitCode: 2, stderr: err }),
      new ExecutionNode({ command: 'command', exitCode: 2, stderr: err }),
    ]
  }
  const mode = lastOf(scan.letters, 'vV')
  const rest = scan.operands
  if (mode !== null) return probe(mode, rest, session, registry, answers, parser, files)
  if (rest.length === 0) {
    return [null, new IOResult(), new ExecutionNode({ command: 'command', exitCode: 0 })]
  }
  const head = rest[0] ?? ''
  const onPath = files.get(head)
  // `-p` searches the standard PATH for the program and leaves the
  // environment's PATH as it is: the file found runs by its path, and a name
  // it finds none for is not searched for again.
  const standard = scan.letters.includes('p') && !BASH_BUILTINS.has(head) && onPath !== undefined
  const found = onPath?.files[0]
  const words = standard && found !== undefined ? [found, ...rest.slice(1)] : rest
  const run = (): Promise<RedirectResult> =>
    pastFunctions('command', executeFn, words, session, stdin, callStack, undefined, sink)
  return standard && found === undefined ? pinHead(head, run) : run()
}

/**
 * Run `words` past a shell function or alias of their head's name. A head the
 * line would read as more than a name is single-quoted, as bash takes the word
 * as it is: one an alias would expand, so the alias table stays whole for the
 * builtin to read (`builtin alias alias`), a reserved word (`command time`) and
 * an assignment (`command X=5`). Any other head goes as typed. A shadowing function is masked in the session for the inner
 * run while builtins and mount commands still resolve. `cmd` is the builtin
 * that runs them, named on the node, and `sink` is where the inner line
 * writes as it runs. Mirrors Python's _past_functions.
 */
async function pastFunctions(
  cmd: string,
  executeFn: ExecuteFn,
  words: readonly string[],
  session: SessionState,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  routing?: RouteDecision<Runtime>,
  sink?: JobConsole,
): Promise<RedirectResult> {
  const innerName = words[0] ?? ''
  const rest = shellJoin(words.slice(1))
  const quoted =
    innerName.includes('=') ||
    KEYWORDS.has(innerName) ||
    (aliasesOn(session) && sessionEntry(session.aliases, innerName) !== undefined)
  const inner = quoted ? singleQuote(innerName) + (rest === '' ? '' : ` ${rest}`) : shellJoin(words)
  // A function never shadows the shell's own words, so one of such a name
  // stays for the builtin to read or remove (`builtin unset -f unset`); one of
  // a builtin that is also a program (`echo`, `timeout`) is masked. Function
  // bodies are never undefined, so a defined captured value means a shadowing
  // function was masked and must be restored after the run.
  const savedFn = SHELL_ONLY_BUILTINS.has(innerName) ? undefined : session.functions[innerName]
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
  if (savedFn !== undefined) delete session.functions[innerName]
  try {
    const io = await executeFn(inner, {
      sessionId: session.sessionId,
      stdin,
      ...(callStack !== null ? { callStack } : {}),
      ...(routing !== undefined ? { routingDecision: routing } : {}),
      ...(sink === undefined ? {} : { sink }),
    })
    return [io.stdout, io, new ExecutionNode({ command: cmd, exitCode: io.exitCode })]
  } finally {
    if (savedFn !== undefined) session.functions[innerName] = savedFn
  }
}

/**
 * Run the `builtin` builtin (`builtin [shell-builtin [arg ...]]`): a shell
 * builtin past a function or alias of its name, in the caller's frames as
 * `command` does, and past a runtime that captures the name (`builtin kill`,
 * under `routing`, the line's placement), and a refusal of any other word (`builtin: ls: not a shell
 * builtin`, status 1); with no word it does nothing. `--` ends its options
 * and any other one is refused with status 2. Pinned against bash 5.2 on
 * debian:stable-slim. Mirrors Python's handle_builtin.
 */
export async function handleBuiltin(
  executeFn: ExecuteFn,
  args: readonly string[],
  session: SessionState,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  routing?: RouteDecision<Runtime>,
  sink?: JobConsole,
): Promise<RedirectResult> {
  let words = args
  const first = words[0]
  if (first === '--') words = words.slice(1)
  else if (first !== undefined && first.startsWith('-') && first !== '-') {
    return result('builtin', {
      exitCode: 2,
      stderr: `${shellVoice()}builtin: ${first}: invalid option\n${builtinUsage('builtin')}`,
    })
  }
  const name = words[0]
  if (name === undefined) return result('builtin')
  if (!BASH_BUILTINS.has(name)) {
    return result('builtin', {
      exitCode: 1,
      stderr: `${shellVoice()}builtin: ${name}: not a shell builtin\n`,
    })
  }
  return pastFunctions(
    'builtin',
    executeFn,
    words,
    session,
    stdin,
    callStack,
    withoutCapture(routing, name),
    sink,
  )
}

/** The `builtin` arm. */
export async function builtinBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  return handleBuiltin(
    call.executeFn,
    [...call.argv.args],
    call.context.session,
    call.stdin,
    call.callStack,
    call.context.frame.routing,
    call.sink,
  )
}

/** The `command` arm: under `-v` or `-V` the machines that run its names are
 * asked first. */
export async function commandBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  const args = [...call.argv.args]
  const scan = scanOptions(args, 'pvV')
  const mode = scan.bad === null ? lastOf(scan.letters, 'vV') : null
  const answers =
    mode !== null
      ? await askedMachines(call, scan, `-${mode}`, false)
      : new Map<string, MachineAnswer>()
  const standard = scan.letters.includes('p')
  const files =
    mode !== null || (standard && scan.operands.length > 0)
      ? await pathFiles(
          mode !== null ? scan.operands : scan.operands.slice(0, 1),
          call.context.session,
          call.registry,
          call.dispatch,
          call.namespace.sessionLinks(call.context.session),
          standard ? { path: STANDARD_PATH } : {},
        )
      : new Map<string, OnPath>()
  return handleCommandBuiltin(
    call.executeFn,
    args,
    call.context.session,
    call.registry,
    call.stdin,
    call.callStack,
    call.parser,
    answers,
    files,
    call.sink,
  )
}
