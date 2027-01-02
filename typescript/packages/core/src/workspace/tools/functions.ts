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

import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/client'
import type { Span } from '@opentelemetry/api'
import { GraphQLClient } from '../../core/graphql/client.ts'
import { OpenAPIClient } from '../../core/openapi/client.ts'
import { GraphQLRequestError } from '../../core/graphql/errors.ts'
import { OpenAPIRequestError } from '../../core/openapi/errors.ts'
import type { GraphQLOperation } from '../../core/graphql/types.ts'
import type { OpenAPIFile, OpenAPIOperation } from '../../core/openapi/types.ts'
import { answerText, typeOfFile } from '../../core/openapi/media.ts'
import { requiresCli } from '../../core/openapi/request.ts'
import { optionSchema } from '../../commands/cli/graphql/options.ts'
import { READ_METHODS } from '../../commands/cli/openapi/constants.ts'
import { MCPClient } from '../../core/mcp/client.ts'
import { bindCaller, currentCaller } from '../../context/session_context.ts'
import { guardOutput } from '../../commands/builtin/utils/limit.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import { lineTimeout, resolveLimit } from '../../policy/builtin/output_cap.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { runWithEgress } from '../../io/gateway.ts'
import { operationSpan, toolSpan } from '../../observe/trace.ts'
import { opQuestion } from '../../policy/decisions.ts'
import { postCommandGate, postExecuteGate } from '../../policy/policies.ts'
import { type CommandContext, type CommandRead, CommandWord } from '../../policy/types.ts'
import { resolved } from '../node/admission.ts'
import { ExecutionNode } from '../types.ts'
import { toolReadOnly } from '../../commands/cli/mcp/annotations.ts'
import type { MCPTool } from '../../commands/cli/mcp/types.ts'
import { flagLeaf, flattened, takesFlags } from '../../commands/cli/source.ts'
import type { FlagInput, FlagKind } from '../../commands/cli/types.ts'
import { ownsArgv } from '../../commands/cli/walk.ts'
import { argumentDest } from '../../commands/spec/compile.ts'
import {
  type Argument,
  CommandSpec,
  type CommandSpecInit,
  WordKind,
} from '../../commands/spec/types.ts'
import { LITERAL_KEYS, MAP_KEYS } from '../../core/openapi/constants.ts'
import { compactJsonText } from '../../core/render/json.ts'
import { type IOResult, materialize } from '../../io/types.ts'
import { FunctionError } from '../../runtime/errors.ts'
import type { CodeMode, FunctionCall } from '../../runtime/types.ts'
import { shellJoin } from '../../shell/join.ts'
import { type JsonValue, Limit, underCeiling } from '../../types.ts'
import { runCancellable } from '../../utils/abort.ts'
import { getLogger } from '../../utils/log.ts'
import { commandWord } from '../../utils/naming.ts'
import { isRecord } from '../../utils/records.ts'
import { byteLength } from '../../utils/sanitize.ts'
import { entryNode, leaves } from '../documentation/entry.ts'
import { allowed } from '../documentation/render.ts'
import { contextWords, readLine } from '../executor/command/reading.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { MCP_TOOL_NAMES, TOOL_NAMES } from './constants.ts'
import { localTarget } from './declarations.ts'
import { catalog, definitions, listing, search } from './search/code_mode.ts'
import { type ToolRegistry, type ToolRevision, sourceOf, toolName } from './registry.ts'
import type { Activity } from '../../utils/activity.ts'
import type { IdSource } from '../../utils/ids.ts'
import type { CLIInstall, CLIInvocation, CLIShell, ToolInstall } from './types.ts'
import { LINE_NAME } from '../../policy/constants.ts'
import { encodeBase64 } from '../../stdlib/base64.ts'
import { codePointCount, compareCodePoints } from '../../stdlib/str.ts'
import { atDeadline, hasAborted, makeAbortError } from '../../stdlib/asyncio.ts'

const logger = getLogger('mirage.workspace.tools.functions')
const DEC = new TextDecoder()

/** The one property of a subcommand whose arguments no schema states: its words as typed. */
export const WORDS_KEY = 'args'

/** The property of a CLI's tools that says which folder the command runs in. */
export const DIRECTORY_KEY = 'directory'

/** Prefix for generated names and disambiguated MCP tools. */
export const PREFIX = 'mcp'

/** The longest first line of a description that is a title too. */
const TITLE_CHARS = 60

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
  file: 'string',
}

/** Rebase local schema pointers without changing literal data or nested resources. */
function nestedResult(schema: JsonValue, names = false): JsonValue {
  if (Array.isArray(schema)) return schema.map((item) => nestedResult(item))
  if (!isRecord(schema) || (!names && Object.hasOwn(schema, '$id'))) return schema
  const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  for (const [key, value] of Object.entries(schema)) {
    if (names) result[key] = nestedResult(value)
    else if (LITERAL_KEYS.has(key)) result[key] = value
    else if (
      (key === '$ref' || key === '$dynamicRef') &&
      typeof value === 'string' &&
      (value === '#' || value.startsWith('#/'))
    ) {
      result[key] = '#/properties/result' + value.slice(1)
    } else result[key] = nestedResult(value, MAP_KEYS.has(key))
  }
  return result
}

/**
 * `schema` as every MCP protocol takes one, an object's: what is none is
 * under its `result`.
 */
function objectSchema(schema: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
  if (schema.type === 'object') return schema
  return {
    ...(schema.$schema === undefined ? {} : { $schema: schema.$schema }),
    type: 'object',
    properties: { result: nestedResult(schema) },
    required: ['result'],
  }
}

