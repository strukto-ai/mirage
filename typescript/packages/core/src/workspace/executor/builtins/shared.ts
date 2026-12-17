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

import { shellVoice } from '../../../shell/voice.ts'
import { registeredSpec, specOf } from '../../../commands/spec/builtins.ts'
import { FlagView } from '../../../commands/spec/flag_view.ts'
import { standardRequest } from '../../../commands/spec/standard.ts'
import { SHELL_SYNOPSES } from '../../../commands/spec/synopsis.ts'
import type { RedirectResult } from '../../../context/session_context.ts'
import { GlobLimitError } from '../../../errors/types.ts'
import { IOResult } from '../../../io/types.ts'
import { atOffsets } from '../../../commands/builtin/utils/operands.ts'
import { concat } from '../../../utils/bytes.ts'
import type { PolicyDenied } from '../../../policy/errors.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { decodeText, encodeText } from '../../../shell/bytes.ts'
import { TooManyMatches } from '../../../shell/errors.ts'
import { PathSpec, wordText } from '../../../types.ts'
import { resolvePath } from '../../../utils/path.ts'
import type { SessionView } from '../../../view/types.ts'
import { expandGlob } from '../../expand/globs.ts'
import { expandSubscript } from '../../expand/node.ts'
import type { SubscriptFn } from '../../expand/types.ts'
import type { Namespace } from '../../mount/namespace/namespace.ts'
import type { SessionState } from '../../session/session.ts'
import { envSnapshot } from '../../session/state.ts'
import { ExecutionNode } from '../../types.ts'
import { optionError, parseFlags } from '../command/flags.ts'
import type { ParsedCommand } from '../command/types.ts'
import { COUNT_WORD_RE, IDENTIFIER_RE } from './constants.ts'
import type { BuiltinCall } from './types.ts'

/**
 * Build the (stream, IOResult, ExecutionNode) triple builtins return.
 *
 * @param cmd - command name recorded on the ExecutionNode.
 * @param init - `out` stdout payload; `exitCode` for both results; `stderr`
 *   error text encoded onto both; `io` a prebuilt IOResult to reuse (e.g.
 *   carrying writes), whose exitCode/stderr are overwritten.
 */
export function result(
  cmd: string,
  init: {
    out?: Uint8Array | null
    exitCode?: number
    stderr?: string
    io?: IOResult
  } = {},
): RedirectResult {
  const exitCode = init.exitCode ?? 0
  const err =
    init.stderr !== undefined && init.stderr !== '' ? encodeText(init.stderr) : new Uint8Array()
  const io = init.io ?? new IOResult()
  io.exitCode = exitCode
  if (err.length > 0) io.stderr = err
  return [init.out ?? null, io, new ExecutionNode({ command: cmd, exitCode, stderr: err })]
}

/**
 * `result` for a builtin whose output and errors take turns: each error goes
 * out where it was written among the output, as bash writes both as it goes
 * (`declare -p a missing b 2>&1`). `pieces` is each piece of text in the
 * order written, true for stderr. Mirrors Python's written.
 */
export function written(
  cmd: string,
  pieces: readonly (readonly [boolean, string | Uint8Array])[],
  exitCode = 0,
): RedirectResult {
  const out: Uint8Array[] = []
  let size = 0
  const notes: [number, Uint8Array][] = []
  for (const [err, text] of pieces) {
    const data = typeof text === 'string' ? encodeText(text) : text
    if (err) notes.push([size, data])
    else {
      out.push(data)
      size += data.byteLength
    }
  }
  const body = concat(out)
  const err = concat(notes.map(([, line]) => line))
  const node = new ExecutionNode({ command: cmd, exitCode, stderr: err })
  if (body.byteLength === 0 || err.byteLength === 0) {
    return [
      body.byteLength > 0 ? body : null,
      new IOResult({ exitCode, stderr: err.byteLength > 0 ? err : null }),
      node,
    ]
  }
  const io = new IOResult({ exitCode })
  return [atOffsets(body, notes, io), io, node]
}

export function ok(cmd: string, out?: Uint8Array | null): RedirectResult {
  return result(cmd, { out: out ?? null })
}

export function fail(cmd: string, message: string, exitCode = 1): RedirectResult {
  return result(cmd, { exitCode, stderr: message })
}

