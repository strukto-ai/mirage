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

import type { ZodObject, ZodRawShape } from 'zod'
import { type Accessor, NOOPAccessor } from '../../accessor/base.ts'
import { HOST, IN_PROCESS, SCRIPT_MACHINES } from '../../runtime/constants.ts'
import { type ScriptSource } from '../../runtime/types.ts'
import type { Limit, PathSpec } from '../../types.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { CommandFnResult, Context } from '../config.ts'
import { argumentDest, compileSpec } from '../spec/compile.ts'
import type { OpenAPISource } from '../../core/openapi/types.ts'
import type { MCPSource } from './mcp/types.ts'
import type { Argument } from '../spec/types.ts'
import { CommandSpec, type CommandSpecInit, type FlagValue, type WordKind } from '../spec/types.ts'

/** A leaf callback: the install's accessor, the operands and the `Context` a command gets. */
export type CLIVerbFn<A extends Accessor = Accessor> = (
  accessor: A,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
) => Promise<CommandFnResult> | CommandFnResult

/** The accessor a CLI that reaches no service keeps, one `NOOPAccessor` per install. */
export const noopAccessor = (config: unknown): Accessor => new NOOPAccessor(config)

/** A CLI where leading help flags dispatch to the help command with its topics. */
export class HelpCommandRoot extends CommandSpec {
  constructor(init: CommandSpecInit = {}) {
    super(init)
    Object.freeze(this)
  }
}

/**
 * A CLI whose first subcommand handles options supplied at the root.
 *
 * The first subcommand takes the line only when it opens with an option and
 * one of its words names a trigger, `--name`, `--name=...` or the bare `-n` of
 * its first letter: ast-grep runs `run` so for a pattern or a kind, and
 * answers any other line at the root.
 */
export class DefaultCommandRoot extends CommandSpec {
  /** The option names, without dashes, that select the first subcommand. */
  readonly triggers: readonly string[]

  constructor(init: CommandSpecInit & { triggers?: readonly string[] } = {}) {
    super(init)
    this.triggers = Object.freeze([...(init.triggers ?? [])])
    Object.freeze(this)
  }
}

export interface GroupedCommandInit extends CommandSpecInit {
  requiredGroup?: readonly string[]
  groups?: readonly (readonly string[])[]
  emptyOperands?: readonly string[]
}

/**
 * A clap node with argument groups. One of the required group's options must
 * be typed, and clap's usage lines name them together as `<--a <A>|--b <B>>`.
 * The other groups are the ones clap's derive makes of each flattened struct:
 * clap names one in the usage line of a refused `--flag=value` once a member
 * has been typed, in place of its members. Mirrors Python's `GroupedCommand`.
 */
export class GroupedCommand extends CommandSpec {
  /** The group's options, by canonical spelling, in the order clap names them. */
  readonly requiredGroup: readonly string[]
  /** The other groups, each its members (option spellings and operand names) in clap's order. */
  readonly groups: readonly (readonly string[])[]
  /** Operands clap lets take no value (`num_args(0..)`), whose usage slot stays square once typed. */
  readonly emptyOperands: readonly string[]

  constructor(init: GroupedCommandInit = {}) {
    super(init)
    this.requiredGroup = Object.freeze([...(init.requiredGroup ?? [])])
    this.groups = Object.freeze((init.groups ?? []).map((group) => Object.freeze([...group])))
    this.emptyOperands = Object.freeze([...(init.emptyOperands ?? [])])
    if (new.target === GroupedCommand) Object.freeze(this)
  }
}

/**
 * A clap tree root whose verb may be left out, as himalaya's: its usage lines
 * name `[COMMAND]` where clap's other roots say `<COMMAND>`, and a bare line
 * prints its help on stdout and exits 0 where another clap root refuses it on
 * stderr with exit 2. Mirrors Python's `OptionalCommandRoot`.
 */
export class OptionalCommandRoot extends GroupedCommand {
  constructor(init: GroupedCommandInit = {}) {
    super(init)
    Object.freeze(this)
  }
}

/** How a flag-mode option's text becomes a JSON value. */
export type FlagKind = 'str' | 'int' | 'float' | 'bool' | 'json'

/**
 * One option of a flag-mode leaf and the property of the argument object it
 * sets: `negation` is a boolean's `--no-` spelling, which sets it false, and
 * `required` marks a boolean that must be given one way or the other (the
 * parser checks every other required option itself). Mirrors Python's
 * `FlagInput`.
 */
