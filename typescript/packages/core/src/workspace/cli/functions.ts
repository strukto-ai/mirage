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

import { flagLeaf, takesFlags } from '../../commands/cli/source.ts'
import type { FlagInput, FlagKind } from '../../commands/cli/types.ts'
import { ownsArgv } from '../../commands/cli/walk.ts'
import { argumentDest } from '../../commands/spec/compile.ts'
import { type Argument, CommandSpec, type CommandSpecInit } from '../../commands/spec/types.ts'
import { compactJsonText } from '../../core/render/json.ts'
import { FunctionError } from '../../runtime/errors.ts'
import type { CodeMode, FunctionCall, ShellFn } from '../../runtime/types.ts'
import { shellJoin } from '../../shell/join.ts'
import type { JsonValue } from '../../types.ts'
import { getLogger } from '../../utils/log.ts'
import { entryNode, leaves } from '../documentation/entry.ts'
import type { CLIInstall } from './types.ts'

const logger = getLogger('mirage.workspace.cli.functions')
const DEC = new TextDecoder()

/** The one property of a subcommand whose arguments no schema states: its words as typed. */
export const WORDS_KEY = 'args'

/**
 * What every function's name opens with, as a coding harness opens an MCP
 * server's tools: `mcp__<install>__<tool>`.
 */
export const PREFIX = 'mcp'

const WORDS_SCHEMA: Readonly<Record<string, JsonValue>> = {
  type: 'object',
  properties: {
    [WORDS_KEY]: {
      type: 'array',
      items: { type: 'string' },
      description: 'The words after the subcommand, as typed.',
    },
  },
}

/** The two values an option that spells its boolean out takes: `--draft=false`. */
const SPELLED: ReadonlySet<string> = new Set(['true', 'false'])

const SCALARS: Readonly<Record<Exclude<FlagKind, 'json'>, string>> = {
  str: 'string',
  int: 'integer',
  float: 'number',
  bool: 'boolean',
}

/**
 * One subcommand of an installed CLI as a function a program calls.
 * Mirrors Python's `CLIFunction`.
 */
export class CLIFunction {
  /**
   * @param name what a program calls it by, `mcp__gh__pr_list`.
   * @param words the words its line opens with: the installed name, then
   *   its verbs.
   * @param description what the subcommand does.
   * @param inputSchema the JSON schema of the one object it takes.
   * @param lower the words that object becomes after `words`; throws for
   *   one it cannot spell.
   * @param opening the words the line opens with in place of `words`, each
   *   command's own options after its word, for a subcommand under commands
   *   that take options; null when none does.
   */
  constructor(
    readonly name: string,
    readonly words: readonly string[],
    readonly description: string,
    readonly inputSchema: Readonly<Record<string, JsonValue>>,
    readonly lower: (given: Readonly<Record<string, JsonValue>>) => string[],
    readonly opening: ((given: Readonly<Record<string, JsonValue>>) => string[]) | null = null,
  ) {}

  /** The shell line a call with `given` runs; throws for an argument the subcommand cannot take. */
  line(given: Readonly<Record<string, JsonValue>>): string {
    const opening = this.opening === null ? this.words : this.opening(given)
    return shellJoin([...opening, ...this.lower(given)])
  }
}

/**
 * The parts joined by `__` as one identifier of Python and of JavaScript:
 * every other character reads `_`. Mirrors Python's `identifier`.
 */
export function identifier(...parts: string[]): string {
  const joined = parts.map((part) => part.replace(/[^0-9A-Za-z_]/g, '_')).join('__')
  return /^[0-9]/.test(joined) ? `_${joined}` : joined
}

function word(kind: FlagKind, option: string, value: JsonValue): string {
  if (kind === 'json') return compactJsonText(value)
  if (kind === 'bool') {
    if (typeof value !== 'boolean') throw new Error(`${option}: expected true or false`)
    return value ? 'true' : 'false'
  }
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new Error(`${option}: expected a ${SCALARS[kind]}`)
  return typeof value === 'string' ? value : compactJsonText(value)
}

