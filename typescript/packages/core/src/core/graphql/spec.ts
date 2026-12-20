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
  OperationTypeNode,
  type DocumentNode,
  type FieldNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type TypeNode,
} from 'graphql/language/ast.js'
import { Kind } from 'graphql/language/kinds.js'
import { parse } from 'graphql/language/parser.js'
import { visit } from 'graphql/language/visitor.js'
import {
  type GraphQLOutputType,
  isEnumType,
  isListType,
  isNonNullType,
} from 'graphql/type/definition.js'
import { buildSchema } from 'graphql/utilities/buildASTSchema.js'
import { TypeInfo, visitWithTypeInfo } from 'graphql/utilities/TypeInfo.js'
import { validate } from 'graphql/validation/validate.js'
import { valueFromASTUntyped } from 'graphql/utilities/valueFromASTUntyped.js'

import type { JsonValue } from '../../types.ts'
import { slug } from '../../utils/naming.ts'
import { GraphQLSpecError } from './errors.ts'
import type { GraphQLOperation, GraphQLSource } from './types.ts'

const SCALARS = new Map([
  ['String', 'string'],
  ['ID', 'string'],
  ['Int', 'integer'],
  ['Float', 'number'],
  ['Boolean', 'boolean'],
])

/** Each GraphQL type, including each list element, is nullable unless marked !. */
function typeSchema(node: TypeNode, flags: boolean): Record<string, JsonValue> {
  const nonNull = node.kind === Kind.NON_NULL_TYPE
  const inner = nonNull ? node.type : node
  if (inner.kind === Kind.LIST_TYPE) {
    return {
      type: nonNull ? 'array' : ['array', 'null'],
      items: typeSchema(inner.type, flags),
    }
  }
  if (inner.name.value === 'ID' && !flags) {
    return { type: nonNull ? ['string', 'integer'] : ['string', 'integer', 'null'] }
  }
  const scalar = SCALARS.get(inner.name.value)
  if (scalar === undefined) return nonNull ? { not: { type: 'null' } } : {}
  return { type: nonNull ? scalar : [scalar, 'null'] }
}

function inputSchema(query: OperationDefinitionNode, flags: boolean): Record<string, JsonValue> {
  const properties = Object.create(null) as Record<string, JsonValue>
  const required: string[] = []
  for (const variable of query.variableDefinitions ?? []) {
    const name = variable.variable.name.value
    if (Object.hasOwn(properties, name)) throw new GraphQLSpecError('duplicate GraphQL variable')
    const schema = typeSchema(variable.type, flags)
    if (variable.defaultValue !== undefined) {
      schema.default = valueFromASTUntyped(variable.defaultValue) as JsonValue
    } else if (variable.type.kind === Kind.NON_NULL_TYPE) {
      required.push(name)
    }
    properties[name] = schema
  }
  const result: Record<string, JsonValue> = { type: 'object', properties }
  if (required.length) result.required = required
  return result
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

/** Collect the validated field types once, before expanding fragments. */
class ResultTypes {
  private readonly types = new Map<FieldNode, GraphQLOutputType>()
  private readonly fragments = new Map<string, SelectionSetNode>()
  private remaining = 10_000

  constructor(document: DocumentNode, sdl: unknown) {
    if (typeof sdl !== 'string') throw new GraphQLSpecError('invalid GraphQL schema')
    checkValidationWork(document)
    let schema
    let errors
    try {
      schema = buildSchema(sdl, { noLocation: true })
      errors = validate(schema, document)
    } catch {
      throw new GraphQLSpecError('invalid GraphQL schema')
    }
    if (errors.length) throw new GraphQLSpecError('GraphQL document does not match schema')
    const info = new TypeInfo(schema)
    visit(
      document,
      visitWithTypeInfo(info, {
        FragmentDefinition: (node) => {
          this.fragments.set(node.name.value, node.selectionSet)
        },
        Field: (node) => {
          const field = info.getType()
          if (field != null) this.types.set(node, field)
        },
      }),
    )
  }

  private charge(count: number): void {
    this.remaining -= count
    if (this.remaining < 0) throw new GraphQLSpecError('GraphQL result schema is too large')
  }

  /** Merge selections by response key, including conditional fields as optional. */
  properties(groups: SelectionSetNode[]): Record<string, JsonValue> {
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
        const fragment = this.fragments.get(node.name.value)
        if (fragment === undefined)
          throw new GraphQLSpecError('GraphQL document does not match schema')
        pending.push(...[...fragment.selections].reverse())
      }
    }
    const properties = Object.create(null) as Record<string, JsonValue>
    for (const [key, nodes] of fields) {
      const [first] = nodes
      const field = first && this.types.get(first)
      if (field === undefined) throw new GraphQLSpecError('GraphQL document does not match schema')
      properties[key] = this.result(field, nodes)
    }
    return properties
  }

  private result(field: GraphQLOutputType, nodes: FieldNode[]): Record<string, JsonValue> {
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

function outputSchema(
  query: OperationDefinitionNode,
  types: ResultTypes | null,
): Record<string, JsonValue> | null {
  if (types !== null) {
    try {
      return { type: 'object', properties: types.properties([query.selectionSet]) }
    } catch (error) {
      if (error instanceof RangeError)
        throw new GraphQLSpecError('GraphQL result schema is too deep')
      throw error
    }
  }
  const properties = Object.create(null) as Record<string, JsonValue>
  for (const field of query.selectionSet.selections) {
    if (field.kind === Kind.FIELD) {
      const key = (field.alias ?? field.name).value
      properties[key] = field.name.value === '__typename' ? { type: 'string' } : {}
    }
  }
  return Object.keys(properties).length ? { type: 'object', properties } : null
}

/** Read named queries locally, optionally checking them against a schema. */
export function buildSource(document: string, schemaSdl?: unknown): GraphQLSource {
  let parsed
  try {
    parsed = parse(document, { noLocation: true })
  } catch {
    throw new GraphQLSpecError('invalid GraphQL document')
  }

  const types = schemaSdl == null ? null : new ResultTypes(parsed, schemaSdl)
  const operations: GraphQLOperation[] = []
  const fragments = new Set<string>()
  const commands = new Set<string>()
  for (const definition of parsed.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      const fragment = definition.name.value
      if (fragments.has(fragment)) throw new GraphQLSpecError('duplicate GraphQL fragment')
      fragments.add(fragment)
      continue
    }
    if (
      definition.kind !== Kind.OPERATION_DEFINITION ||
      definition.operation !== OperationTypeNode.QUERY
    ) {
      throw new GraphQLSpecError('only GraphQL queries and fragments are supported')
    }
    if (definition.name === undefined) throw new GraphQLSpecError('GraphQL queries must be named')
    const operationId = definition.name.value
    const name = slug(operationId)
    if (!name) throw new GraphQLSpecError('GraphQL query has no command name')
    if (commands.has(name)) throw new GraphQLSpecError('duplicate GraphQL query command')
    commands.add(name)
    operations.push({
      name,
      operationId,
      description: `GraphQL query ${operationId}`,
      inputSchema: inputSchema(definition, false),
      flagSchema: inputSchema(definition, true),
      outputSchema: outputSchema(definition, types),
    })
  }
  if (!operations.length) throw new GraphQLSpecError('a named GraphQL query is required')
  return { document, operations, ...(typeof schemaSdl === 'string' ? { schemaSdl } : {}) }
}
