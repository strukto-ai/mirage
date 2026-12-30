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

import { compileSpec } from '../../commands/spec/compile.ts'
import { isProgramInvocation } from '../../context/session_context.ts'
import { MOUNT_ROOT_COMMANDS } from '../../policy/constants.ts'
import { Outcome } from '../../policy/types.ts'
import type { Runtime } from '../../runtime/base.ts'
import { EXTERNAL_COMMANDS } from '../../runtime/constants.ts'
import { LanguageRuntime } from '../../runtime/language.ts'
import { NESTED_SHELLS } from '../../shell/constants.ts'
import { isLineExecutor, isProcessExecutor } from '../../runtime/mixin.ts'
import type { RouteDecision } from '../../runtime/types.ts'
import type { NamespaceLinks } from '../../view/types.ts'
import type { CLIInstall } from '../tools/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import {
  CAPTURABLE_BUILTINS,
  EXEC_WRAPPERS,
  INTERPRETER_NAMES,
  KEYWORDS,
  MACHINE_ONLY_BUILTINS,
  MACHINE_VIEW,
  NAMESPACE_COMMANDS,
  PROGRAM_WRAPPERS,
  ROUTED_COMMANDS,
  RUNNERS,
  SHELL_NAMES,
  SHELL_ONLY_BUILTINS,
  readWrapper,
} from './constants.ts'
import { Consumer, type ExternalTarget, type FunctionTarget } from './types.ts'
import { resolvePath } from '../../utils/path.ts'
import { shellQuote } from '../../utils/quote.ts'
import { stripSlash } from '../../utils/slash.ts'
import { BinViewVFS } from '../../vfs/bin/bin.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { getLogger } from '../../utils/log.ts'
import { CycleError } from '../../utils/errors.ts'

export interface CliTarget {
  readonly kind: typeof Consumer.CLI
  readonly install: CLIInstall
}

export type CommandTarget =
  | ExternalTarget
  | FunctionTarget
  | CliTarget
  | {
      readonly kind:
        | typeof Consumer.SESSION
        | typeof Consumer.NAMESPACE
        | typeof Consumer.MOUNT
        | typeof Consumer.UNKNOWN
    }

const logger = getLogger('mirage.workspace.lookup.lookup')

/**
 * The program a path-spelled command word runs through the `/usr/bin` view
 * (`/usr/bin/python3` runs `python3`); null for a word naming no file the
 * session's view lists, a link loop included. `links`, the session's, are
 * followed to the file; null reads the word as typed. Mirrors Python's
 * `path_program`.
 */
export function pathProgram(
  word: string,
  session: SessionState,
  registry: MountRegistry,
  links: NamespaceLinks | null = null,
): string | null {
  if (!word.includes('/')) return null
  let target = resolvePath(word, session.cwd)
  if (links !== null) {
    try {
      target = links.follow(target)
    } catch (err) {
      if (!(err instanceof CycleError)) throw err
      logger.debug?.(`a link loop names no program: ${err.message}`)
      return null
    }
  }
  const mount = registry.tryMountFor(target)
  if (mount === null || !(mount.vfs instanceof BinViewVFS)) return null
  const name = stripSlash(registry.resolve(target)[1].mountPath)
  return program(name, session, registry) === null ? null : name
}

/**
 * Whether the program a command execs (timeout's, xargs's) is a nested
 * shell, which then runs as the process it was started in: `bash`, or a
 * path to it (`/bin/bash`) found through `registry` and the session's
 * `links`. Mirrors Python's `shell_program`.
 */
export function shellProgram(
  word: string,
  session: SessionState,
  registry: MountRegistry | null,
  links: NamespaceLinks | null,
): boolean {
  if (NESTED_SHELLS.has(word)) return true
  if (registry === null) return false
  return NESTED_SHELLS.has(pathProgram(word, session, registry, links) ?? '')
}

