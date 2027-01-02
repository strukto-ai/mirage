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

import {
  isNode,
  OperationTypeNode,
  type DefinitionNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type TypeNode,
} from 'graphql/language/ast.js'
import { Kind } from 'graphql/language/kinds.js'
import { parse } from 'graphql/language/parser.js'
import { print } from 'graphql/language/printer.js'
import { TokenKind } from 'graphql/language/tokenKind.js'
import { visit } from 'graphql/language/visitor.js'
import {
  type GraphQLArgument,
  type GraphQLOutputType,
  isEnumType,
  isInputType,
  isListType,
  isNonNullType,
} from 'graphql/type/definition.js'
import type { GraphQLSchema } from 'graphql/type/schema.js'
import { TypeInfo, visitWithTypeInfo } from 'graphql/utilities/TypeInfo.js'
import { validate } from 'graphql/validation/validate.js'
import { valueFromASTUntyped } from 'graphql/utilities/valueFromASTUntyped.js'

import { JsonMemory } from '../../io/memory.ts'
import type { JsonObject, JsonValue } from '../../types.ts'
import { slug, UniqueNames } from '../../utils/naming.ts'
import { getLogger } from '../../utils/log.ts'
import { asObject } from '../../utils/records.ts'
import { HTTP_URL } from '../api/constants.ts'
import { MAX_INLINE_NODES, MAX_SPEC_NODES } from '../openapi/constants.ts'
import { readSchemas, type SchemaReader, TooLarge } from '../openapi/schema.ts'
import {
  FIELDS_CHARS,
  MAX_ANSWER_NODES,
  MAX_OPERATIONS,
  RESERVED_SELECT,
  SCALARS,
  SELECT,
} from './constants.ts'
import { GraphQLSpecError } from './errors.ts'
import { type Generated, generated, type RootField, rootFields } from './generate.ts'
import { defaultOf, inputTypes, nullable, scalarInput, typeReference } from './schema.ts'
import type { GraphQLOperation, GraphQLSource } from './types.ts'

const logger = getLogger('mirage.core.graphql.spec')

const TOO_LARGE =
  'the selected operations take more memory than is left; narrow them with operations'

/** What a schema says of the operations read against it. */
interface Typed {
  readonly schema: GraphQLSchema
  /** Its input types as JSON Schemas (`inputTypes`). */
  readonly inputs: JsonObject
  /** The schema nodes the operations' inputs may still take together. */
  readonly budget: { left: number }
}

function typed(schema: GraphQLSchema): Typed {
  return { schema, inputs: inputTypes(schema), budget: { left: MAX_SPEC_NODES } }
}

/** The JSON Schema of a variable's type, null aside; one the schema does not have takes any value but null. */
function typeSchema(node: TypeNode, schema: GraphQLSchema | undefined): JsonObject {
  if (node.kind === Kind.NON_NULL_TYPE) return typeSchema(node.type, schema)
  if (node.kind === Kind.LIST_TYPE) {
    const items = typeSchema(node.type, schema)
    return {
      type: 'array',
      items: node.type.kind === Kind.NON_NULL_TYPE ? items : nullable(items),
    }
  }
  const name = node.name.value
  const type = schema?.getType(name)
  return scalarInput(name) ?? (isInputType(type) ? typeReference(type) : { not: { type: 'null' } })
}

/** One place an operation passes a variable to. */
interface Use {
  /** The argument it is; null where it is part of a value. */
  readonly argument: GraphQLArgument | null
  readonly nonNull: boolean
}

/** Every place an operation and its fragments pass each variable to. */
function usesOf(
  definitions: readonly DefinitionNode[],
  schema: GraphQLSchema,
): ReadonlyMap<string, readonly Use[]> {
  const uses = new Map<string, Use[]>()
  const info = new TypeInfo(schema)
  const visitor = visitWithTypeInfo(info, {
    VariableDefinition: () => false,
    Variable: ({ name }, _key, parent) => {
      const whole = isNode(parent) && parent.kind === Kind.ARGUMENT
      const argument = whole ? (info.getArgument() ?? null) : null
      const found = uses.get(name.value) ?? []
      uses.set(name.value, found)
      found.push({ argument, nonNull: isNonNullType(info.getInputType()) })
    },
  })
  for (const definition of definitions) visit(definition, visitor)
  return uses
}

/** What a variable left out comes to, where that is the same in every place it goes. */
function defaultIn(uses: readonly Use[]): JsonObject {
  const [first, ...others] = uses.map(({ argument }) => defaultOf(argument?.defaultValue))
  const text = JSON.stringify(first)
  return others.every((other) => JSON.stringify(other) === text) ? (first ?? {}) : {}
}

