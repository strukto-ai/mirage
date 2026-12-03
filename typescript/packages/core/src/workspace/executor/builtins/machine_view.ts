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

import { renderHelp } from '../../../commands/spec/help.ts'
import { parseShellOptions, SHELL_SPECS, type ShellParse } from '../../../commands/spec/shell.ts'
import { SYNOPSES } from '../../../commands/spec/synopsis.ts'
import { type CommandSpec, UsageStyle } from '../../../commands/spec/types.ts'
import {
  currentCaller,
  getCurrentEvaluation,
  type RedirectResult,
} from '../../../context/session_context.ts'
import { WORKSPACE_MACHINE } from '../../../execution/process/constants.ts'
import type { ProcessTable } from '../../../execution/process/table.ts'
import type { MachineName, MachineResources } from '../../../execution/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { EXTERNAL_COMMANDS, WORKSPACE_PROVIDERS } from '../../../runtime/constants.ts'
import { decodeText, encodeText } from '../../../shell/bytes.ts'
import { concat } from '../../../utils/bytes.ts'
import { ExecutionNode } from '../../types.ts'
import { namesMachine } from './jobspec.ts'

/** The header of the column that says which machine a row is about. */
export const MACHINE_HEADER = 'MACHINE'

/**
 * The machines a command answers for, by id as `ps` shows them: `picked`
 * when the line named one, `workspace` when the workspace answers too, ahead
 * of them. Mirrors Python's `MachineScope`.
 */
export interface MachineScope {
  readonly ids: readonly string[]
  readonly picked: boolean
  readonly several: boolean
  readonly workspace: boolean
  /**
   * The `in_process` machines of the engines the line routes programs to,
   * which run in the workspace and answer as it does, after it.
   */
  readonly engines: readonly string[]
  /** The line named it with `--machine`, which reads a machine even asleep (`asleepIn`). */
  readonly named?: boolean
}

/**
 * Whether a process on `machine` is in a scope: a machine in it, or Mirage's
 * own, or an engine's that reaches only the workspace (`in_process`,
 * `remote`), unless the line picked another machine. Mirrors Python's
 * `in_scope`.
 */
export function inScope(scope: MachineScope, machine: string): boolean {
  if (machine === WORKSPACE_MACHINE) return scope.workspace || !scope.picked
  if (scope.ids.includes(machine)) return true
  const provider = machine.split(':', 1)[0] ?? ''
  return !scope.picked && WORKSPACE_PROVIDERS.includes(provider)
}

function reachOf(runtime: unknown): string {
  return (runtime as { reach?: string } | null | undefined)?.reach ?? 'workspace'
}

/**
 * The machine a runtime runs its programs on, by id as `ps` shows it: a host
 * program's on its `host` entry, else on the host; null for one that runs
 * none, or runs them in the workspace (`in_process`). Mirrors Python's
 * `_machine_of`.
 */
function machineOf(runtime: unknown, host: string): string | null {
  const reach = reachOf(runtime)
  if (runtime == null || (reach !== 'process' && reach !== 'remote')) return null
  const found = (runtime as { machine: MachineName | null }).machine
  if (found !== null) return WORKSPACE_PROVIDERS.includes(found.provider) ? null : found.toString()
  return reach === 'process' ? host : null
}

/**
 * The machine programs run on by default: the one taking programs no name
 * captures, else the first that captures any. Mirrors Python's
 * `_default_machine`.
 */
function defaultMachine(
  bindings: Record<string, unknown>,
  every: readonly string[],
  host: string,
): string {
  for (const runtime of [bindings[EXTERNAL_COMMANDS], ...Object.values(bindings)]) {
    const found = machineOf(runtime, host)
    if (found !== null) return found
  }
  return every[0] ?? ''
}

/**
 * The `in_process` machine of the engine programs run on by default, in
 * `defaultMachine`'s order; null when a machine of its own comes first.
 * Mirrors Python's `_default_engine`.
 */