export interface FlagInput {
  readonly option: string
  readonly key: string
  readonly kind: FlagKind
  readonly many: boolean
  readonly negation: string | null
  readonly required: boolean
}

/** Execution and policy for one canonical command path. */
export class CLIHandler {
  readonly fn: CLIVerbFn | null
  readonly write: boolean
  readonly limit: Limit | null
  /** Options, by canonical spelling, that make a read-only leaf a writer on the line that carries them. */
  readonly writeWhen: readonly string[]

  constructor(
    init: {
      // `never` accepts a leaf typed for any accessor.
      fn?: CLIVerbFn<never> | null
      write?: boolean
      limit?: Limit | null
      writeWhen?: readonly string[]
    } = {},
  ) {
    this.fn = (init.fn ?? null) as CLIVerbFn | null
    this.write = init.write ?? false
    this.limit = init.limit ?? null
    this.writeWhen = init.writeWhen ?? []
    Object.freeze(this)
  }

  /**
   * Whether this invocation may mutate state, given the options the line
   * carries by canonical spelling (`leafOptions`).
   */
  writes(options: readonly string[]): boolean {
    return this.write || this.writeWhen.some((option) => options.includes(option))
  }
}

/**
 * The fields a `CLI` is built from. A `CLI` is one too, so a copy with a
 * field changed spreads it as this.
 */
export interface CLIInit {
  spec: CommandSpec
  handlers?: Readonly<Record<string, CLIHandler>>
  vfsOnly?: boolean
  configModel?: CLI['configModel']
  /** Builds the install's accessor once per install; a `NOOPAccessor` by default. */
  accessor?: CLI['accessor']
  script?: ScriptSource | null
  machine?: string
  runtime?: string | null
  mcp?: MCPSource | null
  openapi?: OpenAPISource | null
  flat?: boolean
}

/** Bind the shared command grammar to handlers and account configuration. */
export class CLI {
  readonly spec: CommandSpec
  readonly handlers: Readonly<Record<string, CLIHandler>>

  /** Configured handlers access files through the dispatcher exclusively. */
  readonly vfsOnly: boolean
  readonly configModel:
    | ZodObject<ZodRawShape>
    | ((input: Record<string, unknown>) => unknown)
    | null
  /** Builds an install's accessor from its validated config. */
  readonly accessor: (config: unknown) => Accessor
  readonly script: ScriptSource | null
  /** The machine it runs on: `in_process`, or for a script also `host`. */
  readonly machine: string
  /** The runtime that runs the script on that machine; null for the first that speaks its language. */
  readonly runtime: string | null
  /** The MCP tool list the tree was built from, so a snapshot rebuilds it without the server. */
  readonly mcp: MCPSource | null
  /** The operations the tree was built from, so a snapshot rebuilds it without the spec. */
  readonly openapi: OpenAPISource | null
  /**
   * Install each subcommand as a command of its own rather than under one
   * head word; the install's name then names the entry, not a command.
   */
  readonly flat: boolean

  constructor(init: CLIInit) {
    this.spec = init.spec
    this.script = init.script ?? null
    this.machine = init.machine ?? IN_PROCESS
    this.runtime = init.runtime ?? null
    this.mcp = init.mcp ?? null
    this.openapi = init.openapi ?? null
    this.vfsOnly = init.vfsOnly ?? false
    this.flat = init.flat ?? false
    this.configModel = init.configModel ?? null
    this.accessor = init.accessor ?? noopAccessor
    const handlers = { ...init.handlers }
    if (this.script !== null) {
      handlers[''] ??= new CLIHandler()
      if (this.spec.arguments.length === 0) {
        const spec: CommandSpecInit = this.spec
        this.spec = new CommandSpec({ ...spec, addHelp: false })
      }
    }
    this.handlers = Object.freeze(handlers)
    validateCli(this)
    Object.freeze(this)
  }
}

/**
 * Why a CLI cannot run where it is placed; null when it can. A handler or
 * MCP CLI runs in Mirage's own process. A script runs on a machine whose
 * runtime Mirage hands it to, under the rules a `machines:` entry of that
 * provider follows. Mirrors Python's `placement_error`.
 */