/** An operation's title: its description's first line where that is short, else its command in words. */
function titleOf(description: string, command: string): string {
  const first = (description.trim().split('\n')[0] ?? '').trim().replace(/\.$/, '')
  if (first !== '' && codePointCount(first) <= TITLE_CHARS) return first
  const words = command.replaceAll('-', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * One installed operation shared across tool interfaces.
 * Mirrors Python's `ToolFunction`.
 */
export class ToolFunction {
  private inputValidator?: JsonSchemaValidator<unknown>
  private outputValidator?: JsonSchemaValidator<unknown>
  readonly owner: Activity | undefined
  /** Stable registration key, independent of the command name in words. */
  readonly sourceName: string
  /** Public title or root command description. */
  readonly sourceDescription: string
  readonly shellEnabled: boolean
  readonly pythonContainers: boolean
  readonly kind: string
  readonly outputSchema: Readonly<Record<string, JsonValue>> | null
  readonly readOnly: boolean
  readonly hostTool: boolean

  get mcpTool(): MCPTool | undefined {
    return this.operation && 'annotations' in this.operation ? this.operation : undefined
  }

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
   * @param options registration identity, result schema, effect and Python container conversions.
   */
  constructor(
    readonly name: string,
    readonly words: readonly string[],
    readonly description: string,
    readonly inputSchema: Readonly<Record<string, JsonValue>>,
    readonly lower: (given: Readonly<Record<string, JsonValue>>) => string[],
    readonly opening: ((given: Readonly<Record<string, JsonValue>>) => string[]) | null = null,
    readonly operation?: MCPTool | GraphQLOperation | OpenAPIOperation,
    options: Partial<
      Pick<
        ToolFunction,
        | 'owner'
        | 'sourceName'
        | 'sourceDescription'
        | 'shellEnabled'
        | 'pythonContainers'
        | 'kind'
        | 'outputSchema'
        | 'readOnly'
        | 'hostTool'
      >
    > = {},
  ) {
    this.owner = options.owner
    this.sourceName = options.sourceName ?? ''
    this.sourceDescription = options.sourceDescription ?? ''
    this.shellEnabled = options.shellEnabled ?? false
    this.pythonContainers = options.pythonContainers ?? false
    this.kind = options.kind ?? 'cli'
    this.outputSchema = options.outputSchema ?? null
    this.readOnly = options.readOnly ?? false
    this.hostTool = options.hostTool ?? false
  }

  /** Detach schema data while keeping the registration and handlers. */
  snapshot(): ToolFunction {
    const { inputSchema, outputSchema, operation } = this
    return this.withRegistration(
      structuredClone({ words: this.words, inputSchema, outputSchema, operation }),
    )
  }

  /** Preserve the original operation through aliasing and registration. */
  withRegistration(
    changes: Partial<
      Pick<
        ToolFunction,
        | 'name'
        | 'words'
        | 'owner'
        | 'sourceName'
        | 'sourceDescription'
        | 'shellEnabled'
        | 'kind'
        | 'outputSchema'
        | 'readOnly'
        | 'hostTool'
        | 'inputSchema'
        | 'operation'
      >
    >,
  ): ToolFunction {
    return new ToolFunction(
      changes.name ?? this.name,
      changes.words ?? this.words,
      this.description,
      changes.inputSchema ?? this.inputSchema,
      this.lower,
      this.opening,
      changes.operation ?? this.operation,
      {
        owner: this.owner,
        sourceName: this.sourceName,
        sourceDescription: this.sourceDescription,
        shellEnabled: this.shellEnabled,
        pythonContainers: this.pythonContainers,
        kind: this.kind,
        outputSchema: this.outputSchema,
        readOnly: this.readOnly,
        hostTool: this.hostTool,
        ...changes,
      },
    )
  }

  /** Whether an API answers it: what its answer is declared to be describes it, and is no promise a call is held to. */
  private get fromApi(): boolean {
    return this.kind === 'openapi' || this.kind === 'graphql'
  }

  /** What a program reads in a result's `structuredContent`; null when nothing says. */
  get resultSchema(): Readonly<Record<string, JsonValue>> | null {
    const schema = this.mcpTool ? this.mcpTool.definition?.outputSchema : this.outputSchema
    return isRecord(schema) ? objectSchema(schema) : null
  }

  get definition(): Readonly<Record<string, JsonValue>> | undefined {
    if (!this.mcpTool) {
      const { name, description, inputSchema, readOnly } = this
      if (this.fromApi) {
        const title = titleOf(description, this.words.at(-1) ?? name)
        const hints = readOnly ? { readOnlyHint: true } : { destructiveHint: true }
        return { name, description, inputSchema, annotations: { title, ...hints } }
      }
      const outputSchema = this.resultSchema
      if (!readOnly && outputSchema === null) return undefined
      const entry = { name, description, inputSchema, annotations: { readOnlyHint: readOnly } }
      return outputSchema === null ? entry : { ...entry, outputSchema }
    }
    const native: Record<string, JsonValue> = {
      ...(this.mcpTool.definition ?? {
        description: this.description,
        inputSchema: this.inputSchema,
        annotations: this.mcpTool.annotations,
      }),
      name: this.name,
    }
    if (this.resultSchema !== null) native.outputSchema = this.resultSchema
    const hints = native.annotations
    if (!this.readOnly && isRecord(hints) && hints.readOnlyHint === true)
      native.annotations = { ...hints, readOnlyHint: false }
    return native
  }

  private async validator(
    key: 'inputValidator' | 'outputValidator',
    source: Readonly<Record<string, JsonValue>>,
  ): Promise<JsonSchemaValidator<unknown>> {
    const { CfWorkerJsonSchemaValidator } =
      await import('@modelcontextprotocol/client/validators/cf-worker')
    if (!this[key]) {
      let schema = structuredClone(source)
      if (key === 'inputValidator') {
        schema = optionalDefaults(schema)
        if (this.pythonContainers) allowSetDuplicates(schema)
      }
      this[key] = new CfWorkerJsonSchemaValidator().getValidator(schema as JsonSchemaType)
    }
    return this[key]
  }

  /** Check each call against the original input schema before lowering. */
  async validateArguments(given: Readonly<Record<string, JsonValue>>): Promise<void> {
    if (this.lower === typedWords) return
    const properties = this.inputSchema.properties
    if (!this.mcpTool && properties && typeof properties === 'object') {
      const unknown = Object.keys(given).filter((key) => !Object.hasOwn(properties, key))
      if (unknown.length > 0) throw new Error(`unknown argument: ${unknown.join(', ')}`)
    }
    let valid
    try {
      const check =
        this.inputValidator ??
        (await this.validator('inputValidator', this.mcpTool?.inputSchema ?? this.inputSchema))
      valid = check(given).valid
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'Error'
      logger.debug?.(`invalid input schema for ${this.name}: ${reason}`)
      throw new Error('invalid input schema')
    }
    if (!valid) throw new Error('arguments do not match the input schema')
  }

  /** Render a generated call for MCP or Code Mode. */
  async mcpResult(
    output: string | Record<string, JsonValue>,
    failed: boolean,
  ): Promise<Record<string, JsonValue>> {
    const text = typeof output === 'string' ? output : compactJsonText(output)
    const result: Record<string, JsonValue> = { content: [{ type: 'text', text }], isError: failed }
    if (failed) return result
    const schema = this.outputSchema
    let value: JsonValue
    try {
      value = typeof output === 'string' ? parsed(output, schema !== null) : output
      if (schema !== null && !this.fromApi) {
        const check = this.outputValidator ?? (await this.validator('outputValidator', schema))
        if (!check(value).valid) throw new Error('output does not match the result schema')
      }
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'Error'
      logger.debug?.(`invalid tool result: ${reason}`)
      if (this.fromApi) return result
      return failure(
        'The command completed, but its output could not be validated. ' +
          'Check the outcome before retrying.\n' +
          text,
      )
    }
    if (schema !== null && schema.type !== 'object') result.structuredContent = { result: value }
    else if (isRecord(value)) result.structuredContent = value
    return result
  }

  /** The shell line a call with `given` runs; throws for an argument the subcommand cannot take. */
  line(given: Readonly<Record<string, JsonValue>>): string {
    return shellJoin(this.argv(given))
  }

  /** The literal words of one call, before shell quoting. */
  argv(given: Readonly<Record<string, JsonValue>>): string[] {
    const opening = this.opening === null ? this.words : this.opening(given)
    return [...opening, ...this.lower(given)]
  }
}

/** Trace only a resolved registration or a fixed builtin name. */
export function toolAttributes(tool: ToolFunction | string, sessionId: string) {
  if (typeof tool === 'string') {
    return {
      'mirage.session.id': sessionId,
      'mirage.tool.name': tool,
      'mirage.tool.kind': 'builtin',
    }
  }
  const kind = ['mcp', 'graphql', 'openapi'].includes(tool.kind) ? tool.kind : 'cli'
  return {
    'mirage.session.id': sessionId,
    'mirage.tool.name': tool.name,
    'mirage.tool.kind': tool.hostTool ? 'host' : kind,
    'mirage.tool.source': tool.sourceName,
    'mirage.tool.read_only': tool.readOnly,
  }
}

/** Count only the named arguments supplied by the caller. */
export function toolInput(span: Span, given: Readonly<Record<string, unknown>>): void {
  if (!span.isRecording() || !isRecord(given)) return
  let count = 0
  for (const key in given) if (Object.hasOwn(given, key)) count++
  span.setAttribute('mirage.tool.input_count', count)
}

/** Classify the returned value without serializing structured results. */
export function toolOutput(span: Span, value: JsonValue): void {
  if (!span.isRecording()) return
  let kind: string
  if (typeof value === 'string') {
    kind = 'text'
    span.setAttribute('mirage.tool.output_bytes', byteLength(value))
  } else if (Array.isArray(value)) kind = 'array'
  else if (value === null) kind = 'null'
  else kind = typeof value
  span.setAttribute('mirage.tool.output_kind', kind)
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
 * left out, but sent as `null` to an option that takes JSON, and refused
 * for a property in `defaulted`; an empty list is sent by the option's
 * `--no-` spelling, and left out by an option that has none. Throws for a
 * property the subcommand does not have, or a value its option cannot
 * carry. Mirrors Python's `flag_words`.
 *
 * @param inputs the subcommand's options that take a value, or are true
 *   and false by two spellings.
 * @param switches each property that is true by its option alone, and
 *   that option.
 * @param operands the properties its operands take, in the order the line
 *   gives them.
 * @param given the object.
 * @param defaulted the properties the schema gives a default, which a null
 *   left out would send in its place.
 * @param nullSwitches when building policy facts, keep explicit nulls and
 *   collect switches that cannot carry a value.
 */
export function flagWords(
  inputs: readonly FlagInput[],
  switches: Readonly<Record<string, string>>,
  operands: readonly string[],
  given: Readonly<Record<string, JsonValue>>,
  defaulted: ReadonlySet<string> = new Set(),
  nullSwitches?: string[],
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
      if (!Object.hasOwn(given, flag.key)) continue
      if (nullSwitches && flag.negation !== null && !flag.many) nullSwitches.push(flag.option)
      else if (nullSwitches || flag.kind === 'json') words.push(...valued(flag.option, 'null'))
      else if (defaulted.has(flag.key))
        throw new Error(`${flag.option}: cannot send null; leave it out for its default`)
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
      words.push(
        ...valued(
          flag.option,
          nullSwitches && item === null ? 'null' : word(flag.kind, flag.option, item),
        ),
      )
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
  const words = Object.hasOwn(given, WORDS_KEY) ? given[WORDS_KEY] : []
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
): ToolFunction {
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
  return new ToolFunction(
    name,
    words,
    spec.description ?? '',
    { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
    owned.size > 0 ? (given) => lower(unowned(owned, given)) : lower,
    owned.size > 0 ? (given) => opened(words, levels, owned, given) : null,
  )
}

function optionsOf(parent: CommandSpec): ToolFunction | null {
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
  levels: readonly (ToolFunction | null)[],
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

function flagInputs(
  schema: Readonly<Record<string, JsonValue>>,
  operation: ToolFunction['operation'],
): readonly FlagInput[] {
  const read = operation && 'selection' in operation ? optionSchema(schema) : schema
  return flagLeaf('', '', read)[1]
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
  options: { operation?: ToolFunction['operation']; pythonContainers?: boolean } = {},
): ToolFunction {
  const inputs = flags ? flagInputs(schema, options.operation) : null
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const defaulted = new Set(
    Object.entries(properties)
      .filter(([, prop]) => isRecord(prop) && Object.hasOwn(prop, 'default'))
      .map(([key]) => key),
  )
  const lower =
    inputs === null
      ? jsonWords
      : (given: Readonly<Record<string, JsonValue>>) => flagWords(inputs, {}, [], given, defaulted)
  return new ToolFunction(name, words, description, schema, lower, null, options.operation, options)
}

/**
 * A tool's schema as its leaf reads it, and whether that leaf takes options:
 * flattened when it takes them, else as the server wrote it.
 */
function flagSchema(
  schema: Readonly<Record<string, JsonValue>>,
): [Readonly<Record<string, JsonValue>>, boolean] {
  const flat = flattened(schema)
  return takesFlags(flat) ? [flat, true] : [schema, false]
}

function sourceKind(install: ToolInstall): string {
  const source = sourceOf(install)
  if (source) return 'tools' in source ? 'mcp' : 'document' in source ? 'graphql' : 'openapi'
  if (!('cli' in install)) throw new Error('Missing tool source')
  const { cli } = install
  if (cli.functions) return 'functions'
  if (cli.script) return 'script'
  if (cli.program) return 'program'
  return 'cli'
}

function sourceDescription(install: ToolInstall): string {
  const source = sourceOf(install)
  if (source) return 'title' in source ? source.title : 'GraphQL operations'
  if (!('cli' in install)) throw new Error('Missing tool source')
  return install.cli.spec.description ?? ''
}

/** The native tools or generated functions of one registration. */
export function functionsOf(install: ToolInstall): ToolFunction[] {
  const sourceName = toolName(install)
  const kind = sourceKind(install)
  let description = sourceDescription(install)
  if (kind === 'cli' && 'cli' in install) {
    const name = install.cli.spec.name
    if (name && name !== sourceName) description = description ? `${name} (${description})` : name
  }
  return Array.from(leavesOf(install, sourceName), (fn) => {
    let outputSchema: ToolFunction['outputSchema']
    let readOnly: boolean
    if (fn.mcpTool) {
      const schema = fn.mcpTool.definition?.outputSchema
      outputSchema = isRecord(schema) ? schema : null
      readOnly = toolReadOnly(fn.mcpTool)
    } else if (fn.operation && 'operationId' in fn.operation) {
      outputSchema = fn.operation.outputSchema ?? null
      readOnly =
        'method' in fn.operation ? READ_METHODS.has(fn.operation.method) : !fn.operation.write
    } else {
      const leaf = 'cli' in install ? install.cli.handlers[fn.words.slice(1).join(' ')] : undefined
      outputSchema = leaf?.outputSchema ?? null
      readOnly =
        (kind === 'cli' || kind === 'graphql' || kind === 'openapi') &&
        !!leaf?.fn &&
        !leaf.write &&
        !leaf.writeWhen.length &&
        leaf.writeIf === null
    }
    return fn.withRegistration({
      owner: install.activity,
      hostTool: 'cli' in install && install.cli.hostTool,
      sourceName,
      sourceDescription: description,
      shellEnabled: 'cli' in install && install.shellEnabled !== false,
      kind,
      outputSchema,
      readOnly,
    })
  })
}

/** A hidden CLI can cover every operation or only those needing file I/O. */
function hasCliLeaf(install: ToolInstall, name: string): install is CLIInstall {
  return 'cli' in install && Object.hasOwn(install.cli.handlers, name)
}

function* leavesOf(install: ToolInstall, key: string): Generator<ToolFunction> {
  const head = install.name
  const source = sourceOf(install)
  if (source && 'tools' in source) {
    for (const tool of source.tools) {
      if ('cli' in install) {
        const [schema, flags] = flagSchema(tool.inputSchema)
        yield sourced(tool.name, [head, commandWord(tool.name)], tool.description, schema, flags, {
          operation: tool,
        })
      } else {
        yield new ToolFunction(
          tool.name,
          [head, tool.name],
          tool.description,
          tool.inputSchema,
          jsonWords,
          null,
          tool,
        )
      }
    }
    return
  }
  if (source) {
    for (const operation of source.operations) {
      const cliOnly = 'bindings' in operation && requiresCli(operation)
      yield sourced(
        identifier(PREFIX, key, operation.name),
        [head, operation.name],
        operation.description,
        operation.inputSchema,
        hasCliLeaf(install, operation.name),
        cliOnly ? {} : { operation },
      )
    }
    return
  }
  if (!('cli' in install)) return
  const cli = install.cli
  if (cli.functions) {
    for (const one of cli.functions.functions)
      yield sourced(
        identifier(PREFIX, key, one.name),
        [head, one.name.replaceAll('_', '-')],
        one.description,
        one.inputSchema,
        true,
        { pythonContainers: Boolean(one.conversions?.size) },
      )
    return
  }
  const raw = ownsArgv(cli)
  for (const [path, leaf] of leaves(cli.spec)) {
    const name = identifier(PREFIX, key, path.length > 0 ? path.join('_') : key)
    const words = [head, ...path]
    const fn =
      raw || !takesProperties(leaf)
        ? new ToolFunction(name, words, leaf.description ?? '', WORDS_SCHEMA, typedWords)
        : specFunction(name, words, leaf, parentsOf(cli.spec, path))
    yield raw ? fn : inDirectory(fn, cli.spec)
  }
}

function withoutDirectory(given: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(given).filter(([key]) => key !== DIRECTORY_KEY))
}

/**
 * `fn` with the folder its command runs in as one more property, where its CLI
 * has an option for that (git's `-C`): whoever calls tools has no `cd` of its
 * own. Mirrors Python's `_in_directory`.
 */
function inDirectory(fn: ToolFunction, root: CommandSpec): ToolFunction {
  const option = root.arguments.find(({ names }) => names.includes(root.operandBase ?? ''))
  const properties = isRecord(fn.inputSchema.properties) ? fn.inputSchema.properties : {}
  if (option === undefined || Object.hasOwn(properties, DIRECTORY_KEY)) return fn
  return new ToolFunction(
    fn.name,
    fn.words,
    fn.description,
    {
      ...fn.inputSchema,
      properties: { ...properties, [DIRECTORY_KEY]: property(option, 'str', false) },
    },
    (given) => fn.lower(withoutDirectory(given)),
    (given) => {
      const [head = '', ...verbs] = fn.opening?.(withoutDirectory(given)) ?? fn.words
      const directory = given[DIRECTORY_KEY] ?? null
      if (directory === null) return [head, ...verbs]
      return [
        head,
        ...valued(argumentDest(option), word('str', DIRECTORY_KEY, directory)),
        ...verbs,
      ]
    },
  )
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

type Target = 'code' | 'mcp' | 'codex'

/** Registration metadata only. Resolve aliases before applying session policy. */
export class CompiledTools {
  readonly operations: readonly ToolFunction[]
  private readonly mcp = new Set<string>()
  private readonly code = new Set<string>()
  private readonly tables = new Map<Target, ReadonlyMap<string, ToolFunction>>()

  constructor(installs: ReadonlyMap<string, ToolInstall>) {
    this.operations = operationsOf(installs)
    for (const install of installs.values()) {
      if (install.mcp) this.mcp.add(install.name)
      if (install.codeMode !== false) this.code.add(install.name)
    }
  }

  resolve(target: Target = 'code'): ReadonlyMap<string, ToolFunction> {
    let table = this.tables.get(target)
    if (!table) {
      const enabled = target === 'mcp' ? this.mcp : this.code
      table = resolveFunctions(this.operations, target, enabled)
      this.tables.set(target, table)
    }
    return table
  }
}

const COMPILED = new WeakMap<ToolRevision, CompiledTools>()

/** Share definitions across sessions until this set of registrations changes. */
export function compiledTools(registry: ToolRegistry): CompiledTools {
  const revision = registry.revision
  let compiled = COMPILED.get(revision)
  if (!compiled) {
    compiled = new CompiledTools(registry.registrations())
    COMPILED.set(revision, compiled)
  }
  return compiled
}

function operationsOf(installs: ReadonlyMap<string, ToolInstall>) {
  const operations = [...installs.keys()].sort(compareCodePoints).flatMap((name) => {
    const install = installs.get(name)
    return install === undefined ? [] : functionsOf(install)
  })
  const reserved = new Set(operations.map((fn) => fn.name))
  if (reserved.size === operations.length) return operations
  const generated = new Set<string>()
  for (const [index, fn] of operations.entries()) {
    if (fn.mcpTool) continue
    const one = generated.has(fn.name) ? qualified(fn, reserved) : fn
    operations[index] = one
    reserved.add(one.name)
    generated.add(one.name)
  }
  return operations
}

function resolveFunctions(
  operations: readonly ToolFunction[],
  target: Target,
  enabled: ReadonlySet<string>,
): Map<string, ToolFunction> {
  const table = new Map<string, ToolFunction>()
  const taken = new Set<string>([
    ...TOOL_NAMES,
    ...(target === 'mcp' ? MCP_TOOL_NAMES : []),
    'tool_search',
    'store',
    'load',
    'text',
    'exit',
    'log',
    'tools',
  ])
  const seen = new Set<string>()
  for (const fn of operations) {
    if (target === 'codex' && fn.mcpTool) continue
    if (
      seen.has(fn.name) ||
      (target === 'mcp' && (fn.name === 'doctor' || fn.name.startsWith('vfs_')))
    )
      taken.add(fn.name)
    seen.add(fn.name)
  }
  for (const fn of operations) {
    const one = fn.mcpTool && (target === 'codex' || taken.has(fn.name)) ? qualified(fn, seen) : fn
    seen.add(one.name)
    if (enabled.has(fn.words[0] ?? '')) table.set(one.name, one)
  }
  return table
}

const PYTHON_RESERVED = new Set(
  `False None True and as assert async await break class continue def del elif else except
finally for from global if import in is lambda nonlocal not or pass raise return try while
with yield abs all any ascii bin bool breakpoint bytearray bytes callable chr classmethod
compile complex delattr dict dir divmod enumerate eval exec filter float format frozenset
getattr globals hasattr hash help hex id input int isinstance issubclass iter len list
locals map max memoryview min next object oct open ord pow print property range repr
reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip
__import__ argv stdin __name__ __file__ tools yield_control notify exit
ValueError TypeError RuntimeError KeyError Exception SystemExit`.split(/\s+/),
)

function qualified(fn: ToolFunction, taken: ReadonlySet<string>): ToolFunction {
  const base = fn.mcpTool
    ? identifier(PREFIX, fn.sourceName || (fn.words[0] ?? ''), fn.name)
    : fn.name
  let name = base
  let index = 1
  while (taken.has(name)) name = `${base}__${String(++index)}`
  return fn.withRegistration({ name })
}

/** Give tools that shadow builtins or lack a Python identifier a callable name. */
export function pythonFunctions(
  functions: ReadonlyMap<string, ToolFunction>,
): Map<string, ToolFunction> {
  const taken = new Set(functions.keys())
  const result = new Map<string, ToolFunction>()
  for (const fn of functions.values()) {
    const one =
      fn.mcpTool && (PYTHON_RESERVED.has(fn.name) || identifier(fn.name) !== fn.name)
        ? qualified(fn, taken)
        : fn
    taken.add(one.name)
    result.set(one.name, one)
  }
  return result
}

const MAX_DEPTH = 100

/**
 * `text` read as the JSON it holds, else `text` itself. A reply nesting
 * deeper than MAX_DEPTH levels stays text: a runtime's bridge encodes a value
 * a frame or more a level, and text crosses any.
 */
function parsed(text: string, strict = false): JsonValue {
  const start = text.replace(/^[ \t\n\r]+/, '')
  if (!strict && !start.startsWith('{') && !start.startsWith('[')) return text
  let value: JsonValue
  try {
    value = JSON.parse(text) as JsonValue
  } catch (error) {
    if (strict) throw error
    logger.debug?.('a function answered text that opens like JSON and is not', error)
    return text
  }
  if (deeper(value, MAX_DEPTH)) {
    if (strict) throw new SyntaxError('JSON result too deep')
    logger.debug?.(`a function answered JSON nested past ${String(MAX_DEPTH)} levels`)
    return text
  }
  return value
}

/** Whether `value` nests objects and lists more than `limit` deep, walked without recursion. */
function deeper(value: JsonValue, limit: number): boolean {
  const stack: [JsonValue, number][] = [[value, 1]]
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [node, level] = top
    const children = Array.isArray(node) ? node : isRecord(node) ? Object.values(node) : null
    if (children === null) continue
    if (level > limit) return true
    for (const child of children) stack.push([child, level + 1])
  }
  return false
}

/**
 * Run one function call as its subcommand's own line in the calling session,
 * so the session's profile, the policies and the limits judge it as they
 * judge the typed line, and answer the way `mode`'s harness does.
 *
 * `claude_code` answers what the line printed, less its last newline, read
 * as JSON when it is an object or a list, and a line that fails throws its
 * error text (`FunctionError`). `codex` answers an MCP result,
 * `{content: [{type: 'text', text}], isError}`, for a line that fails too; a
 * line that succeeds printing a JSON object, such as an API's reply, also
 * answers it as `structuredContent`. MCP requires an object, so other
 * declared JSON results go under `structuredContent.result`.
 */
export async function callFunction(
  one: ToolFunction,
  given: Readonly<Record<string, JsonValue>>,
  shell: CLIShell,
  mode: CodeMode,
  signal?: AbortSignal,
): Promise<JsonValue> {
  const [text, failed] = await invokeFunction(one, given, (line, call) => shell(line, call, signal))
  if (typeof text !== 'string') return mode === 'codex' ? text : fileOf(one, text)
  if (mode === 'codex') return one.mcpResult(text, failed)
  if (failed) throw new FunctionError(one.name, text)
  return parsed(text)
}

/** Python set and frozenset constructors deduplicate their inputs. */
function allowSetDuplicates(schema: JsonValue): void {
  if (Array.isArray(schema)) {
    for (const item of schema) allowSetDuplicates(item)
  } else if (schema && typeof schema === 'object') {
    if (schema.type === 'array') delete schema.uniqueItems
    for (const child of Object.values(schema)) allowSetDuplicates(child)
  }
}

/**
 * `schema` with each required property that has a default made optional, as
 * its command makes it: a call that leaves it out gets the default the
 * server applies, as Langfuse's MCP applies `limit`'s. Which properties have
 * one is read flattened, as the command reads it, so a property under
 * `allOf` or behind a `$ref` counts too; each is then dropped from the
 * `required` of every schema that makes up the object, in a copy, so every
 * other constraint and reference stays as the server wrote it.
 */
function optionalDefaults(schema: Record<string, JsonValue>): Record<string, JsonValue> {
  const flat = flattened(schema)
  const { required, properties } = flat
  if (!Array.isArray(required) || !isRecord(properties)) return schema
  const relaxed = new Set(
    required.filter((key): key is string => {
      const prop = typeof key === 'string' ? properties[key] : undefined
      return isRecord(prop) && Object.hasOwn(prop, 'default')
    }),
  )
  if (relaxed.size === 0) return schema
  const copied = structuredClone(schema)
  for (const part of composing(copied)) {
    const wanted = part.required
    if (Array.isArray(wanted))
      part.required = wanted.filter((key) => typeof key !== 'string' || !relaxed.has(key))
  }
  return copied
}

/**
 * The schemas that make up `root`'s object, as `flattened` merges them:
 * itself, each `allOf` member and each local `$ref` target among them. A
 * target is copied in place of the reference that reaches it (`allOf` of the
 * copy), so relaxing it leaves the one a nested property may also reference
 * as written; a reference back to one the walk came through stays a
 * reference. `root` is a copy of the schema, changed here.
 */
function composing(root: Record<string, JsonValue>): Record<string, JsonValue>[] {
  const found: Record<string, JsonValue>[] = []
  const stack: [Record<string, JsonValue>, ReadonlySet<string>][] = [[root, new Set()]]
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [part] = top
    let through = top[1]
    found.push(part)
    const ref = part.$ref
    const target = localTarget(root, ref) as JsonValue | undefined
    if (typeof ref === 'string' && !through.has(ref) && isRecord(target)) {
      delete part.$ref
      const members = Array.isArray(part.allOf) ? part.allOf : []
      part.allOf = [...members, structuredClone(target)]
      through = new Set([...through, ref])
    }
    const members = part.allOf
    if (Array.isArray(members))
      for (const member of members) if (isRecord(member)) stack.push([member, through])
  }
  return found
}

/** Run one operation and return its text, or an MCP result that holds the file it is, and its failure flag. */
export async function invokeFunction(
  one: ToolFunction,
  given: Readonly<Record<string, JsonValue>>,
  shell: (
    line: string,
    cliCall?: CLIInvocation,
  ) => Promise<Pick<IOResult, 'stdout' | 'stderr' | 'exitCode'>>,
): Promise<[string | Record<string, JsonValue>, boolean]> {
  let argv: string[]
  try {
    await one.validateArguments(given)
    argv = one.argv(given)
  } catch (error) {
    return [`${one.words.join(' ')}: ${(error as Error).message}`, true]
  }
  const io = await shell(shellJoin(argv), one.owner ? { activity: one.owner, argv } : undefined)
  const printed = await materialize(io.stdout)
  const failed = io.exitCode !== 0
  if (!failed && one.kind === 'openapi' && answerText('', printed) === null)
    return [
      fileResult({ url: `tool:${one.name}`, mediaType: typeOfFile(printed), data: printed }),
      false,
    ]
  const out = DEC.decode(printed)
  const err = DEC.decode(await materialize(io.stderr))
  const said = failed ? err || out : out
  return [said.endsWith('\n') ? said.slice(0, -1) : said, failed]
}

/** A file an API answered with, as an MCP result carries one. */
function fileResult({ url, mediaType, data }: OpenAPIFile): Record<string, JsonValue> {
  const blob = encodeBase64(data)
  const [kind = ''] = mediaType.split('/')
  const block: JsonValue = ['image', 'audio'].includes(kind)
    ? { type: kind, data: blob, mimeType: mediaType }
    : { type: 'resource', resource: { uri: url, mimeType: mediaType, blob } }
  return { content: [block], isError: false }
}

/** The block of a file an API answered with; null for any other result. */
function fileOf(fn: ToolFunction, result: Readonly<Record<string, JsonValue>>): JsonValue {
  const [block] = Array.isArray(result.content) ? result.content : []
  return !fn.mcpTool && isRecord(block) && block.type !== 'text' ? block : null
}

/** What a content block reads as text: its own text, or for a file its type and size. */
function blockText(block: JsonValue): string | null {
  if (!isRecord(block)) return null
  const held = isRecord(block.resource) ? block.resource : block
  if (typeof held.text === 'string') return held.text
  const data = held.blob ?? held.data
  if (typeof data !== 'string') return null
  const bytes = Math.floor((data.replace(/=+$/, '').length * 3) / 4)
  return `${typeof held.mimeType === 'string' ? held.mimeType : 'file'}, ${String(bytes)} bytes`
}

/** Render a text preview for clients that only consume text. */
export function mcpText(result: Readonly<Record<string, JsonValue>>): string {
  const parts: string[] = []
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      const text = blockText(item)
      if (text !== null) parts.push(text)
    }
  }
  if (!parts.length && result.structuredContent !== undefined)
    return compactJsonText(result.structuredContent)
  return parts.join('\n').replace(/\n$/, '')
}

function failure(message: string): Record<string, JsonValue> {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** A Boolean switch only expresses true or false. Keep null switches out of
 * the CLI grammar because parsing --flag=null loses the value. */
function policyWords(
  fn: ToolFunction,
  args: Readonly<Record<string, JsonValue>>,
): { words: string[]; nulls: string[] } {
  const nulls: string[] = []
  if (fn.lower === jsonWords) return { words: jsonWords(args), nulls }
  const properties = fn.inputSchema.properties
  const keys =
    properties && typeof properties === 'object' && !Array.isArray(properties) ? properties : {}
  const entries = Object.entries(args)
  const options = Object.fromEntries(entries.filter(([key]) => Object.hasOwn(keys, key)))
  const extra = entries.filter(([key]) => !Object.hasOwn(keys, key))
  const hasNull = Object.values(options).some(
    (value) => value === null || (Array.isArray(value) && value.includes(null)),
  )
  const words = hasNull
    ? flagWords(flagInputs(fn.inputSchema, fn.operation), {}, [], options, new Set(), nulls)
    : fn.lower(options)
  if (extra.length) words.push(compactJsonText(Object.fromEntries(extra)))
  return { words, nulls }
}

async function invokeStructured(
  install: ToolInstall,
  fn: ToolFunction,
  payload: Record<string, JsonValue>,
  ids: IdSource,
  signal?: AbortSignal,
): Promise<Record<string, JsonValue>> {
  const source = sourceOf(install)
  const { client } = install
  const { operation, mcpTool: tool } = fn
  try {
    if (
      source &&
      'tools' in source &&
      client instanceof MCPClient &&
      tool &&
      source.tools.includes(tool)
    ) {
      const schema = tool.definition?.outputSchema
      const result = await client.callTool(tool.name, payload, signal, schema)
      return result as Record<string, JsonValue>
    }
    if (
      source &&
      'document' in source &&
      client instanceof GraphQLClient &&
      operation &&
      'selection' in operation &&
      source.operations.includes(operation)
    ) {
      const { data, errors } = await client.execute(operation, payload, signal)
      const result = await fn.mcpResult(data, false)
      if (errors === null) return result
      const content = [...(result.content as JsonValue[]), { type: 'text', text: errors }]
      return { ...result, content, isError: true }
    }
    if (
      source &&
      'operations' in source &&
      !('document' in source) &&
      client instanceof OpenAPIClient &&
      operation &&
      'method' in operation &&
      source.operations.includes(operation)
    ) {
      const answer = await client.execute(operation, payload, signal, ids)
      return typeof answer === 'string' ? await fn.mcpResult(answer, false) : fileResult(answer)
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (error instanceof GraphQLRequestError || error instanceof OpenAPIRequestError)
      return failure(`${fn.words.at(-1) ?? fn.name}: ${error.message}`)
    throw error
  }
  return failure(`${fn.name}: tool unavailable`)
}

/** Apply the line deadline to a direct call. A program already has one. */
export async function directStructured(
  registry: MountRegistry,
  session: SessionState,
  fn: ToolFunction,
  args: Readonly<Record<string, JsonValue>>,
  cancel: AbortSignal,
): Promise<Record<string, JsonValue>> {
  if (cancel.aborted) throw makeAbortError(cancel)
  const seconds = underCeiling(
    lineTimeout(registry.commandLimits, session.commandLimits),
    registry.ceilings.maxLineSeconds,
  )
  const expiry = new AbortController()
  const signal = AbortSignal.any([cancel, expiry.signal])
  const disarm =
    seconds === null
      ? undefined
      : atDeadline(seconds, () => {
          expiry.abort()
        })
  try {
    const result = await runCancellable(callStructured(registry, session, fn, args, signal), signal)
    if (signal.aborted) throw makeAbortError(signal)
    return result
  } catch (error) {
    if (hasAborted(cancel)) throw makeAbortError(cancel)
    if (expiry.signal.aborted && seconds !== null)
      return failure(new CommandTimeoutError(LINE_NAME, seconds).message)
    throw error
  } finally {
    disarm?.()
  }
}

/** Check the CLI's policy facts and send the original arguments. */
async function callStructured(
  registry: MountRegistry,
  session: SessionState,
  fn: ToolFunction,
  args: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<Record<string, JsonValue>> {
  const [name = ''] = fn.words
  const install = registry.tools.registration(name)
  if (!install || install.activity !== fn.owner) return failure(`${fn.name}: tool unavailable`)
  const client = install.client
  const kind = fn.mcpTool ? 'MCP' : 'tool'
  const denied = failure(`${fn.name}: Permission denied`)
  if (!allowed(session, registry, session.cwd, fn.words, false, true)) return denied
  const release = install.activity.acquire()
  try {
    const { policies } = registry
    const { sessionId } = session
    const views = policies.views?.(sessionId, session)
    let payload: Record<string, JsonValue>
    let tokens: string[]
    let nulls: string[]
    try {
      payload = structuredClone(args)
      await fn.validateArguments(payload)
      const options = policyWords(fn, payload)
      tokens = [...fn.words, ...options.words]
      nulls = options.nulls
    } catch (error) {
      logger.debug?.('Invalid tool arguments', error instanceof Error ? error.name : 'Error')
      return failure(`${fn.name}: invalid ${kind} arguments`)
    }
    const argv = tokens.slice(1)
    const cliLeaf = hasCliLeaf(install, fn.words[1] ?? '')
    let grammar = registry
    if (cliLeaf && install.shellEnabled === false) {
      grammar = Object.create(registry, {
        tools: { value: registry.tools.forCall(install) },
      }) as MountRegistry
    }
    const reading = cliLeaf ? readLine(grammar, name, argv, argv, session.cwd) : null
    if (
      reading &&
      (!reading.read ||
        reading.program.length !== fn.words.length ||
        reading.program.some((word, i) => word !== fn.words[i]))
    )
      return denied
    const words = reading ? contextWords(name, reading, []) : []
    let read: CommandRead = reading?.read ?? {
      path: fn.words,
      flags: [],
      operands: tokens.slice(-1),
    }
    if (nulls.length) {
      for (const flag of nulls) {
        const text = `${flag}=null`
        words.push(new CommandWord(text, WordKind.OPTION, flag))
        tokens.push(text)
        argv.push(text)
      }
      read = {
        ...read,
        flags: [...read.flags, ...nulls.map((name) => ({ name, values: ['null'] }))],
      }
    }
    const line = shellJoin(tokens)
    const ctx: CommandContext = {
      command: name,
      paths: [],
      argv,
      cwd: session.cwd,
      line,
      sessionId,
      tokens,
      program: fn.words,
      words,
      read,
      write: !fn.readOnly,
      ...views,
    }
    if (await resolved(ctx, await policies.preCommand(ctx), registry, signal, null)) return denied
    const route = { line, commands: [ctx], sessionId, ...views }
    const [action] = await policies.preExecute(route, true)
    if (action?.kind === 'ask') {
      if (await registry.decisions.resolve(...opQuestion(route, action), signal)) return denied
    } else if (action) return denied
    let result: Record<string, JsonValue>
    try {
      result = await bindCaller({ ...currentCaller(), command: name, invocation: ctx }, () =>
        runWithEgress(
          registry.networkOf(session.network),
          policies,
          () => invokeStructured(install, fn, payload, session.ids, signal),
          sessionId,
        ),
      )
    } catch (error) {
      if (signal?.aborted || error instanceof MemoryExhausted) throw error
      logger.debug?.('Tool call failed', error instanceof Error ? error.name : 'Error')
      return failure(`${fn.name}: ${kind} call failed`)
    } finally {
      if (ctx.write) await registry.dropCaches(client)
    }
    const exitCode = result.isError === true ? 1 : 0
    const stderr = exitCode ? mcpText(result) : ''
    const errors = new TextEncoder().encode(stderr)
    if (await postCommandGate(policies, { ...ctx, exitCode, stderr, records: [] }, null, signal))
      return denied
    const output = new TextEncoder().encode(compactJsonText(result))
    const [refused, policyLimit] = await postExecuteGate(
      policies,
      {
        ...route,
        producer: { command: name, prefixes: [], declared: null },
        exitCode,
        output,
        stderr: errors,
        results: new ExecutionNode({ command: line, stderr: errors, exitCode }).toDict(),
      },
      null,
      signal,
    )
    if (refused) return denied
    const configured = resolveLimit(
      name,
      [],
      null,
      null,
      registry.commandLimits,
      session.commandLimits,
    )
    const limit = Limit.aggr([configured, policyLimit])
    if (limit) {
      // JSON escapes newlines. Bound the wire bytes and the displayed lines
      // separately, refusing a partial MCP envelope.
      if (limit.maxBytes !== null && output.length > limit.maxBytes)
        return failure(`${fn.name}: ${kind} result exceeds output limit`)
      if (limit.maxLines !== null) {
        const text = new TextEncoder().encode(mcpText(result))
        const [capped] = await guardOutput(text, null, exitCode, limit)
        if (!(capped instanceof Uint8Array) || capped.length !== text.length)
          return failure(`${fn.name}: ${kind} result exceeds output limit`)
      }
    }
    return result
  } finally {
    release()
  }
}

/** Check the current registration and command policy at lookup time. */
export function functionVisible(
  registry: MountRegistry,
  session: SessionState,
  fn: ToolFunction,
): boolean {
  const install = registry.tools.registration(fn.words[0] ?? '')
  return (
    install !== undefined &&
    install.activity === fn.owner &&
    allowed(session, registry, session.cwd, fn.words, false, true)
  )
}

/** Keep live registrations on the same permitted paths as SKILL.md. */
export function visibleFunctions(
  registry: MountRegistry,
  session: SessionState,
  functions: ReadonlyMap<string, ToolFunction>,
): Map<string, ToolFunction> {
  const visible = new Map<string, ToolFunction>()
  for (const [name, fn] of functions) {
    if (functionVisible(registry, session, fn)) visible.set(name, fn)
  }
  return visible
}

/** Bind calls to the shell and discovery to the session's visible catalog. */
export function boundFunctions(
  registry: MountRegistry,
  session: SessionState,
  shell: CLIShell,
  python: boolean,
): { functions: Record<string, FunctionCall>; catalog?: () => JsonValue } {
  const calls = Object.create(null) as Record<string, FunctionCall>
  const codex = registry.codeMode === 'codex'
  const entries = visibleFunctions(
    registry,
    session,
    compiledTools(registry.tools).resolve(codex ? 'codex' : 'code'),
  )
  const functions = python ? pythonFunctions(entries) : entries
  for (const [name, one] of functions) calls[name] = bound(one, shell, registry, session)
  const visible = () => visibleFunctions(registry, session, functions)
  const found = python || !codex ? definitions : search
  calls.tool_search = (given) =>
    operationSpan(
      'tool.call',
      toolAttributes('tool_search', session.sessionId),
      (span) => {
        toolInput(span, given)
        const answer = found(visible(), given)
        toolOutput(span, answer)
        return Promise.resolve(answer)
      },
      registry.observer,
    )
  if (!codex) return { functions: calls }
  // Monty copies nested schemas into the guest only when it resolves ALL_TOOLS.
  return {
    functions: calls,
    catalog: () => (python ? listing(visible(), false) : catalog(visible())),
  }
}

function bound(
  one: ToolFunction,
  shell: CLIShell,
  registry: MountRegistry,
  session: SessionState,
): FunctionCall {
  const mode = registry.codeMode
  return (given, signal) =>
    toolSpan(
      registry.recordClock,
      'tool.call',
      toolAttributes(one, session.sessionId),
      async (span, fail) => {
        toolInput(span, given)
        let answer: JsonValue
        if (!one.operation) {
          answer = await callFunction(one, given, shell, mode, signal)
        } else {
          const result = await callStructured(registry, session, one, given, signal)
          if (mode === 'codex') {
            answer = { isError: false, ...result }
          } else {
            if (result.isError === true) throw new FunctionError(one.name, mcpText(result))
            answer =
              one.mcpTool && result.structuredContent !== undefined
                ? result.structuredContent
                : (fileOf(one, result) ?? parsed(mcpText(result)))
          }
        }
        if (mode === 'codex' && isRecord(answer) && answer.isError === true) {
          fail()
        }
        toolOutput(span, answer)
        return answer
      },
      registry.observer,
      signal,
    )
}