function defaultEngine(bindings: Record<string, unknown>, host: string): string | null {
  for (const runtime of [bindings[EXTERNAL_COMMANDS], ...Object.values(bindings)]) {
    if (runtime == null) continue
    const machine = (runtime as { machine?: MachineName | null }).machine
    if (machine != null && WORKSPACE_PROVIDERS.includes(machine.provider)) return machine.toString()
    if (machineOf(runtime, host) !== null) return null
  }
  return null
}

/**
 * The machine a command is about without naming it, by id as `ps` shows it:
 * the one its line names, else the one a command Mirage runs itself prefers
 * (`Caller.preferredMachine`: the machine whose program writes its pipe, or
 * the one its folder is on); null when nothing says. Mirrors Python's
 * `_told_machine`.
 *
 * @param named the machine the line names.
 * @param every every machine in scope.
 */
function toldMachine(named: string | undefined, every: readonly string[]): string | null {
  const told = named ?? currentCaller().preferredMachine ?? null
  if (told === null) return null
  return every.find((machine) => namesMachine(machine, told)) ?? null
}

/**
 * Which machines a command answers for: the one `--machine` names; for a
 * command that reports one machine's facts (`about`), the one its line or
 * its folder says it is about (`toldMachine`); in a
 * command substitution, whose reader is a script, only
 * the default one, an engine's when programs run on it by default, the
 * workspace when there is no machine; otherwise every one. The host counts only while a runtime
 * runs programs on it. A command that also answers for the workspace passes
 * `workspace`, which is `mirage` to `--machine` as it is to `ps`. An
 * engine's `in_process` machine runs in the workspace, so it answers only
 * where the workspace does, with the workspace's own figures, never the
 * server's, and only once the line runs programs past the workspace, as the
 * views list machines only then. Null when `name` names none. Mirrors
 * Python's `machine_scope`.
 */
export function machineScope(
  processes: ProcessTable,
  name: string | null,
  workspace = false,
  about = false,
): MachineScope | null {
  const frame = getCurrentEvaluation()?.frame
  const routing = frame?.routing
  const every = [...(processes.machineNames?.() ?? [])]
  const host = processes.machine.toString()
  for (const runtime of Object.values(routing?.bindings ?? {})) {
    const shown = reachOf(runtime) === 'process' ? machineOf(runtime, host) : null
    if (shown !== null && !every.includes(shown)) every.push(shown)
  }
  const engines =
    workspace &&
    Object.values(routing?.bindings ?? {}).some((runtime) => reachOf(runtime) !== 'workspace')
      ? engineMachines()
      : []
  if (name !== null) {
    if (workspace && namesMachine(WORKSPACE_MACHINE, name))
      return { ids: [], picked: true, several: false, workspace: true, engines: [] }
    const named = every.find((machine) => namesMachine(machine, name))
    if (named !== undefined)
      return {
        ids: [named],
        picked: true,
        several: false,
        workspace: false,
        engines: [],
        named: true,
      }
    const engine = engines.find((machine) => namesMachine(machine, name))
    return engine === undefined
      ? null
      : { ids: [], picked: true, several: false, workspace: false, engines: [engine] }
  }
  const told = about ? toldMachine(routing?.machine, every) : null
  if (told !== null)
    return { ids: [told], picked: true, several: false, workspace: false, engines: [] }
  const substituted = frame?.substitution === true && routing !== undefined
  const fallback = substituted ? defaultEngine(routing.bindings, host) : null
  if (fallback !== null && engines.includes(fallback))
    return { ids: [], picked: false, several: false, workspace: false, engines: [fallback] }
  if (substituted && every.length > 1)
    return {
      ids: [defaultMachine(routing.bindings, every, host)],
      picked: false,
      several: false,
      workspace: false,
      engines: [],
    }
  const answers = workspace && !(substituted && every.length > 0)
  const inside = substituted ? [] : engines
  return {
    ids: every,
    picked: false,
    several: every.length + (answers ? 1 : 0) + inside.length > 1,
    workspace: answers,
    engines: inside,
  }
}

