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
  type OperationDefinitionNode,
  type TypeNode,
} from 'graphql/language/ast.js'
import { Kind } from 'graphql/language/kinds.js'
import { parse } from 'graphql/language/parser.js'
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

/** Typed flags express omission through required, never through null. */
function typeSchema(node: TypeNode): Record<string, JsonValue> {
  const inner = node.kind === Kind.NON_NULL_TYPE ? node.type : node
  if (inner.kind === Kind.LIST_TYPE) return { type: 'array', items: typeSchema(inner.type) }
  const scalar = SCALARS.get(inner.name.value)
  if (scalar !== undefined) return { type: scalar }
  if (node.kind === Kind.NON_NULL_TYPE) return { not: { type: 'null' } }
  return {}
}

/** An omitted variable keeps its server default even if no flag can send it. */
function flagDefault(schema: Record<string, JsonValue>, value: JsonValue): boolean {
  if (value === null) return !Object.keys(schema).length
  const items = schema.items
  if (typeof items !== 'object' || items === null || Array.isArray(items)) return true
  return Array.isArray(value) && value.every((item) => flagDefault(items, item))
}

function inputSchema(query: OperationDefinitionNode): Record<string, JsonValue> {
  const properties = Object.create(null) as Record<string, JsonValue>
  const required: string[] = []
  for (const variable of query.variableDefinitions ?? []) {
    const name = variable.variable.name.value
    if (Object.hasOwn(properties, name)) throw new GraphQLSpecError('duplicate GraphQL variable')
    const schema = typeSchema(variable.type)
    if (variable.defaultValue !== undefined) {
      const value = valueFromASTUntyped(variable.defaultValue) as JsonValue
      if (flagDefault(schema, value)) schema.default = value
    } else if (variable.type.kind === Kind.NON_NULL_TYPE) {
      required.push(name)
    }
    properties[name] = schema
  }
  const result: Record<string, JsonValue> = { type: 'object', properties }
  if (required.length) result.required = required
  return result
}

function outputSchema(query: OperationDefinitionNode): Record<string, JsonValue> | null {
  const properties = Object.create(null) as Record<string, JsonValue>
  for (const field of query.selectionSet.selections) {
    if (field.kind === Kind.FIELD) {
      const key = (field.alias ?? field.name).value
      properties[key] = field.name.value === '__typename' ? { type: 'string' } : {}
    }
  }
  return Object.keys(properties).length ? { type: 'object', properties } : null
}

/** Read named queries without a server schema or introspection. */
export function buildSource(document: string): GraphQLSource {
  let parsed
  try {
    parsed = parse(document, { noLocation: true })
  } catch {
    throw new GraphQLSpecError('invalid GraphQL document')
  }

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
      inputSchema: inputSchema(definition),
      outputSchema: outputSchema(definition),
    })
  }
  if (!operations.length) throw new GraphQLSpecError('a named GraphQL query is required')
  return { document, operations }
}
