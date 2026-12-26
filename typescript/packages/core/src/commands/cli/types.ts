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

import type { ParsedCommand } from '../../workspace/executor/command/types.ts'
import type { CommandOutput } from '../../io/types.ts'
import type { ZodObject, ZodRawShape } from 'zod'
import { type BackendClient, ConfigClient } from '../../core/api/base.ts'
import type { FlagFact } from '../../policy/types.ts'
import { HOST, IN_PROCESS, SCRIPT_MACHINES } from '../../runtime/constants.ts'
import { type ScriptSource } from '../../runtime/types.ts'
import type { JsonValue, Limit, PathSpec } from '../../types.ts'
import { abortable, hasAborted, makeAbortError } from '../../utils/abort.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { CommandFn } from '../config.ts'
import { argumentDest, compileSpec } from '../spec/compile.ts'
import type { GraphQLSource } from '../../core/graphql/types.ts'
import type { OpenAPISource } from '../../core/openapi/types.ts'
import type { FunctionsSource } from './functions/types.ts'
import type { MCPSource } from './mcp/types.ts'
import type { Argument } from '../spec/types.ts'
import { CommandSpec, type CommandSpecInit, type FlagValue, type WordKind } from '../spec/types.ts'

/** A CLI leaf takes the same arguments as a command, with the install's client. */
export type CLIVerbFn<A extends BackendClient = BackendClient> = CommandFn<A>

/**
 * A verb whose implementation loads on its first run. Only the resolved
 * function is cached, never an in-flight promise, so concurrent Workers
 * requests never wait on another request's promise.
 */
export function lazyVerb<A extends BackendClient = BackendClient>(
  load: () => Promise<CLIVerbFn<A>>,
): CLIVerbFn<A> {
  let verb: CLIVerbFn<A> | undefined
  return (client, paths, texts, ctx) => {
    if (verb !== undefined) return verb(client, paths, texts, ctx)
    return (async () => {
      if (hasAborted(ctx.signal)) throw makeAbortError(ctx.signal)
      const resolved = await abortable(load(), ctx.signal)
      verb ??= resolved
      if (hasAborted(ctx.signal)) throw makeAbortError(ctx.signal)
      return resolved(client, paths, texts, ctx)
    })()
  }
}

/** The client a CLI that reaches no service keeps, one `ConfigClient` per install. */
export const configClient = (config: unknown): BackendClient => new ConfigClient(config)

/** A CLI that wraps parser errors in its service's response format. */
export abstract class FormattedCommandRoot extends CommandSpec {
  argumentError(_name: string, _spec: CommandSpec, _parsed: ParsedCommand): CommandOutput | null {
    return null
  }
  abstract formatError(name: string, argv: readonly string[], message: string): CommandOutput
  constructor(init: CommandSpecInit = {}) {
    super(init)
    Object.freeze(this)
  }
}

/** A CLI where leading help flags dispatch to the help command with its topics. */
export abstract class HelpCommandRoot extends FormattedCommandRoot {
  abstract formatHelp(name: string, spec: CommandSpec): string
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

/**
 * How a flag-mode option's text becomes a JSON value; `file` names a
 * workspace file whose bytes the leaf sends, set as the file's absolute path.
 */
export type FlagKind = 'str' | 'int' | 'float' | 'bool' | 'json' | 'file'

/**
 * One option of a flag-mode leaf and the property of the argument object it
 * sets: `bareWhenOne` makes one occurrence of a repeating option send its
 * value alone rather than a list of one, for a schema that takes either, and
 * one given after its `--no-` spelling, which starts the list empty, stays a
 * list of one; `negation` is the `--no-` spelling, which sets a boolean false and a list
 * empty, and `required` marks an option with a `--no-` spelling that must be
 * given one way or the other (the parser checks every other required option
 * itself). Mirrors Python's `FlagInput`.
 */
export interface FlagInput {
  readonly option: string
  readonly key: string
  readonly kind: FlagKind
  readonly many: boolean
  readonly bareWhenOne: boolean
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
  /** Additional write condition when an option's value determines the effect. */
  readonly writeIf: ((flags: readonly FlagFact[]) => boolean) | null
  /** JSON schema for the successful response, when the handler returns JSON. */
  readonly outputSchema: Readonly<Record<string, JsonValue>> | null

  constructor(
    init: {
      // `never` accepts a leaf typed for any client.
      fn?: CLIVerbFn<never> | null
      write?: boolean
      limit?: Limit | null
      writeWhen?: readonly string[]
      writeIf?: (flags: readonly FlagFact[]) => boolean
      outputSchema?: Readonly<Record<string, JsonValue>> | null
    } = {},
  ) {
    this.fn = (init.fn ?? null) as CLIVerbFn | null
    this.write = init.write ?? false
    this.limit = init.limit ?? null
    this.writeWhen = init.writeWhen ?? []
    this.writeIf = init.writeIf ?? null
    this.outputSchema = init.outputSchema ?? null
    Object.freeze(this)
  }