/**
 * Whether a command word is a tool a tree's root decision governs. Every
 * named command is a subject, shell builtins included: a closed tree
 * naming `cat` leaves no `echo` and no `cd`. Two kinds of word are not,
 * because neither is a name the list could hold: a path being executed
 * (its lines are each checked as they run), and the agent's own
 * function where the function is what runs, which is any name but the
 * shell's own words (cd, export), and its body's lines each pass the
 * gate themselves.
 */
export function isTool(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  asProgram?: boolean,
): boolean {
  if (name.includes('/')) return false
  return lookup(name, session, registry, undefined, asProgram) !== Consumer.FUNCTION
}

/**
 * Whether a job's one program runs past the workspace, with a pid of its own
 * there. Mirrors Python's `runs_on_machine`.
 */
export function runsOnMachine(
  registry: MountRegistry,
  words: readonly (string | null)[],
  session: SessionState,
  routing: RouteDecision<Runtime>,
): boolean {
  const runtime = programRuntime(registry, words, session, routing)
  return runtime != null && runtime.reach !== 'workspace'
}

/**
 * The runtime a command's program runs on: what the executor answers when it
 * runs the word, a wrapper's program for a wrapper Mirage runs (it execs its
 * program in place), and any program no layer of the workspace holds as one
 * a name captures. Mirrors Python's `program_runtime`.
 */
export function programRuntime(
  registry: MountRegistry,
  words: readonly (string | null)[],
  session: SessionState,
  routing: RouteDecision<Runtime>,
): Runtime | null | undefined {
  const head = programHead(registry, words, session, routing)
  if (Object.hasOwn(routing.bindings, head)) return routing.bindings[head]
  if (lookup(head, session, registry, routing) === Consumer.EXTERNAL)
    return routing.bindings[EXTERNAL_COMMANDS]
  return routing.fallback
}

/**
 * The word naming the program a command's words run: the first, or the one
 * a chain of wrappers Mirage runs comes to (`nice ./tool`), when every word
 * is known before it runs. Mirrors Python's `program_head`.
 */
export function programHead(
  registry: MountRegistry,
  words: readonly (string | null)[],
  session: SessionState,
  routing: RouteDecision<Runtime>,
): string {
  const head = words[0] ?? ''
  const args = words.slice(1).filter((word) => word !== null)
  if (args.length !== words.length - 1) return head
  return unwrapped(head, args, session, registry, routing)[0]
}

/**
 * The program a chain of wrappers Mirage runs comes to, and its words: the
 * command itself when it is no such wrapper, and a `/usr/bin` path the program
 * it names, as the plain path runs it. A machine that captures a wrapper by
 * name runs it. Mirrors Python's `_unwrapped`.
 */
function unwrapped(
  head: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime>,
): [string, readonly string[]] {
  while (runsWrapper(head, args, session, registry, routing)) {
    const [at] = readWrapper(head, args)
    if (at === null) break
    head = args[at] ?? ''
    args = args.slice(at + 1)
  }
  return [pathProgram(head, session, registry) ?? head, args]
}

/**
 * Whether a command's words are at most one `--machine`, all that a view of
 * its machines reads; any other option is the program's. Mirrors Python's
 * `picks_machine`.
 */
export function picksMachine(words: readonly string[]): boolean {
  return (
    words.length === 0 ||
    (words.length === 1 && words[0]?.startsWith('--machine=') === true) ||
    (words.length === 2 && words[0] === '--machine')
  )
}

/**
 * Whether a line's placement runs programs anywhere past the workspace: a
 * machine, or the host. Mirrors Python's `runs_programs`.
 */
export function runsPrograms(
  bindings: Readonly<Record<string, Runtime | null | undefined>>,
): boolean {
  return Object.values(bindings).some((runtime) => runtime != null && runtime.reach !== 'workspace')
}

/**
 * Whether an unscoped profile rule denies every line of this tool.
 * Mount-root refusals are judged first and can depend on glob matches.
 */