/**
 * An operation's variables as one object, each described by its own text or
 * that of an argument it is. Where that takes more than `MAX_INLINE_NODES`
 * each type is only named.
 */
function inputSchema(
  operation: OperationDefinitionNode,
  fragments: readonly FragmentDefinitionNode[],
  types: Typed | null,
): Record<string, JsonValue> {
  const uses = types === null ? new Map() : usesOf([operation, ...fragments], types.schema)
  const budget = types?.budget ?? { left: MAX_SPEC_NODES }
  if (budget.left < 0)
    throw new GraphQLSpecError(
      `the selected operations' inputs expand past ${String(MAX_SPEC_NODES)} nodes; narrow them with operations`,
    )
  const make = (reader: SchemaReader): Record<string, JsonValue> => {
    const properties: [string, JsonObject][] = []
    const required: string[] = []
    for (const variable of operation.variableDefinitions ?? []) {
      const name = variable.variable.name.value
      if (properties.some(([known]) => known === name))
        throw new GraphQLSpecError('duplicate GraphQL variable')
      const places = (uses.get(name) ?? []) as readonly Use[]
      const nonNull = variable.type.kind === Kind.NON_NULL_TYPE
      const read = reader.read(typeSchema(variable.type, types?.schema))
      const schema = nonNull || places.some((use) => use.nonNull) ? read : nullable(read)
      const argument = places.find((use) => use.argument !== null)?.argument
      const text = variable.description?.value ?? argument?.description ?? ''
      if (text !== '') schema.description = text
      if (variable.defaultValue !== undefined) {
        schema.default = valueFromASTUntyped(variable.defaultValue)
      } else if (nonNull) required.push(name)
      else Object.assign(schema, defaultIn(places))
      properties.push([name, schema])
    }
    const defs = reader.definitions()
    return {
      type: 'object',
      properties: Object.fromEntries(properties),
      ...(required.length > 0 ? { required } : {}),
      ...(Object.keys(defs).length > 0 ? { $defs: defs } : {}),
    } as Record<string, JsonValue>
  }
  for (const inputs of [types?.inputs ?? {}, {}]) {
    try {
      return readSchemas(inputs, 'readOnly', budget, MAX_INLINE_NODES, make)
    } catch (error) {
      if (!(error instanceof TooLarge)) throw error
      logger.debug?.(`naming the types of an operation's inputs: ${error.message}`)
    }
  }
  throw new GraphQLSpecError(
    `GraphQL operation '${operation.name?.value ?? ''}' has too many variables`,
  )
}

/** Bound pairwise checks before validation. Count response names across
 * scopes and all fragment spreads together, without following spreads. */
function checkValidationWork(document: DocumentNode): void {
  const counts = new Map<string, number>()
  let remaining = 25_000
  const charge = (key: string): void => {
    const prior = counts.get(key) ?? 0
    remaining -= prior
    if (remaining < 0) throw new GraphQLSpecError('GraphQL validation comparison limit exceeded')
    counts.set(key, prior + 1)
  }
  visit(document, {
    Field: (node) => {
      charge((node.alias ?? node.name).value)
    },
    FragmentSpread: () => {
      charge('')
    },
  })
}

/** Check a document against a schema. Throws GraphQLSpecError with the first thing wrong. */
function checkDocument(document: DocumentNode, schema: GraphQLSchema): void {
  checkValidationWork(document)
  let errors
  try {
    errors = validate(schema, document)
  } catch {
    throw new GraphQLSpecError('invalid GraphQL schema')
  }
  const [first] = errors
  if (first !== undefined)
    throw new GraphQLSpecError(`GraphQL document does not match schema: ${first.message}`)
}

/** An answer whose description would take more than `MAX_ANSWER_NODES`. */
class AnswerTooLarge extends Error {}

/** Collect the field types once, before expanding fragments. */
class ResultTypes {
  private readonly types = new Map<FieldNode, GraphQLOutputType>()
  private remaining = MAX_ANSWER_NODES

  constructor(
    document: DocumentNode,
    schema: GraphQLSchema,
    private readonly fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  ) {
    const info = new TypeInfo(schema)
    visit(
      document,
      visitWithTypeInfo(info, {
        Field: (node) => {
          const field = info.getType()
          if (field != null) this.types.set(node, field)
        },
      }),
    )
  }