// A long option carries its value attached, so one opening with a dash is
// never read as another option.
function valued(option: string, text: string): string[] {
  return option.startsWith('--') ? [`${option}=${text}`] : [option, text]
}

/**
 * The words an object becomes on a subcommand that takes one option or
 * operand per property: the inverse of `flagObject`. A null property is
 * left out, but sent as `null` to an option that takes JSON; an empty list
 * is sent by the option's `--no-` spelling, and left out by an option that
 * has none. Throws for a property the subcommand does not have, or a value
 * its option cannot carry. Mirrors Python's `flag_words`.
 *
 * @param inputs the subcommand's options that take a value, or are true
 *   and false by two spellings.
 * @param switches each property that is true by its option alone, and
 *   that option.
 * @param operands the properties its operands take, in the order the line
 *   gives them.
 * @param given the object.
 */
export function flagWords(
  inputs: readonly FlagInput[],
  switches: Readonly<Record<string, string>>,
  operands: readonly string[],
  given: Readonly<Record<string, JsonValue>>,
): string[] {
  const known = new Set([...inputs.map((flag) => flag.key), ...Object.keys(switches), ...operands])
  const unknown = Object.keys(given).filter((key) => !known.has(key))
  if (unknown.length > 0) throw new Error(`unknown argument: ${unknown.join(', ')}`)
  const words: string[] = []
  for (const [key, option] of Object.entries(switches)) {
    const value = given[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'boolean') throw new Error(`${option}: expected true or false`)
    if (value) words.push(option)
  }
  for (const flag of inputs) {
    const value = given[flag.key]
    if (value === undefined) continue
    if (value === null) {
      if (Object.hasOwn(given, flag.key) && flag.kind === 'json')
        words.push(...valued(flag.option, 'null'))
      continue
    }
    if (flag.negation !== null && !flag.many) {
      if (typeof value !== 'boolean') throw new Error(`${flag.option}: expected true or false`)
      words.push(value ? flag.option : flag.negation)
      continue
    }
    if (flag.many && Array.isArray(value) && value.length === 0) {
      if (flag.negation !== null) words.push(flag.negation)
      continue
    }
    const values = flag.many && Array.isArray(value) ? value : [value]
    if (flag.bareWhenOne && flag.negation !== null && Array.isArray(value) && value.length === 1) {
      words.push(flag.negation)
    }
    for (const item of values)
      words.push(...valued(flag.option, word(flag.kind, flag.option, item)))
  }
  const tail: string[] = []
  for (const key of operands) {
    const value = given[key]
    if (value === undefined || value === null) continue
    for (const item of Array.isArray(value) ? value : [value]) tail.push(word('str', key, item))
  }
  return tail.length > 0 ? [...words, '--', ...tail] : words
}

/** The one word an object is on a subcommand that takes it as JSON. Mirrors Python's `json_words`. */
export function jsonWords(given: Readonly<Record<string, JsonValue>>): string[] {
  return [compactJsonText({ ...given })]
}

/**
 * The words of a subcommand that takes them as typed, under `WORDS_KEY`;
 * throws for anything but a list of strings there. Mirrors Python's
 * `typed_words`.
 */
export function typedWords(given: Readonly<Record<string, JsonValue>>): string[] {
  const words = given[WORDS_KEY] ?? []
  if (
    Object.keys(given).some((key) => key !== WORDS_KEY) ||
    !Array.isArray(words) ||
    !words.every((one) => typeof one === 'string')
  )
    throw new Error(`takes ${WORDS_KEY}, a list of strings`)
  return words
}

function kind(argument: Argument): FlagKind {
  if (argument.metavar === 'JSON') return 'json'
  if (argument.type === 'int') return 'int'
  return argument.type === 'float' ? 'float' : 'str'
}

function property(argument: Argument, of: FlagKind, many: boolean): JsonValue {
  const one: Record<string, JsonValue> = of === 'json' ? {} : { type: SCALARS[of] }
  if (argument.choices.length > 0 && of === 'str') one.enum = [...argument.choices]
  const shown: Record<string, JsonValue> = many ? { type: 'array', items: one } : one
  if (argument.help) shown.description = argument.help
  return shown
}