/**
 * The `in_process` machine of each engine the line routes programs to, by id
 * as `ps` shows it. Mirrors Python's `_engine_machines`.
 */
function engineMachines(): string[] {
  const found: string[] = []
  for (const runtime of Object.values(getCurrentEvaluation()?.frame.routing?.bindings ?? {})) {
    const machine = (runtime as { machine?: MachineName | null } | null | undefined)?.machine
    const shown =
      machine != null && WORKSPACE_PROVIDERS.includes(machine.provider) ? machine.toString() : null
    if (shown !== null && !found.includes(shown)) found.push(shown)
  }
  return found
}

/**
 * Which machines a process search looks at: those `machineScope` picks, or
 * Mirage's own alone for `mirage`, as `ps` names them. An engine's
 * `in_process` machine is looked at wherever Mirage's own is (`inScope`), and
 * alone when named. Null when `name` names none. Mirrors Python's
 * `process_scope`.
 */
export function processScope(processes: ProcessTable, name: string | null): MachineScope | null {
  if (name !== null && namesMachine(WORKSPACE_MACHINE, name))
    return { ids: [], picked: true, several: false, workspace: true, engines: [] }
  const engine =
    name === null ? undefined : engineMachines().find((machine) => namesMachine(machine, name))
  if (engine !== undefined)
    return { ids: [engine], picked: true, several: false, workspace: false, engines: [] }
  return machineScope(processes, name)
}

/**
 * Read every machine of a scope at once; one that does not answer leaves its
 * rows out and says so. Mirrors Python's `read_machines`.
 */
export async function readMachines(
  processes: ProcessTable,
  scope: MachineScope,
  name: string,
  cpu = false,
): Promise<[MachineResources[], string]> {
  const reader = processes.machineResources
  if (reader === null)
    return [[], scope.ids.map((id) => `${name}: ${id}: machine did not answer\n`).join('')]
  const answers = await Promise.allSettled(scope.ids.map((id) => reader(id, cpu)))
  const rows: MachineResources[] = []
  const errors: string[] = []
  answers.forEach((answer, at) => {
    if (answer.status === 'fulfilled') {
      rows.push(answer.value)
      return
    }
    console.debug(`${name}: ${scope.ids[at] ?? ''} not read:`, answer.reason)
    errors.push(`${name}: ${scope.ids[at] ?? ''}: machine did not answer\n`)
  })
  return [rows, errors.join('')]
}

/**
 * The machines of a scope that are asleep, each asked at once and none
 * reached; none when the line named its machine with `--machine`, which reads
 * it as it is. Mirrors Python's `asleep_in`.
 */
export async function asleepIn(
  processes: ProcessTable,
  scope: MachineScope,
): Promise<ReadonlySet<string>> {
  const ask = processes.machineAsleep
  if (scope.named === true || ask === null) return new Set()
  const found = await Promise.all(scope.ids.map((machine) => ask(machine)))
  return new Set(scope.ids.filter((_, at) => found[at] === true))
}

/**
 * What a command that read nothing of an asleep machine says: that it is
 * asleep, and the option that reads it. Mirrors Python's `asleep_note`.
 */
export function asleepNote(name: string, machine: string): string {
  const short = machine.slice(machine.lastIndexOf(':') + 1)
  return `${name}: ${machine}: asleep (${name} --machine ${short} reads it)\n`
}

/**
 * Add a later sample's diagnostics to a repeating command's result and fail
 * it: each line once, after what its stderr already holds (an output limit's
 * notice among it), so a machine that stays down is told once. Mirrors
 * Python's `tell_once`.
 */
export async function tellOnce(io: IOResult, node: ExecutionNode, errors: string): Promise<void> {
  io.exitCode = node.exitCode = 1
  const told = new Set(decodeText(node.stderr).split('\n'))
  const fresh = errors.split('\n').filter((line) => line !== '' && !told.has(line))
  if (fresh.length === 0) return
  const said = encodeText(fresh.map((line) => `${line}\n`).join(''))
  node.stderr = concat([node.stderr, said])
  io.stderr = concat([await materialize(io.stderr), said])
}