  /** What one operation's answer holds; null where it takes too much to say. */
  answer(operation: OperationDefinitionNode): Record<string, JsonValue> | null {
    this.remaining = MAX_ANSWER_NODES
    try {
      return { type: 'object', properties: this.properties([operation.selectionSet]) }
    } catch (error) {
      if (!(error instanceof AnswerTooLarge || error instanceof RangeError)) throw error
      logger.debug?.(`leaving out the schema of an answer: ${error.message}`)
      return null
    }
  }

  private charge(count: number): void {
    this.remaining -= count
    if (this.remaining < 0) throw new AnswerTooLarge('it asks for too many fields')
  }

  /** Merge selections by response key, including conditional fields as optional. */
  private properties(groups: readonly SelectionSetNode[]): Record<string, JsonValue> {
    const fields = new Map<string, FieldNode[]>()
    const seen = new Set<string>()
    const pending = groups.flatMap((group) => group.selections).reverse()
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      this.charge(1)
      if (node.kind === Kind.FIELD) {
        const key = (node.alias ?? node.name).value
        const nodes = fields.get(key)
        if (nodes) nodes.push(node)
        else fields.set(key, [node])
      } else if (node.kind === Kind.INLINE_FRAGMENT) {
        pending.push(...[...node.selectionSet.selections].reverse())
      } else if (!seen.has(node.name.value)) {
        seen.add(node.name.value)
        const spread = this.fragments.get(node.name.value)?.selectionSet.selections ?? []
        pending.push(...[...spread].reverse())
      }
    }
    return Object.fromEntries(
      [...fields].map(([key, nodes]) => {
        const field = nodes[0] && this.types.get(nodes[0])
        return [key, field === undefined ? {} : this.result(field, nodes)]
      }),
    )
  }

  private result(field: GraphQLOutputType, nodes: readonly FieldNode[]): Record<string, JsonValue> {
    const nonNull = isNonNullType(field)
    const inner = nonNull ? field.ofType : field
    const result: Record<string, JsonValue> = {}
    let kind: string
    if (isListType(inner)) {
      this.charge(1)
      kind = 'array'
      result.items = this.result(inner.ofType, nodes)
    } else if (isEnumType(inner)) {
      this.charge(inner.getValues().length)
      kind = 'string'
      result.enum = [...inner.getValues().map((value) => value.name), ...(nonNull ? [] : [null])]
    } else {
      const groups = nodes.flatMap((node) => node.selectionSet ?? [])
      if (groups.length) {
        kind = 'object'
        result.properties = this.properties(groups)
      } else {
        const scalar = SCALARS.get(inner.name)
        if (scalar === undefined) return nonNull ? { not: { type: 'null' } } : {}
        kind = scalar
      }
    }
    result.type = nonNull ? kind : [kind, 'null']
    return result
  }
}

/** The top-level keys of an operation's answer, when no schema says more. */
function answerKeys(operation: OperationDefinitionNode): Record<string, JsonValue> | null {
  const properties: [string, JsonValue][] = []
  for (const field of operation.selectionSet.selections) {
    if (field.kind !== Kind.FIELD) continue
    const key = (field.alias ?? field.name).value
    properties.push([key, field.name.value === '__typename' ? { type: 'string' } : {}])
  }
  if (properties.length === 0) return null
  return { type: 'object', properties: Object.fromEntries(properties) }
}

/** The comment lines right above a definition. */
function commentAbove(definition: DefinitionNode): string {
  const lines: string[] = []
  let token = definition.loc?.startToken
  for (let above = token?.prev; token != null && above != null; above = above.prev) {
    if (above.kind !== TokenKind.COMMENT || above.line !== token.line - 1) break
    lines.unshift(above.value.trim())
    token = above
  }
  return lines.join('\n').trim()
}

/** What an operation does: its own description, the comment above it, or what the schema says of the one field it asks for. */
function descriptionOf(operation: OperationDefinitionNode, schema: GraphQLSchema | null): string {
  const [field, ...others] = operation.selectionSet.selections
  const root = schema?.getRootType(operation.operation)
  const asked =
    field?.kind === Kind.FIELD && others.length === 0
      ? root?.getFields()[field.name.value]
      : undefined
  const texts = [operation.description?.value, commentAbove(operation), asked?.description]
  const said = texts.map((text) => text?.trim() ?? '').find((text) => text !== '')
  return said ?? `GraphQL ${operation.operation} ${operation.name?.value ?? ''}`
}