function spelledBoolean(argument: Argument): boolean {
  return (
    argument.action === 'store' &&
    argument.nargs === '?' &&
    argument.attachedOnly &&
    argument.choices.length === SPELLED.size &&
    argument.choices.every((choice) => SPELLED.has(choice)) &&
    argumentDest(argument).startsWith('--')
  )
}

function keyOf(argument: Argument): string {
  const spelled = argumentDest(argument)
  return spelled.startsWith('-')
    ? identifier(spelled.replace(/^-+/, ''))
    : identifier(spelled).toLowerCase()
}

/**
 * Whether one property per argument states a subcommand: every argument is
 * a plain one (`entryNode`), or an option that is true alone and spells its
 * value out attached, `--draft` and `--draft=false`, and no two arguments
 * read as one property. Mirrors Python's `takes_properties`.
 */
export function takesProperties(leaf: CommandSpec): boolean {
  const keys = leaf.arguments.map(keyOf)
  const plain = leaf.arguments.filter((argument) => !spelledBoolean(argument))
  const init: CommandSpecInit = leaf
  return (
    new Set(keys).size === keys.length && entryNode(new CommandSpec({ ...init, arguments: plain }))
  )
}

/**
 * A subcommand that parses its line through its spec, as a function: one
 * property per option, named as its long spelling reads with underscores,
 * and one per operand, named in lower case. A boolean option is true or
 * false, its `--no-` twin false; one that repeats and an operand that takes
 * several are lists. An option of a command above it is a property too,
 * unless the subcommand or a nearer command has one of the same name, and
 * goes after that command's own word, as each command reads its options
 * before the word that names the next. Mirrors Python's `spec_function`.
 *
 * @param name what a program calls it by.
 * @param words the words its line opens with.
 * @param spec the subcommand, one `takesProperties` holds for.
 * @param parents the commands above it, the root first, one for each of
 *   `words` before its last.
 */
export function specFunction(
  name: string,
  words: readonly string[],
  spec: CommandSpec,
  parents: readonly CommandSpec[] = [],
): CLIFunction {
  const options = new Set(
    spec.arguments.map(argumentDest).filter((spelled) => spelled.startsWith('-')),
  )
  const properties: Record<string, JsonValue> = {}
  const required: string[] = []
  const inputs: FlagInput[] = []
  const switches: Record<string, string> = {}
  const operands: string[] = []
  for (const argument of spec.arguments) {
    const spelled = argumentDest(argument)
    if (spelled === '--help' || spelled === '-h') continue
    const key = keyOf(argument)
    if (!spelled.startsWith('-')) {
      const many = argument.nargs === '*' || argument.nargs === '+'
      properties[key] = property(argument, kind(argument), many)
      if (argument.nargs === null || argument.nargs === '+') required.push(key)
      operands.push(key)
      continue
    }
    if (spelledBoolean(argument)) {
      properties[key] = {
        type: 'boolean',
        ...(argument.help ? { description: argument.help } : {}),
      }
      inputs.push({
        option: spelled,
        key,
        kind: 'bool',
        many: false,
        bareWhenOne: false,
        negation: null,
        required: false,
      })
      continue
    }
    if (argument.action === 'store_true') {
      if (spelled.startsWith('--no-') && options.has(`--${spelled.slice(5)}`)) continue
      const negation = `--no-${spelled.slice(2)}`
      properties[key] = {
        type: 'boolean',
        ...(argument.help ? { description: argument.help } : {}),
      }
      if (options.has(negation))
        inputs.push({
          option: spelled,
          key,
          kind: 'bool',
          many: false,
          bareWhenOne: false,
          negation,
          required: false,
        })
      else switches[key] = spelled
      continue
    }
    const many = argument.action === 'append' || argument.action === 'extend'
    const of = kind(argument)
    properties[key] = property(argument, of, many)
    if (argument.required) required.push(key)
    inputs.push({
      option: spelled,
      key,
      kind: of,
      many,
      bareWhenOne: false,
      negation: null,
      required: false,
    })
  }
  const lower = (given: Readonly<Record<string, JsonValue>>): string[] =>
    flagWords(inputs, switches, operands, given)
  const levels = parents.map(optionsOf)
  const owned = new Map<string, number>()
  for (let index = levels.length - 1; index >= 0; index -= 1) {
    const level = levels[index]
    if (level === undefined || level === null) continue
    const shown = level.inputSchema.properties
    const wanted = level.inputSchema.required
    const own = typeof shown === 'object' && shown !== null && !Array.isArray(shown) ? shown : {}
    for (const [key, schema] of Object.entries(own)) {
      if (Object.hasOwn(properties, key)) continue
      properties[key] = schema
      owned.set(key, index)
      if (Array.isArray(wanted) && wanted.includes(key)) required.push(key)
    }
  }
  return new CLIFunction(
    name,
    words,
    spec.description ?? '',
    { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
    owned.size > 0 ? (given) => lower(unowned(owned, given)) : lower,
    owned.size > 0 ? (given) => opened(words, levels, owned, given) : null,
  )
}

function optionsOf(parent: CommandSpec): CLIFunction | null {
  const init: CommandSpecInit = parent
  const own = new CommandSpec({
    ...init,
    subcommands: [],
    arguments: parent.arguments.filter((argument) => argumentDest(argument).startsWith('-')),
  })
  if (own.arguments.length === 0 || !takesProperties(own)) return null
  return specFunction('', [], own)
}

function unowned(
  owned: ReadonlyMap<string, number>,
  given: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(given).filter(([key]) => !owned.has(key)))
}