/**
 * Whether a parse of `words` stopped at a `--` that ends the options, not one
 * an option took as its value. Mirrors Python's `_ended`.
 */
function ended(spec: CommandSpec, words: readonly string[], parse: ShellParse): boolean {
  const taken = words.length - parse.operands.length
  return (
    taken > 0 &&
    words[taken - 1] === '--' &&
    parseShellOptions(spec, words.slice(0, taken - 1)).needsValue === null
  )
}

/**
 * Read a line's options wherever they stand among its operands, as getopt
 * does; every word after a `--` is an operand.
 */
export function permutedOptions(spec: CommandSpec, words: readonly string[]): ShellParse {
  let parse = parseShellOptions(spec, words)
  let read = words
  const operands: string[] = []
  while (
    parse.operands.length > 0 &&
    parse.invalid === null &&
    parse.needsValue === null &&
    parse.unexpectedValue === null &&
    !ended(spec, read, parse)
  ) {
    operands.push(parse.operands[0] ?? '')
    const rest = parse.operands.slice(1)
    if (rest.length === 0) return { ...parse, operands }
    read = rest
    const following = parseShellOptions(spec, rest)
    parse = {
      ...following,
      flags: { ...parse.flags, ...following.flags },
      given: [...parse.given, ...following.given],
    }
  }
  return { ...parse, operands: [...operands, ...parse.operands] }
}

/** A command's usage page. */
export function usagePage(name: string): string {
  const spec = SHELL_SPECS[name]
  if (spec === undefined) throw new Error(`no spec for ${name}`)
  return renderHelp(name, spec, [], UsageStyle.ARGPARSE, SYNOPSES[name])
}

/**
 * What a command says of an option it could not take, as the getopt-driven
 * tools do; empty when every option was fine. Mirrors Python's
 * `option_refusal`.
 */
export function optionRefusal(name: string, parse: ShellParse, page = true): string {
  let said: string
  if (parse.invalid !== null) {
    said = parse.invalid.startsWith('--')
      ? `${name}: unrecognized option '${parse.invalid}'\n`
      : `${name}: invalid option -- '${parse.invalid}'\n`
  } else if (parse.needsValue !== null) {
    said = parse.needsValue.startsWith('--')
      ? `${name}: option '${parse.needsValue}' requires an argument\n`
      : `${name}: option requires an argument -- '${parse.needsValue}'\n`
  } else if (parse.unexpectedValue !== null) {
    said = `${name}: option '${parse.unexpectedValue.split('=')[0] ?? ''}' doesn't allow an argument\n`
  } else {
    return ''
  }
  return said + (page ? `\n${usagePage(name)}` : '')
}

/**
 * The machine words that `picksMachine` took name, null for none. Mirrors
 * Python's `machine_named`.
 */
export function machineNamed(words: readonly string[]): string | null {
  const first = words[0]
  if (first === undefined) return null
  return words.length === 1 ? first.slice(first.indexOf('=') + 1) : (words[1] ?? null)
}

/**
 * A view's answer: its rows, and what a machine that did not answer left to
 * say. Mirrors Python's `rows_result`.
 */
export function rowsResult(
  cmdStr: string,
  lines: readonly string[],
  errors: string,
): RedirectResult {
  const code = errors === '' ? 0 : 1
  const err = errors === '' ? null : encodeText(errors)
  return [
    encodeText(lines.map((line) => `${line}\n`).join('')),
    new IOResult({ exitCode: code, stderr: err }),
    new ExecutionNode({ command: cmdStr, exitCode: code, stderr: err ?? new Uint8Array() }),
  ]
}

/**
 * A row with the machine it is about on its right, past every existing
 * column, so a reader of those columns reads the same.
 */
export function withMachine(line: string, machine: string, width = 0): string {
  return `${line.trimEnd().padEnd(width)}  ${machine}`
}