/** The fragments an operation uses, and those that they use, in the document's order. */
function usedFragments(
  operation: OperationDefinitionNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): FragmentDefinitionNode[] {
  const used = new Set<FragmentDefinitionNode>()
  const pending: DefinitionNode[] = [operation]
  for (let next = pending.pop(); next !== undefined; next = pending.pop())
    visit(next, {
      FragmentSpread: ({ name }) => {
        const fragment = fragments.get(name.value)
        if (fragment === undefined || used.has(fragment)) return
        used.add(fragment)
        pending.push(fragment)
      },
    })
  return [...used].sort((a, b) => (a.loc?.start ?? 0) - (b.loc?.start ?? 0))
}

/** Definitions as sent: without their descriptions, which older services refuse. */
function sentText(definitions: readonly DefinitionNode[]): string {
  return definitions
    .map((definition) =>
      visit(definition, { enter: (_node, key) => (key === 'description' ? null : undefined) }),
    )
    .map(print)
    .join('\n\n')
}

/** The operations `selected` names, by command or by their own name; every one when it is null. Throws GraphQLSpecError for a name none has, or more than `MAX_OPERATIONS`. */
function chosen<T>(
  all: readonly (readonly [string, string, T])[],
  selected: readonly string[] | null,
): (readonly [string, T])[] {
  const known = new Set(all.flatMap(([command, own]) => [command, own]))
  const wanted = new Set(selected)
  for (const name of wanted)
    if (!known.has(name)) throw new GraphQLSpecError(`no operation named '${name}'`)
  const kept = all.filter(
    ([command, own]) => selected === null || wanted.has(command) || wanted.has(own),
  )
  if (kept.length > MAX_OPERATIONS) {
    throw new GraphQLSpecError(
      `more than ${String(MAX_OPERATIONS)} operations selected; narrow them with operations`,
    )
  }
  return kept.map(([command, , one]) => [command, one])
}

/**
 * The named operations of a document, each typed by `schema` when there is
 * one. `selected` keeps those it names. Throws GraphQLSpecError for a document
 * that is not GraphQL, holds anything but named queries, mutations and
 * fragments, or does not match the schema, and for operations that take more
 * than the running workspace's budget has left.
 */
export function buildSource(
  document: string,
  schema: GraphQLSchema | null = null,
  selected: readonly string[] | null = null,
): GraphQLSource {
  let parsed
  try {
    parsed = parse(document)
  } catch (error) {
    throw new GraphQLSpecError(`invalid GraphQL document: ${(error as Error).message}`)
  }
  const fragments = new Map<string, FragmentDefinitionNode>()
  const named = new Map<string, [string, string, OperationDefinitionNode]>()
  for (const definition of parsed.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      const fragment = definition.name.value
      if (fragments.has(fragment)) throw new GraphQLSpecError('duplicate GraphQL fragment')
      fragments.set(fragment, definition)
      continue
    }
    if (
      definition.kind !== Kind.OPERATION_DEFINITION ||
      definition.operation === OperationTypeNode.SUBSCRIPTION
    ) {
      throw new GraphQLSpecError('only GraphQL queries, mutations and fragments are supported')
    }
    if (definition.name === undefined)
      throw new GraphQLSpecError('GraphQL operations must be named')
    const command = slug(definition.name.value)
    if (!command) throw new GraphQLSpecError('GraphQL operation has no command name')
    if (named.has(command)) throw new GraphQLSpecError('duplicate GraphQL operation command')
    named.set(command, [command, definition.name.value, definition])
  }
  if (named.size === 0) throw new GraphQLSpecError('a named GraphQL operation is required')
  if (schema !== null) checkDocument(parsed, schema)
  const types = schema === null ? null : typed(schema)
  const results = schema === null ? null : new ResultTypes(parsed, schema, fragments)
  const all = [...named.values()]
  const memory = new JsonMemory()
  const operations = chosen(all, selected).map(([name, definition]): GraphQLOperation => {
    const used = usedFragments(definition, fragments)
    const sent = sentText([definition, ...used])
    const input = inputSchema(definition, used, types)
    const output = results === null ? answerKeys(definition) : results.answer(definition)
    if (!memory.fits(sent, input, output)) throw new GraphQLSpecError(TOO_LARGE)
    return {
      name,
      operationId: definition.name?.value ?? '',
      description: descriptionOf(definition, schema),
      document: sent,
      selection: null,
      write: definition.operation === OperationTypeNode.MUTATION,
      inputSchema: input,
      outputSchema: output,
    }
  })
  return { document, operations }
}

/** What the `select` input of a generated operation says: how to fill it, what a call gets without it, and what else there is to ask for. */
function selectHelp(one: Generated): string {
  const others = [...one.further].map(([type, names]) => `${type} also has ${names.join(', ')}.`)
  const text = [
    'Fields to return, as GraphQL writes them: `id owner { name }`.',
    `Without it, \`${one.selection ?? ''}\`.`,
    ...others,
  ].join(' ')
  return text.length > FIELDS_CHARS ? `${text.slice(0, FIELDS_CHARS)}…` : text
}