function opened(
  words: readonly string[],
  levels: readonly (CLIFunction | null)[],
  owned: ReadonlyMap<string, number>,
  given: Readonly<Record<string, JsonValue>>,
): string[] {
  const out: string[] = []
  words.forEach((word, index) => {
    out.push(word)
    const level = levels[index] ?? null
    if (level !== null)
      out.push(
        ...level.lower(
          Object.fromEntries(Object.entries(given).filter(([key]) => owned.get(key) === index)),
        ),
      )
  })
  return out
}

/**
 * A subcommand built from a schema (an MCP tool, an OpenAPI operation, a
 * script's function), which takes that schema's object: as one option per
 * property under `flags`, as its build made them, else as one JSON word.
 */
function sourced(
  name: string,
  words: readonly string[],
  description: string,
  schema: Readonly<Record<string, JsonValue>>,
  flags: boolean,
): CLIFunction {
  if (!flags) return new CLIFunction(name, words, description, schema, jsonWords)
  const inputs = flagLeaf('', '', schema)[1]
  return new CLIFunction(name, words, description, schema, (given) =>
    flagWords(inputs, {}, [], given),
  )
}

/**
 * Every subcommand of an installed CLI as a function.
 *
 * Each is `mcp__<install>__<tool>`, the name a coding harness gives an MCP
 * server's tool: an MCP server's tool, an OpenAPI operation and a script's
 * function keep their own name and take their own arguments object; a
 * subcommand of any other CLI is its verbs joined by `_`
 * (`mcp__gh__pr_list`), and a CLI with no subcommands repeats its install's
 * name (`mcp__pdftotext__pdftotext`). A subcommand whose arguments
 * properties cannot state (`takesProperties`) takes its words as typed,
 * under `args`. Mirrors Python's `functions_of`.
 */
export function functionsOf(install: CLIInstall): CLIFunction[] {
  const cli = install.cli
  const head = install.name
  const mcp = cli.mcp
  if (mcp !== null)
    return mcp.tools.map((tool) =>
      sourced(
        identifier(PREFIX, head, tool.name),
        [head, tool.name.replaceAll('_', '-')],
        tool.description,
        tool.inputSchema,
        mcp.flags !== false && takesFlags(tool.inputSchema),
      ),
    )
  const openapi = cli.openapi
  if (openapi !== null)
    return openapi.operations.map((operation) =>
      sourced(
        identifier(PREFIX, head, operation.name),
        [head, operation.name],
        operation.description,
        operation.inputSchema,
        openapi.flags !== false,
      ),
    )
  const functions = cli.functions
  if (functions !== null)
    return functions.functions.map((one) =>
      sourced(
        identifier(PREFIX, head, one.name),
        [head, one.name.replaceAll('_', '-')],
        one.description,
        one.inputSchema,
        true,
      ),
    )
  const found: CLIFunction[] = []
  for (const [path, leaf] of leaves(cli.spec)) {
    const name = identifier(PREFIX, head, path.length > 0 ? path.join('_') : head)
    const words = [head, ...path]
    found.push(
      ownsArgv(cli) || !takesProperties(leaf)
        ? new CLIFunction(name, words, leaf.description ?? '', WORDS_SCHEMA, typedWords)
        : specFunction(name, words, leaf, parentsOf(cli.spec, path)),
    )
  }
  return found
}

