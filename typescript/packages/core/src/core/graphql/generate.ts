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
  getNamedType,
  getNullableType,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLOutputType,
  isInterfaceType,
  isLeafType,
  isObjectType,
  isRequiredArgument,
  isUnionType,
} from 'graphql/type/definition.js'
import type { GraphQLSchema } from 'graphql/type/schema.js'
import { MAX_SELECTION_DEPTH } from './constants.ts'

/** The fields of a type a call can ask for with no argument, those the schema has retired left out. */
function askable(type: GraphQLNamedType): GraphQLField<unknown, unknown>[] {
  if (!isObjectType(type) && !isInterfaceType(type)) return []
  return Object.values(type.getFields()).filter(
    (field) => field.deprecationReason == null && !field.args.some(isRequiredArgument),
  )
}

/** A union's fields: what every member has under one name and type, asked for on each. */
function unionSelection(members: readonly GraphQLNamedType[]): string {
  const [first, ...others] = members.map(
    (member) =>
      new Map(
        askable(member)
          .filter((field) => isLeafType(getNamedType(field.type)))
          .map((field) => [field.name, String(field.type)]),
      ),
  )
  const shared = [...(first ?? [])].filter(([name, type]) =>
    others.every((fields) => fields.get(name) === type),
  )
  if (shared.length === 0) return '{ __typename }'
  const fields = shared.map(([name]) => name).join(' ')
  return `{ __typename ${members.map((member) => `... on ${member.name} { ${fields} }`).join(' ')} }`
}

/**
 * The fields a generated operation asks a type for: its own scalars and enums.
 * A type with no `id` holds others, as a connection, its edges and a
 * mutation's payload do, and is looked through to what it holds; a connection
 * that lists its `nodes` is not asked for its `edges`. Null for a scalar.
 *
 * @param further - filled with what each type met offers besides, by its name.
 * @param above - the types being looked through.
 */
function selectionOf(
  output: GraphQLOutputType,
  further: Map<string, string[]>,
  above: readonly string[] = [],
): string | null {
  const type = getNamedType(output)
  if (isLeafType(type)) return null
  if (isUnionType(type)) return unionSelection(type.getTypes())
  const fields = askable(type)
  const names = fields.map((field) => field.name)
  const holds = !names.includes('id') && above.length < MAX_SELECTION_DEPTH
  const parts: string[] = []
  const left: string[] = []
  for (const field of fields) {
    const inner = getNamedType(field.type)
    if (isLeafType(inner)) parts.push(field.name)
    else if (
      holds &&
      field.args.length === 0 &&
      !(field.name === 'edges' && names.includes('nodes')) &&
      ![...above, type.name].includes(inner.name)
    ) {
      const held = selectionOf(field.type, further, [...above, type.name])
      parts.push(`${field.name} ${held ?? ''}`)
    } else left.push(field.name)
  }
  if (left.length > 0) further.set(type.name, left)
  return `{ ${parts.length > 0 ? parts.join(' ') : '__typename'} }`
}

/** A variable's type: its argument's, null allowed where that has a default. */
function variableType(argument: GraphQLArgument): string {
  return String(isRequiredArgument(argument) ? argument.type : getNullableType(argument.type))
}

/** One query or mutation of a schema as an operation of its own. */
export interface Generated {
  readonly kind: 'query' | 'mutation'
  readonly name: string
  /** The operation, up to the fields it asks for. */
  readonly document: string
  readonly selection: string | null
  /** The fields each type it asks offers besides, by the type's name, the nearest first. */
  readonly further: ReadonlyMap<string, readonly string[]>
}

/** An operation for each query and mutation of a schema, each taking its field's arguments as variables. */
export function generated(schema: GraphQLSchema): Generated[] {
  const roots = [
    ['query', schema.getQueryType()],
    ['mutation', schema.getMutationType()],
  ] as const
  return roots.flatMap(([kind, root]) =>
    Object.values(root?.getFields() ?? {}).map((field) => {
      const { name, args } = field
      const variables = args.map((arg) => `$${arg.name}: ${variableType(arg)}`).join(', ')
      const passed = args.map((arg) => `${arg.name}: $${arg.name}`).join(', ')
      const head = args.length > 0 ? `${name}(${variables})` : name
      const call = args.length > 0 ? `${name}(${passed})` : name
      const further = new Map<string, string[]>()
      const selection = selectionOf(field.type, further)
      return { kind, name, document: `${kind} ${head} { ${call}`, selection, further }
    }),
  )
}