export function placementError(
  machine: string,
  runtime: string | null,
  script: boolean,
): string | null {
  if (!script) {
    if (machine !== IN_PROCESS) return `runs on ${IN_PROCESS} only, not '${machine}'`
    if (runtime !== null) return 'runtime names what runs a script; it takes script'
    return null
  }
  if (!SCRIPT_MACHINES.includes(machine))
    return `a script runs on ${SCRIPT_MACHINES.join(', ')}, not '${machine}'`
  if (machine === HOST && runtime !== null) return 'a host runs its own programs, not a runtime'
  return null
}

function validateCli(cli: CLI): void {
  const name = cli.spec.name
  if (cli.script !== null && cli.mcp !== null) {
    throw new Error(`cli '${name}': an MCP tree takes no script`)
  }
  if (cli.script !== null && cli.openapi !== null) {
    throw new Error(`cli '${name}': an OpenAPI tree takes no script`)
  }
  if (cli.script !== null) {
    if (cli.spec.subcommands.length > 0) {
      throw new Error(`cli '${name}': a script serves the whole program`)
    }
    if (cli.configModel !== null) {
      throw new Error(`cli '${name}': script config is opaque; it cannot declare configModel`)
    }
    if (cli.accessor !== noopAccessor) {
      throw new Error(
        `cli '${name}': a script reaches its service itself; it cannot declare accessor`,
      )
    }
    if (Object.values(cli.handlers).some((handler) => handler.fn !== null)) {
      throw new Error(`cli '${name}': a node takes fn or script, not both`)
    }
  }
  if (cli.flat && (cli.script !== null || cli.spec.subcommands.length === 0)) {
    throw new Error(`cli '${name}': only subcommands can be flat`)
  }
  if (cli.flat && cli.spec.arguments.length > 0) {
    throw new Error(`cli '${name}': a flat CLI's own arguments would be unreachable`)
  }
  const refused = placementError(cli.machine, cli.runtime, cli.script !== null)
  if (refused !== null) throw new Error(`cli '${name}': ${refused}`)
  const leaves = validateTree(cli.spec, [], new Map())
  const missing = [...leaves].filter((path) => !Object.hasOwn(cli.handlers, path))
  const extra = Object.keys(cli.handlers).filter((path) => !leaves.has(path))
  if (missing.length > 0)
    throw new Error(
      `cli '${name}': missing handlers for ${JSON.stringify(missing.sort(compareCodePoints))}`,
    )
  if (extra.length > 0)
    throw new Error(
      `cli '${name}': handlers do not name leaves: ${JSON.stringify(extra.sort(compareCodePoints))}`,
    )
  if (cli.script === null && Object.values(cli.handlers).some((handler) => handler.fn === null)) {
    throw new Error(`cli '${name}': each leaf needs a handler fn`)
  }
}

function validateTree(
  node: CommandSpec,
  path: readonly string[],
  ancestors: ReadonlyMap<string, Argument | null>,
): Set<string> {
  if (!node.name || /\s/.test(node.name))
    throw new Error(`cli name '${node.name}' must be a single non-empty word`)
  for (const alias of node.aliases) {
    if (!alias || /\s/.test(alias))
      throw new Error(`cli '${node.name}': alias '${alias}' must be a single non-empty word`)
  }
  const compiled = compileSpec(node)
  // A node may repeat its parent's very object, which is how a program's
  // global option stays legal at every level.
  const options = new Map(compiled.options.map((option) => [argumentDest(option), option]))
  const own = new Map<string, Argument | null>(
    [...new Set(compiled.dest.values())].map((dest) => [dest, options.get(dest) ?? null]),
  )
  for (const [dest, option] of own) {
    if (ancestors.has(dest) && (option === null || option !== ancestors.get(dest)))
      throw new Error(`option '${dest}' collides with subcommand '${path.join(' ')}'`)
  }
  if (node.subcommands.length === 0) return new Set([path.join(' ')])
  if (compiled.positional.length > 0 || compiled.rest !== null) {
    throw new Error(`cli '${node.name}': positional arguments belong on leaves`)
  }
  const seen = new Set<string>()
  const leaves = new Set<string>()
  for (const child of node.subcommands) {
    for (const word of [child.name, ...child.aliases]) {
      if (seen.has(word)) throw new Error(`cli '${node.name}': duplicate subcommand '${word}'`)
      seen.add(word)
    }
    for (const leaf of validateTree(child, [...path, child.name], new Map([...ancestors, ...own])))
      leaves.add(leaf)
  }
  return leaves
}

export type WalkFlagBag = Record<string, FlagValue>