/**
 * An operation for each query and mutation of the schema `endpoint` has: its
 * command is the field's name, its inputs are the field's arguments and the
 * fields to return. A mutation named as a query is `mutation-<name>`. Throws
 * as `buildSource`.
 */
export function generateSource(
  endpoint: string,
  schema: GraphQLSchema,
  selected: readonly string[] | null = null,
): GraphQLSource {
  const types = typed(schema)
  const all = rootFields(schema)
  const others = new UniqueNames(new Set(all.map((one) => slug(one.name))), '-')
  const given = new Set<string>()
  const named = all.map((one): [string, string, RootField] => {
    const own = slug(one.name) || one.kind
    const command = given.has(own) ? others.give(`${one.kind}-${own}`) : own
    given.add(command)
    return [command, one.name, one]
  })
  if (!named.length) throw new GraphQLSpecError('the GraphQL schema has no query or mutation')
  const memory = new JsonMemory()
  const operations = chosen(named, selected).map(([name, root]): GraphQLOperation => {
    const one = generated(root)
    const { document, selection } = one
    const parsed = parse(`${document} ${selection ?? ''} }`)
    const [definition] = parsed.definitions as [OperationDefinitionNode]
    const input = inputSchema(definition, [], types)
    const properties = asObject(input.properties)
    if (selection !== null) {
      const key = Object.hasOwn(properties, SELECT) ? RESERVED_SELECT : SELECT
      properties[key] = { type: 'string', description: selectHelp(one) }
    }
    const output = new ResultTypes(parsed, schema, new Map()).answer(definition)
    if (!memory.fits(document, selection, input, output)) throw new GraphQLSpecError(TOO_LARGE)
    return {
      name,
      operationId: root.name,
      description: descriptionOf(definition, schema),
      document: selection === null ? `${document} }` : document,
      selection,
      write: root.kind === 'mutation',
      inputSchema: input,
      outputSchema: output,
    }
  })
  return { document: endpoint, operations }
}

/** A generated operation read again from its own text; null for one that is not a query or mutation of one field, under the name that field gives it. */
function generatedAgain(saved: GraphQLOperation): GraphQLOperation | null {
  const { name, document, selection } = saved
  let definitions
  try {
    ;({ definitions } = parse(selection === null ? document : `${document} ${selection} }`))
  } catch (error) {
    logger.debug?.(`a saved operation is not GraphQL: ${String(error)}`)
    return null
  }
  const [operation, ...more] = definitions
  if (operation?.kind !== Kind.OPERATION_DEFINITION || more.length > 0) return null
  const { operation: kind, selectionSet } = operation
  const [field, ...others] = selectionSet.selections
  if (kind === OperationTypeNode.SUBSCRIPTION || field?.kind !== Kind.FIELD) return null
  const operationId = field.name.value
  if (others.length > 0 || field.alias !== undefined || operation.name?.value !== operationId)
    return null
  const command = slug(operationId) || kind
  const clashing = `${kind}-${command}`
  const counted = name.startsWith(`${clashing}-`) && /^\d+$/.test(name.slice(clashing.length + 1))
  if (name !== command && name !== clashing && !counted) return null
  return { ...saved, operationId, write: kind === OperationTypeNode.MUTATION }
}

/**
 * A source as a snapshot holds it, which anyone may have written. What each
 * operation sends, and whether it writes, is read again from the document, or
 * for an endpoint from the operation's own text, so that none does other than
 * what a policy is shown. `selected` keeps those it names. Throws
 * GraphQLSpecError for an operation its source does not have, and as
 * `buildSource`.
 */
export function savedSource(
  { document, operations }: GraphQLSource,
  selected: readonly string[] | null = null,
): GraphQLSource {
  const names = operations.map(({ name }) => name)
  const written = HTTP_URL.test(document)
    ? null
    : new Map(buildSource(document, null, names).operations.map((one) => [one.name, one]))
  const read = operations.map((saved): [string, string, GraphQLOperation] => {
    const own = written === null ? generatedAgain(saved) : written.get(saved.name)
    if (own == null) throw new GraphQLSpecError(`the source has no operation '${saved.name}'`)
    const { description, inputSchema, outputSchema } = saved
    return [own.name, own.operationId, { ...own, description, inputSchema, outputSchema }]
  })
  return { document, operations: chosen(read, selected).map(([, operation]) => operation) }
}