/**
 * Close an operand loop: exit 1 with joined stderr when any operand failed,
 * exit 0 otherwise.
 *
 * @param cmd - command name.
 * @param errors - per-operand error messages collected so far.
 * @param io - prebuilt IOResult to reuse (e.g. carrying writes).
 */
export function finish(cmd: string, errors: string[], io?: IOResult): RedirectResult {
  const carried = io !== undefined ? { io } : {}
  if (errors.length > 0) {
    return result(cmd, { exitCode: 1, stderr: errors.join(''), ...carried })
  }
  return result(cmd, carried)
}

/**
 * Parse a builtin's words with its spec, the way getopt_long does: options
 * may follow operands until `--`, long options take their unique
 * abbreviations, and a bad one is refused in GNU's words with the `Try`
 * line. The operands keep the PathSpecs the classifier made. Mirrors
 * Python's parse_line.
 *
 * @param cmd - the builtin's name.
 * @param args - the classified words after the name.
 * @param cwd - the session working directory.
 */
export function parseLine(
  cmd: string,
  args: readonly (string | PathSpec)[],
  cwd: string,
): [ParsedCommand, FlagView, RedirectResult | null] {
  const spec = specOf(cmd)
  const parsed = parseFlags(args, spec, cmd, cwd)
  const asked = standardAnswer(cmd, args)
  if (asked !== null) return [parsed, new FlagView({}, spec), asked]
  const refused = optionError(cmd, parsed)
  if (refused !== null) {
    const [message, code] = refused
    return [parsed, new FlagView({}, spec), fail(cmd, decodeText(message), code)]
  }
  return [parsed, new FlagView(parsed.flagKwargs, spec), null]
}

/**
 * The help page or version line a builtin's words ask for, null to run it:
 * the standard option GNU's getopt loop reaches first answers, unless an
 * option error comes ahead of it, as for every other program.
 *
 * @param cmd - the builtin's name.
 * @param args - the classified words after the name.
 */
export function standardAnswer(
  cmd: string,
  args: readonly (string | PathSpec)[],
): RedirectResult | null {
  const out = standardRequest(cmd, registeredSpec(cmd, specOf(cmd)), args.map(wordText))
  return out === null ? null : result(cmd, { out })
}

/**
 * A path operand as an absolute virtual path.
 *
 * @param arg - a classified command part.
 * @param cwd - session working directory for relative operands.
 */
export function absPath(arg: string | PathSpec, cwd: string): string {
  if (arg instanceof PathSpec) return arg.virtual
  return resolvePath(arg, cwd)
}

/**
 * Coerce operands to PathSpec and expand glob patterns per mount, through the
 * dispatcher's listings.
 *
 * A pattern spec only exists for a mounted word (classification gates it), so
 * the lookup propagates on a miss; a backend that lists nothing keeps the
 * literal spec.
 *
 * @param namespace - addressing authority (mount lookup).
 * @param dispatch - op dispatcher the patterns list through.
 * @param operands - positional operands.
 */
export async function expandOperands(
  namespace: Namespace,
  dispatch: DispatchFn,
  operands: readonly (string | PathSpec)[],
): Promise<PathSpec[]> {
  const out: PathSpec[] = []
  for (const item of operands) {
    const spec = item instanceof PathSpec ? item : PathSpec.fromStrPath(item)
    if (spec.pattern !== null) {
      const mount = namespace.mountFor(spec.virtual)
      try {
        for (const item of await expandGlob(dispatch, mount, [spec], mount.vfs.walkLimit))
          out.push(item)
      } catch (err) {
        if (err instanceof GlobLimitError) throw new TooManyMatches(err.message)
        throw err
      }
      continue
    }
    out.push(spec)
  }
  return out
}

/**
 * The session view this builtin writes through.
 *
 * Every session write goes through the view the line threads; a write
 * reached without one is a wiring bug, not a mode, so it throws.
 */
export function requireView(state: SessionView | null): SessionView {
  if (state === null) {
    throw new Error(
      "builtin reached a session write without the workspace's gated " +
        'session view; thread state from the executor arm',
    )
  }
  return state
}

/** Render a policy denial in the builtin's own voice. */
export function refusal(cmd: string, err: PolicyDenied): RedirectResult {
  const encoded = encodeText(`${err.message}\n`)
  return [
    null,
    new IOResult({ exitCode: 1, stderr: encoded }),
    new ExecutionNode({ command: cmd, exitCode: 1, stderr: encoded }),
  ]
}