export function deniesByCommand(
  name: string,
  session: SessionState,
  registry: MountRegistry,
): boolean {
  const rules = session.commands
  if (
    MOUNT_ROOT_COMMANDS.has(name) ||
    name.includes(' ') ||
    rules == null ||
    rules.trees.length === 0 ||
    rules.unread?.has(name) === true ||
    !isTool(name, session, registry)
  )
    return false
  for (const { mount, tree } of rules.trees) {
    if (mount || tree.options.size > 0 || tree.otherOptions.length > 0 || tree.operands.size > 0)
      continue
    const node = tree.subcommands.get(name)
    if (
      node !== undefined &&
      (node.subcommands.size > 0 ||
        node.options.size > 0 ||
        node.otherOptions.length > 0 ||
        node.operands.size > 0)
    )
      continue
    if (
      (node ?? tree).decision.some(
        (leaf) => leaf.decision === Outcome.DENY && leaf.paths.length === 0,
      )
    )
      return true
  }
  return false
}

/** Whether routing explicitly refused the external runtime for `name`. */
export function runtimeRefused(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
  asProgram?: boolean,
): boolean {
  if (routing === undefined) return false
  const key = Object.hasOwn(routing.bindings, name) ? name : EXTERNAL_COMMANDS
  return (
    Object.hasOwn(routing.bindings, key) &&
    routing.bindings[key] === null &&
    lookup(name, session, registry, undefined, asProgram) === Consumer.EXTERNAL
  )
}

/**
 * Whether the runtime runs the name as a native program. A language runtime
 * that also runs processes (local) still interprets its own language's
 * names (python3), so those stay the session's builtin; any other name it
 * captures runs natively.
 */
function isNative(runtime: Runtime | null | undefined, name: string): boolean {
  if (runtime == null || !(isLineExecutor(runtime) || isProcessExecutor(runtime))) return false
  if (!(runtime instanceof LanguageRuntime)) return true
  return !(runtime.constructor as typeof LanguageRuntime).commands.includes(name)
}

/**
 * `lookup`'s answer, with `lscpu` the session's own when it picks the
 * machines it answers for. Mirrors Python's `routed_consumer`.
 */
export function routedConsumer(
  name: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime> | undefined,
): [Consumer, RouteDecision<Runtime> | undefined] {
  if (machineView(name, args, routing)) return [Consumer.SESSION, routing]
  return [lookup(name, session, registry, routing), routing]
}

function targetConsumer(target: CommandTarget): Consumer {
  return target.kind
}

export function externalTarget(
  name: string,
  bindings: Readonly<Record<string, Runtime | null | undefined>>,
): ExternalTarget {
  const key = Object.hasOwn(bindings, name) ? name : EXTERNAL_COMMANDS
  return { kind: Consumer.EXTERNAL, runtime: bindings[key] ?? null }
}

export function resolveTarget(
  name: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
): CommandTarget {
  const target = firstTarget(name, session, registry, routing)
  // A glob can spell a machine selector but classify as a path. Keep the
  // installed CLI available when the machine-view handler declines it.
  if (
    (target.kind === Consumer.EXTERNAL || target.kind === Consumer.MOUNT) &&
    machineView(name, args, routing)
  )
    return { kind: Consumer.SESSION }
  return target
}

function machineView(
  name: string,
  args: readonly string[],
  routing: RouteDecision<Runtime> | undefined,
): boolean {
  return (
    name === MACHINE_VIEW &&
    routing !== undefined &&
    !Object.hasOwn(routing.bindings, name) &&
    runsPrograms(routing.bindings) &&
    picksMachine(args)
  )
}

/**
 * The line's placement with no runtime capturing `name`, which is how
 * `builtin` runs its target: the shell's own builtin, though a runtime takes
 * the name by itself (`builtin kill`). Mirrors Python's `without_capture`.
 */
export function withoutCapture(
  routing: RouteDecision<Runtime> | undefined,
  name: string,
): RouteDecision<Runtime> | undefined {
  if (routing === undefined || !Object.hasOwn(routing.bindings, name)) return routing
  const bindings = Object.create(null) as Record<string, Runtime | null>
  for (const [key, bound] of Object.entries(routing.bindings)) {
    if (key !== name) bindings[key] = bound
  }
  return { ...routing, bindings }
}