/**
 * One word a walk consumed before its leaf: a verb, a group option or a
 * group option's value. `option` is the option as typed on a word carrying
 * its value attached (`-Cb`, `--file=x`); `path` is the PATH value the word
 * carries, resolved as the run resolves it. Mirrors Python's `WalkWord`.
 */
export class WalkWord {
  constructor(
    readonly kind: WordKind,
    readonly option: string | null = null,
    readonly path: PathSpec | null = null,
  ) {
    Object.freeze(this)
  }
}

/**
 * Outcome of walking a CLI tree with one command line. Exactly one of two
 * shapes: `leaf` set (dispatch: the resolved verb, the group flags
 * collected on the way down keyed by canonical dashed spelling, and the
 * argv remainder the leaf's own spec parses), or `leaf` null (rendered:
 * `output` goes to `stream` and the line exits with `exitCode`, covering
 * help, bare-group usage, unknown verbs, and group-level option errors).
 */
export class WalkResult {
  readonly leaf: CommandSpec | null
  readonly path: readonly string[]
  /** What each word the walk consumed before the leaf's is, in argv order. */
  readonly words: readonly WalkWord[]
  readonly operandBases: readonly PathSpec[]
  readonly groupFlags: WalkFlagBag
  /** The group flags the line carries, typed or filled from the environment, never a declared default. */
  readonly present: readonly string[]
  readonly argv: readonly string[]
  readonly output: Uint8Array
  readonly stream: 'stdout' | 'stderr'
  readonly exitCode: number

  constructor(
    init: Partial<
      Pick<
        WalkResult,
        | 'leaf'
        | 'path'
        | 'words'
        | 'operandBases'
        | 'groupFlags'
        | 'present'
        | 'argv'
        | 'output'
        | 'stream'
        | 'exitCode'
      >
    > = {},
  ) {
    this.leaf = init.leaf ?? null
    this.path = Object.freeze([...(init.path ?? [])])
    this.words = Object.freeze([...(init.words ?? [])])
    this.groupFlags = init.groupFlags ?? {}
    this.present = Object.freeze([...(init.present ?? [])])
    this.operandBases = init.operandBases ?? []
    this.argv = Object.freeze([...(init.argv ?? [])])
    this.output = init.output ?? new Uint8Array(0)
    this.stream = init.stream ?? 'stdout'
    this.exitCode = init.exitCode ?? 0
    Object.freeze(this)
  }
}

/**
 * How a CLI leaf's words are parsed, the one setting the run and a
 * policy's reading of the line share.
 *
 * spec: the grammar to parse with: the leaf, with the injected `--help`
 * or a script's pass-through rest. mirageHelp: whether the injected
 * `--help` is mirage's to answer. unknownIsOperand: whether an undeclared
 * dashed word is an operand; under the cobra dialect it is an error.
 * abbreviations: git's full long-option table for the verb, which
 * resolves an abbreviated long option; undefined for any other program.
 */
export interface LeafParse {
  readonly spec: CommandSpec
  readonly mirageHelp: boolean
  readonly unknownIsOperand: boolean
  readonly abbreviations: readonly string[] | undefined
}

/**
 * The commands a flat CLI installs: each subcommand, and each of its
 * aliases, as a CLI of its own whose root is that subcommand. Mirrors
 * Python's `flat_commands`.
 */
export function flatCommands(cli: CLI): Map<string, CLI> {
  const commands = new Map<string, CLI>()
  for (const sub of cli.spec.subcommands) {
    const handlers: Record<string, CLIHandler> = {}
    for (const [path, handler] of Object.entries(cli.handlers)) {
      if (path === sub.name) handlers[''] = handler
      else if (path.startsWith(`${sub.name} `)) handlers[path.slice(sub.name.length + 1)] = handler
    }
    // The subcommand's own class, as Python's `replace` keeps it: each
    // subclass takes its fields back by the names it holds them under.
    const Spec = sub.constructor as new (init: CommandSpecInit) => CommandSpec
    const spec: CommandSpecInit = sub
    const command = new CLI({
      spec: new Spec({ ...spec, usageStyle: cli.spec.usageStyle }),
      handlers,
      configModel: cli.configModel,
      accessor: cli.accessor,
      machine: cli.machine,
      runtime: cli.runtime,
      vfsOnly: cli.vfsOnly,
    })
    for (const word of [sub.name, ...sub.aliases]) commands.set(word, command)
  }
  return commands
}