function parentsOf(root: CommandSpec, path: readonly string[]): CommandSpec[] {
  const chain: CommandSpec[] = []
  let node = root
  for (const verb of path) {
    chain.push(node)
    const next = node.subcommands.find((child) => child.name === verb)
    if (next === undefined) break
    node = next
  }
  return chain
}

/**
 * Every function the installed CLIs give a program, by name, in the order
 * of their installs' names. Of two that would share a name the first
 * stands. Mirrors Python's `installed_functions`.
 */
export function installedFunctions(
  installs: ReadonlyMap<string, CLIInstall>,
): Map<string, CLIFunction> {
  const table = new Map<string, CLIFunction>()
  const names = [...installs.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const name of names) {
    const install = installs.get(name)
    if (install === undefined) continue
    for (const one of functionsOf(install)) {
      if (table.has(one.name)) {
        logger.debug?.(`function ${one.name} of ${install.name} is taken by another install`)
        continue
      }
      table.set(one.name, one)
    }
  }
  return table
}

function parsed(text: string): JsonValue {
  if (!text.startsWith('{') && !text.startsWith('[')) return text
  try {
    return JSON.parse(text) as JsonValue
  } catch (error) {
    logger.debug?.('a function answered text that opens like JSON and is not', error)
    return text
  }
}

/**
 * Run one function call as its subcommand's own line in the calling session,
 * so the session's profile, the policies and the limits judge it as they
 * judge the typed line, and answer the way `mode`'s harness does.
 *
 * `claude_code` answers what the line printed, less its last newline, read
 * as JSON when it is an object or a list, and a line that fails throws its
 * error text (`FunctionError`). `codex` answers an MCP result,
 * `{content: [{type: 'text', text}], isError}`, for a line that fails too.
 * Mirrors Python's `call_function`.
 */
export async function callFunction(
  one: CLIFunction,
  given: Readonly<Record<string, JsonValue>>,
  shell: ShellFn,
  mode: CodeMode,
): Promise<JsonValue> {
  let line: string
  try {
    line = one.line(given)
  } catch (error) {
    return answer(one, `${one.words.join(' ')}: ${(error as Error).message}`, true, mode)
  }
  const io = await shell(line)
  const failed = io.exitCode !== 0
  const out = DEC.decode(await io.materializeStdout())
  const err = DEC.decode(await io.materializeStderr())
  return answer(one, failed ? err || out : out, failed, mode)
}

function answer(one: CLIFunction, said: string, failed: boolean, mode: CodeMode): JsonValue {
  const text = said.endsWith('\n') ? said.slice(0, -1) : said
  if (mode === 'codex') return { content: [{ type: 'text', text }], isError: failed }
  if (failed) throw new FunctionError(one.name, text)
  return parsed(text)
}

/**
 * The calls a program may make, by function name, each bound to the
 * session's shell and the workspace's mode. Mirrors Python's
 * `bound_functions`.
 */
export function boundFunctions(
  installs: ReadonlyMap<string, CLIInstall>,
  shell: ShellFn,
  mode: CodeMode,
): Record<string, FunctionCall> {
  const calls = Object.create(null) as Record<string, FunctionCall>
  for (const [name, one] of installedFunctions(installs)) calls[name] = bound(one, shell, mode)
  return calls
}

function bound(one: CLIFunction, shell: ShellFn, mode: CodeMode): FunctionCall {
  return (given) => callFunction(one, given, shell, mode)
}