/**
 * Whether Mirage runs a wrapper itself (`handleWrapper`): one no layer of the
 * workspace holds (a function, a CLI, a mount's command) and no machine
 * captures by name, with a program to run, or one that answers for itself
 * without one (`nice` alone prints the niceness). Mirrors Python's
 * `runs_wrapper`.
 */
export function runsWrapper(
  name: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime> | undefined,
  consumer?: Consumer,
): boolean {
  const bindings = routing?.bindings ?? registry.runtimeBindings
  if (!PROGRAM_WRAPPERS.has(name) || Object.hasOwn(bindings, name)) return false
  consumer ??= lookup(name, session, registry, routing)
  if (consumer !== Consumer.UNKNOWN && consumer !== Consumer.EXTERNAL) return false
  return RUNNERS.has(name) || readWrapper(name, args)[0] !== null
}

/**
 * Yield every layer holding the name, most-preferred first.
 *
 * The one place precedence is written down: `lookup` reads the first
 * yield and `lookupAll` reads all of them. Lazy on purpose, so the winner
 * costs exactly what it did before the split (a name an installed CLI
 * answers never reaches the mount lookup). A profile's command trees do
 * not narrow it: a word a closed tree names nothing for is found, and the
 * policy gate refuses it. `routing` is the line's placement; outside a line the static
 * bindings answer.
 */
function* layers(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
  asProgram?: boolean,
): Generator<CommandTarget> {
  let found = false
  const bindings: Readonly<Record<string, Runtime | null | undefined>> =
    routing?.bindings ?? registry.runtimeBindings
  const bound = Object.hasOwn(bindings, name) ? bindings[name] : undefined
  const native = isNative(bound, name)
  const refused = runtimeRefused(name, session, registry, routing, asProgram)
  const install = registry.tools.get(name)
  if (registry.tools.invokedName === name) {
    if (install !== null) yield { kind: Consumer.CLI, install }
    return
  }
  const body =
    install?.shellEnabled !== false && Object.hasOwn(session.functions, name)
      ? session.functions[name]
      : undefined
  // A program invocation considers a function only after all program layers.
  asProgram ??= body !== undefined && isProgramInvocation(session)
  if (body !== undefined && !asProgram && !SHELL_ONLY_BUILTINS.has(name)) {
    found = true
    yield { kind: Consumer.FUNCTION, body, site: session.functionSite(name, body) }
  }
  if (SHELL_NAMES.has(name) && (!MACHINE_ONLY_BUILTINS.has(name) || runsPrograms(bindings))) {
    found = true
    yield (native || refused) && CAPTURABLE_BUILTINS.has(name)
      ? { kind: Consumer.EXTERNAL, runtime: bound ?? null }
      : { kind: Consumer.SESSION }
  }
  if (NAMESPACE_COMMANDS.has(name)) {
    found = true
    yield { kind: Consumer.NAMESPACE }
  }
  if (body !== undefined && !asProgram && SHELL_ONLY_BUILTINS.has(name)) {
    found = true
    yield { kind: Consumer.FUNCTION, body, site: session.functionSite(name, body) }
  }
  if (install !== null) {
    found = true
    yield { kind: Consumer.CLI, install }
  }
  if ((native || refused) && !SHELL_NAMES.has(name)) {
    found = true
    yield { kind: Consumer.EXTERNAL, runtime: bound ?? null }
  }
  if (ROUTED_COMMANDS.has(name) || registry.mountForCommand(runsAs(name, registry)) !== null) {
    found = true
    yield { kind: Consumer.MOUNT }
  }
  if (body !== undefined && asProgram) {
    found = true
    yield { kind: Consumer.FUNCTION, body, site: session.functionSite(name, body) }
  }
  const fallback = Object.hasOwn(bindings, EXTERNAL_COMMANDS)
    ? bindings[EXTERNAL_COMMANDS]
    : undefined
  const fallbackNative =
    fallback !== null &&
    fallback !== undefined &&
    (isLineExecutor(fallback) || isProcessExecutor(fallback))
  if (!found && !Object.hasOwn(bindings, name) && (fallbackNative || refused)) {
    yield { kind: Consumer.EXTERNAL, runtime: fallback ?? null }
  }
}

