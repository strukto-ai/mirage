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
import { NODE_CHARS } from '../openapi/constants.ts'
import { MAX_SELECTION_DEPTH, MAX_SELECTION_FIELDS, MAX_SELECTION_LOOKS } from './constants.ts'

/** What an operation may still ask for or look through, and go over to find it. */
interface Budget {
  fields: number
  looks: number
}

/** What a name counts for: one, and one more for each `NODE_CHARS` letters. */
function costOf(name: string): number {
  return 1 + Math.floor(name.length / NODE_CHARS)
}

/** The fields of a type a call can ask for with no argument, those the schema has retired left out, as far as `budget` goes. */
function askable(type: GraphQLNamedType, budget: Budget): GraphQLField<unknown, unknown>[] {
  const found: GraphQLField<unknown, unknown>[] = []
  if (!(isObjectType(type) || isInterfaceType(type)) || budget.looks <= 0) return found
  for (const field of Object.values(type.getFields())) {
    budget.looks -= costOf(field.name) + field.args.length
    if (budget.looks < 0) break
    if (field.deprecationReason == null && !field.args.some(isRequiredArgument)) found.push(field)
  }
  return found
}

/** A union's fields: what every member has under one name and type, asked for on each while `budget` lasts. */
function unionSelection(members: readonly GraphQLNamedType[], budget: Budget): string {
  for (const member of members) budget.looks -= costOf(member.name)
  if (budget.looks < 0) return '{ __typename }'
  const [first, ...others] = members.map(
    (member) =>
      new Map(
        askable(member, budget)
          .filter((field) => isLeafType(getNamedType(field.type)))
          .map((field) => [field.name, String(field.type)]),
      ),
  )
  const shared = [...(first ?? [])].filter(([name, type]) =>
    others.every((fields) => fields.get(name) === type),
  )
  if (shared.length === 0) return '{ __typename }'
  const asked = shared.reduce((sum, [name]) => sum + costOf(name), 0)
  for (const member of members) budget.fields -= costOf(member.name) + asked
  if (budget.fields < 0) return '{ __typename }'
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
  budget: Budget,
  above: readonly string[] = [],
): string | null {
  const type = getNamedType(output)
  if (isLeafType(type)) return null
  if (isUnionType(type)) return unionSelection(type.getTypes(), budget)
  const fields = askable(type, budget)
  const names = new Set(fields.map((field) => field.name))
  const holds = !names.has('id') && above.length < MAX_SELECTION_DEPTH
  const met = [...above, type.name]
  const parts: string[] = []
  const left: string[] = []
  for (const field of fields) {
    const inner = getNamedType(field.type)
    const cost = costOf(field.name)
    const through =
      holds &&
      field.args.length === 0 &&
      !(field.name === 'edges' && names.has('nodes')) &&
      !met.includes(inner.name)
    if (cost > budget.fields || !(through || isLeafType(inner))) {
      left.push(field.name)
      continue
    }
    budget.fields -= cost
    const held = selectionOf(field.type, further, budget, met)
    parts.push(held === null ? field.name : `${field.name} ${held}`)
  }
  if (left.length > 0) further.set(type.name, left)
  return `{ ${parts.length > 0 ? parts.join(' ') : '__typename'} }`
}

/** A variable's type: its argument's, null allowed where that has a default. */
function variableType(argument: GraphQLArgument): string {
  return String(isRequiredArgument(argument) ? argument.type : getNullableType(argument.type))
}

/** One query or mutation a schema has. */
export interface RootField {
  readonly kind: 'query' | 'mutation'
  readonly name: string
  readonly field: GraphQLField<unknown, unknown>
}

/** Every query and mutation of a schema, in its order. */
export function rootFields(schema: GraphQLSchema): RootField[] {
  const roots = [
    ['query', schema.getQueryType()],
    ['mutation', schema.getMutationType()],
  ] as const
  return roots.flatMap(([kind, root]) =>
    Object.values(root?.getFields() ?? {}).map((field) => ({ kind, name: field.name, field })),
  )
}

/** A query or mutation as an operation of its own. */
export interface Generated {
  /** The operation, up to the fields it asks for. */
  readonly document: string
  readonly selection: string | null
  /** The fields each type it asks offers besides, by the type's name, the nearest first. */
  readonly further: ReadonlyMap<string, readonly string[]>
}

/** The operation for one query or mutation, which takes its field's arguments as variables. */
export function generated({ kind, name, field }: RootField): Generated {
  const { args } = field
  const variables = args.map((arg) => `$${arg.name}: ${variableType(arg)}`).join(', ')
  const passed = args.map((arg) => `${arg.name}: $${arg.name}`).join(', ')
  const head = args.length > 0 ? `${name}(${variables})` : name
  const call = args.length > 0 ? `${name}(${passed})` : name
  const further = new Map<string, string[]>()
  const budget = { fields: MAX_SELECTION_FIELDS, looks: MAX_SELECTION_LOOKS }
  const selection = selectionOf(field.type, further, budget)
  return { document: `${kind} ${head} { ${call}`, selection, further }
}