/**
 * The shell's own readonly refusal line, checked before the session view.
 * `declare`, `local` and `typeset` name themselves in it (`bash: declare: R:
 * readonly variable`); every other writer refuses in the assignment's voice
 * (`bash: R: readonly variable`).
 */
export function readonlyLine(cmd: string, name: string): string {
  const voice = cmd === 'declare' || cmd === 'local' || cmd === 'typeset' ? `${cmd}: ` : ''
  return `${shellVoice()}${voice}${name}: readonly variable`
}

/**
 * A builtin's refusal of a word that names no variable (`bash: read: \`1x':
 * not a valid identifier`). Mirrors Python's identifier_line.
 */
export function identifierLine(cmd: string, name: string): string {
  return `${shellVoice()}${cmd}: \`${name}': not a valid identifier`
}

/**
 * The refusal of a write to a name the session hides, in the assignment's
 * voice (`bash: SECRET: permission denied`). Mirrors Python's denied_line.
 */
export function deniedLine(name: string): string {
  return `${shellVoice()}${name}: permission denied`
}

/** Render the readonly refusal (`readonlyLine`) as the result. */
export function readonlyRefusal(cmd: string, name: string): RedirectResult {
  const encoded = encodeText(`${readonlyLine(cmd, name)}\n`)
  return [
    null,
    new IOResult({ exitCode: 1, stderr: encoded }),
    new ExecutionNode({ command: cmd, exitCode: 1, stderr: encoded }),
  ]
}

/** A count option's value (`read -n`/`-N`, `mapfile -n`/`-s` and the rest): a run of ASCII digits, else null. */
export function countOperand(text: string): number | null {
  return /^[0-9]+$/.test(text) ? parseInt(text, 10) : null
}

/** Whether the word is a shell identifier. */
export function isValidName(name: string): boolean {
  return IDENTIFIER_RE.test(name)
}

/**
 * Whether the word is an optionally signed run of digits, which is what
 * `shift`, `return` and `exit` accept as their argument.
 */
export function isCountWord(word: string): boolean {
  if (!COUNT_WORD_RE.test(word)) return false
  const value = BigInt(word.trim())
  return value >= -(2n ** 63n) && value < 2n ** 63n
}

/** A shell builtin's diagnostic in bash's voice. Mirrors Python's builtin_error. */
export function builtinError(name: string, message: string): Uint8Array {
  return encodeText(`${shellVoice()}${name}: ${message}\n`)
}

/**
 * A builtin's usage line, which bash prints after refusing one of its
 * options: the synopsis `help NAME` opens with. Mirrors Python's
 * builtin_usage.
 */
export function builtinUsage(name: string): string {
  const synopsis = SHELL_SYNOPSES[name]
  if (synopsis === undefined) throw new Error(`no synopsis: ${name}`)
  return `${name}: usage: ${synopsis}\n`
}

/**
 * The words a numeric builtin reads: a leading `--` ends its options, and
 * bash skips it before it reads the number. Mirrors Python's numeric_operands.
 */
export function numericOperands(args: readonly string[]): readonly string[] {
  return args[0] === '--' ? args.slice(1) : args
}

/** A count word's value modulo 256, the status bash keeps of it. */
export function statusOf(word: string): number {
  return Number(((BigInt(word.trim()) % 256n) + 256n) % 256n)
}

/**
 * The byte `read -d` and `mapfile -d` stop at. Bash takes the first byte of
 * the argument, not its first character (bash 5.2: `-d é` stops at 0xc3,
 * `-d $'\xff'` at the raw byte); an empty argument is NUL and no `-d` is a
 * newline. Mirrors Python's record_delimiter.
 */
export function recordDelimiter(text: string | null): number {
  if (text === null) return 10
  return encodeText(text)[0] ?? 0
}

/**
 * How the call's builtin expands a subscript it was given as text
 * (`unset 'a[$i]'`), in the call's session and frame.
 */
export function subscriptExpansion(call: BuiltinCall): SubscriptFn {
  return (text) => expandSubscript(text, call.context, call.executeFn, call.callStack)
}

/**
 * The bytes a session's environment takes of exec's argument space: each
 * `name=value` and its NUL. Mirrors Python's environment_bytes.
 */
export function environmentBytes(session: SessionState): number {
  let bytes = 0
  for (const [name, value] of Object.entries(envSnapshot(session))) {
    bytes += encodeText(`${name}=${value}`).length + 1
  }
  return bytes
}