function firstTarget(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
  asProgram?: boolean,
): CommandTarget {
  for (const target of layers(name, session, registry, routing, asProgram)) return target
  return { kind: Consumer.UNKNOWN }
}

/**
 * Route a command name to the layer that consumes it.
 *
 * Order mirrors dispatch precedence: a function shadows every name but
 * the shell's own words (cd, export), builtins shadow installed CLIs,
 * CLIs shadow mount commands, and a name nobody registers is UNKNOWN
 * (command not found). Install-time
 * collision rules keep the CLI arm honest: a CLI may not take a shell
 * builtin's or a general command's name, so the only shadowing a CLI
 * can actually exert is over a mount-specific custom command.
 *
 * The full landscape, in precedence order. The column to watch is what
 * resolves the name: session or workspace state for the named layers,
 * operand paths for mounts:
 *
 *     Consumer   Example              Resolved by          Words
 *     FUNCTION   deploy() {..}        session.functions    shell-expanded
 *     SESSION    cd, echo, export     name in SHELL_NAMES  shell-expanded
 *     NAMESPACE  ln -s, readlink      NAMESPACE_COMMANDS   shell-expanded
 *     CLI        slack message send   registry.tools        shell-expanded
 *     MOUNT      grep, cat, du        operand paths        pushdown
 *     UNKNOWN    bogus                nobody               untouched, 127
 *
 * Named process captures select EXTERNAL before mount commands.
 * EXTERNAL_COMMANDS handles names no preceding layer owns.
 *
 * This is the winner only. A name can sit in more than one layer at once
 * (a function shadowing an installed CLI); `lookupAll` reports them all,
 * which is what `type -a` prints. Reading one item off the generator is
 * what makes that sharing free: the lookups after the winner never run,
 * so dispatch pays exactly what it did when this was a chain of `if`
 * arms. `asProgram` says whether the name is invoked as a program, for a
 * reader that settled it before it waited; the caller answers otherwise.
 */
export function lookup(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
  asProgram?: boolean,
): Consumer {
  return firstTarget(name, session, registry, routing, asProgram).kind
}

/**
 * Every layer holding the name, most-preferred first.
 *
 * Empty when nothing holds it, where `lookup` says UNKNOWN. Only
 * introspection (`type -a`, `which -a`) needs this: dispatch runs the
 * winner and never asks what it shadowed. `routing` is the line's
 * placement; outside a line the static bindings answer.
 */
export function lookupAll(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
): Consumer[] {
  return Array.from(layers(name, session, registry, routing), targetConsumer)
}

/**
 * The layer a name runs from as a program, null when it is none.
 *
 * A program is what a real system ships as a file on PATH, so it has one
 * under `/usr/bin` here: every mount, namespace and CLI command, every
 * name a runtime captures by name, and each builtin a real system also
 * finds on disk (echo, test, xargs). The shell's own words (cd, export,
 * history: `SHELL_ONLY_BUILTINS`), reserved words, functions and aliases
 * have no file, and a shell word keeps none when a mount registers the
 * same name, since the builtin is what runs. Nor does a name only the
 * external fallback capture takes: it takes any word, so like bash's
 * `command_not_found_handle` it runs a name without making it a program.
 * An interpreter (python3, node) is a program only where a language
 * runtime is bound to it: without one it answers 127, as it does on a
 * system that never installed it. A function shadowing a program leaves
 * the file in place, as it does on PATH. `lscpu` is one wherever its view of
 * the machines answers it: a runtime runs programs and none takes the name
 * itself.
 */