  /**
   * Whether this invocation may mutate state, given the options the line
   * carries by canonical spelling (`leafOptions`).
   */
  writes(options: readonly (string | FlagFact)[]): boolean {
    if (this.write) return true
    if (
      this.writeWhen.length &&
      options.some((o) => this.writeWhen.includes(typeof o === 'string' ? o : o.name))
    )
      return true
    return (
      this.writeIf?.(options.map((o) => (typeof o === 'string' ? { name: o, values: [] } : o))) ??
      false
    )
  }
}

export type StructuredSource = MCPSource | GraphQLSource | OpenAPISource

/** Bind the shared command grammar to handlers and account configuration. */
export class CLI {
  readonly spec: CommandSpec
  readonly handlers: Readonly<Record<string, CLIHandler>>

  /** Configured handlers access files through the dispatcher exclusively. */
  readonly vfsOnly: boolean
  /** A host callback can reach a service directly without an account config. */
  readonly hostTool: boolean
  readonly configModel:
    | ZodObject<ZodRawShape>
    | ((input: Record<string, unknown>) => unknown)
    | null
  /** Builds an install's client from its validated config. */
  readonly client: (config: unknown) => BackendClient
  readonly script: ScriptSource | null
  /** An executable on a named machine, given the arguments after the installed name. */
  readonly program: string | null
  /** The machine for a program or provider for a script. */
  readonly machine: string
  /** The runtime that runs the script on that machine; null for the first that speaks its language. */
  readonly runtime: string | null
  /** The discovered tools or operations from which the CLI and other interfaces are built. */
  readonly source: StructuredSource | null
  /** The script file the tree was built from, so a snapshot rebuilds it without the file. */
  readonly functions: FunctionsSource | null

  constructor(init: {
    spec: CommandSpec
    handlers?: Readonly<Record<string, CLIHandler>>
    vfsOnly?: boolean
    hostTool?: boolean
    configModel?: CLI['configModel']
    /** Builds the install's client once per install; a `ConfigClient` by default. */
    client?: CLI['client']
    script?: ScriptSource | null
    program?: string | null
    machine?: string
    runtime?: string | null
    source?: StructuredSource | null
    functions?: FunctionsSource | null
  }) {
    this.spec = init.spec
    this.script = init.script ?? null
    this.program = init.program ?? null
    this.machine = init.machine ?? IN_PROCESS
    this.runtime = init.runtime ?? null
    this.source = init.source ?? null
    this.functions = init.functions ?? null
    this.vfsOnly = init.vfsOnly ?? false
    this.hostTool = init.hostTool ?? false
    this.configModel = init.configModel ?? null
    this.client = init.client ?? configClient
    const handlers = { ...init.handlers }
    if (this.script !== null || this.program !== null) {
      handlers[''] ??= new CLIHandler({ write: this.program !== null })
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
  if (cli.program !== null) {
    if (!cli.program.trim() || cli.program.includes('\0'))
      throw new Error(`cli '${name}': program needs an executable`)
    if (!cli.machine.trim() || SCRIPT_MACHINES.includes(cli.machine))
      throw new Error(`cli '${name}': program needs a named machine`)
    if (
      cli.script !== null ||
      cli.source !== null ||
      cli.functions !== null ||
      cli.runtime !== null ||
      cli.configModel !== null ||
      cli.client !== configClient ||
      cli.spec.subcommands.length > 0 ||
      Object.values(cli.handlers).some((handler) => handler.fn !== null)
    )
      throw new Error(`cli '${name}': program serves the whole CLI`)
  }
  if (cli.source !== null && (cli.script !== null || cli.functions !== null)) {
    throw new Error(`cli '${name}': a structured source takes no script or functions`)
  }
  if (cli.script !== null && cli.functions !== null) {
    throw new Error(`cli '${name}': a functions tree takes no script`)
  }
  if (cli.script !== null) {
    if (cli.spec.subcommands.length > 0) {
      throw new Error(`cli '${name}': a script serves the whole program`)
    }
    if (cli.configModel !== null) {
      throw new Error(`cli '${name}': script config is opaque; it cannot declare configModel`)
    }
    if (cli.client !== configClient) {
      throw new Error(
        `cli '${name}': a script reaches its service itself; it cannot declare client`,
      )
    }
    if (Object.values(cli.handlers).some((handler) => handler.fn !== null)) {
      throw new Error(`cli '${name}': a node takes fn or script, not both`)
    }
  }
  if (cli.program === null) {
    const refused = placementError(cli.machine, cli.runtime, cli.script !== null)
    if (refused !== null) throw new Error(`cli '${name}': ${refused}`)
  }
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
  if (
    cli.script === null &&
    cli.program === null &&
    Object.values(cli.handlers).some((handler) => handler.fn === null)
  ) {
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