export function program(
  name: string,
  session: SessionState,
  registry: MountRegistry,
): Consumer | null {
  if (name.includes('/') || KEYWORDS.has(name)) return null
  for (const { kind: consumer } of layers(name, session, registry)) {
    if (consumer === Consumer.FUNCTION) continue
    if (consumer === Consumer.SESSION && SHELL_ONLY_BUILTINS.has(name)) return null
    if (
      consumer === Consumer.SESSION &&
      INTERPRETER_NAMES.has(name) &&
      !(registry.runtimeBindings[name] instanceof LanguageRuntime)
    )
      return null
    if (consumer === Consumer.EXTERNAL && registry.runtimeBindings[name] === undefined) return null
    return consumer
  }
  if (name === MACHINE_VIEW && runsPrograms(registry.runtimeBindings)) return Consumer.SESSION
  return RUNNERS.has(name) ? Consumer.UNKNOWN : null
}

/**
 * Whether a builtin that execs its operand (xargs, timeout) finds it.
 *
 * GNU execs the name, so a shell word with no file on PATH (cd, export) is
 * missing there, as is a name nothing provides. A function runs too, where it
 * is what the name runs (a shell word shadows one): mirage runs the line in
 * the shell, which is how these reach it. A path is left to the run, which
 * reports on it.
 */
export function execs(name: string, session: SessionState, registry: MountRegistry): boolean {
  if (name.includes('/') || program(name, session, registry) !== null) return true
  const consumer = lookup(name, session, registry)
  return consumer === Consumer.FUNCTION || consumer === Consumer.EXTERNAL
}

/**
 * What a program's `/usr/bin` file says about it, null when the name is no
 * program.
 *
 * One line: what runs the name, and `--help` where the program's spec
 * answers it, which a mount command's and a CLI's do; a builtin's answer
 * varies (`ln --help` and `echo --help` print no help), so a builtin's
 * line names none.
 */
export function programNote(
  name: string,
  session: SessionState,
  registry: MountRegistry,
): string | null {
  const consumer = program(name, session, registry)
  if (consumer === null) return null
  const runtime = registry.runtimeBindings[name]
  if (runtime !== undefined && (consumer === Consumer.EXTERNAL || INTERPRETER_NAMES.has(name))) {
    return `${name} runs on the workspace's ${runtime.name} runtime.`
  }
  const helpLine = ` Help: ${shellQuote(name)} --help`
  if (consumer === Consumer.CLI) {
    return `${name} is a CLI registered with this workspace.${helpLine}`
  }
  const runs = runsAs(name, registry)
  const spec =
    consumer === Consumer.MOUNT ? (registry.mountForCommand(runs)?.specFor(runs) ?? null) : null
  if (
    spec !== null &&
    compileSpec(spec).options.some((option) => option.names.includes('--help'))
  ) {
    return `${name} is built into mirage.${helpLine}`
  }
  return `${name} is built into mirage.`
}

/**
 * The program a command word runs: a wrapper no mount registers (`egrep`)
 * runs the program it names, any other word itself.
 */
export function runsAs(name: string, registry: MountRegistry): string {
  const wrapped = EXEC_WRAPPERS.get(name)
  return wrapped !== undefined && registry.mountForCommand(name) === null ? wrapped[0] : name
}

/**
 * Every program name the session can run, sorted: the `/usr/bin` listing.
 *
 * The names are gathered from each layer that can hold a program and
 * kept only where `program` says the name runs as one, so the listing and
 * a lookup never disagree. A name only the external fallback capture
 * would take cannot be listed, since that capture takes any word.
 */
export function programs(session: SessionState, registry: MountRegistry): string[] {
  const names = new Set<string>([
    ...SHELL_NAMES,
    ...NAMESPACE_COMMANDS,
    ...ROUTED_COMMANDS,
    ...EXEC_WRAPPERS.keys(),
    ...RUNNERS,
    ...registry.tools.names(),
  ])
  for (const capture of Object.keys(registry.runtimeBindings)) {
    if (capture !== EXTERNAL_COMMANDS) names.add(capture)
  }
  for (const mount of registry.allMounts()) {
    for (const cmd of mount.allCommands()) names.add(cmd.name.split(' ')[0] ?? cmd.name)
  }
  return [...names]
    .filter((name) => program(name, session, registry) !== null)
    .sort(compareCodePoints)
}
