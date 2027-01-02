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
  type GraphQLInputType,
  type GraphQLNamedInputType,
  isEnumType,
  isInputObjectType,
  isInputType,
  isListType,
  isNonNullType,
  isRequiredInputField,
  isScalarType,
} from 'graphql/type/definition.js'
import type { GraphQLSchema } from 'graphql/type/schema.js'
import { buildSchema } from 'graphql/utilities/buildASTSchema.js'
import { buildClientSchema } from 'graphql/utilities/buildClientSchema.js'
import type { IntrospectionQuery } from 'graphql/utilities/getIntrospectionQuery.js'
import type { JsonObject } from '../../types.ts'
import { SCALARS } from './constants.ts'
import { GraphQLSpecError } from './errors.ts'

/** A schema from its SDL. Throws GraphQLSpecError for text that is none. */
export function schemaFromSdl(sdl: string): GraphQLSchema {
  try {
    return buildSchema(sdl, { noLocation: true })
  } catch {
    throw new GraphQLSpecError('invalid GraphQL schema')
  }
}

/** A schema from what its endpoint answers to an introspection query. Throws GraphQLSpecError for an answer that holds none. */
export function schemaFromIntrospection(data: JsonObject): GraphQLSchema {
  try {
    return buildClientSchema(data as unknown as IntrospectionQuery)
  } catch {
    throw new GraphQLSpecError('invalid GraphQL schema')
  }
}

/** A JSON Schema that null matches too. */
export function nullable(schema: JsonObject): JsonObject {
  const { not, ...rest } = schema
  if (not !== undefined) return rest
  if ('$ref' in schema) return { anyOf: [schema, { type: 'null' }] }
  const { type, enum: members } = schema
  if (type === undefined) return schema
  const choices = Array.isArray(members) ? { enum: [...(members as unknown[]), null] } : {}
  const types = [...(Array.isArray(type) ? (type as unknown[]) : [type]), 'null']
  return { ...schema, ...choices, type: types }
}

/** The JSON Schema of one of GraphQL's own scalars as an input, an ID being text or a number; null for another type. */
export function scalarInput(name: string): JsonObject | null {
  const type = SCALARS.get(name)
  if (type === undefined) return null
  return { type: name === 'ID' ? ['string', 'integer'] : type }
}

/** An input's JSON Schema, every type of the schema's own by reference. */
function inputOf(type: GraphQLInputType): JsonObject {
  if (!isNonNullType(type)) return nullable(strictInput(type))
  return strictInput(type.ofType)
}

function strictInput(type: GraphQLInputType): JsonObject {
  if (isListType(type)) return { type: 'array', items: inputOf(type.ofType) }
  if (isNonNullType(type)) return strictInput(type.ofType)
  return scalarInput(type.name) ?? typeReference(type)
}

/** A type of the schema's own by reference. A scalar of its own takes any value but null. */
export function typeReference(type: GraphQLNamedInputType): JsonObject {
  const own = { $ref: `#/types/${type.name}` }
  return isScalarType(type) ? { ...own, not: { type: 'null' } } : own
}

/** A JSON Schema's default, where JSON can write the GraphQL value. */
export function defaultOf(value: unknown): JsonObject {
  return value === undefined || value === null ? {} : { default: value }
}

/**
 * A schema's input types as a document of JSON Schemas, each at
 * `#/types/<name>` and naming the others there, which an operation's
 * variables are read from.
 */
export function inputTypes(schema: GraphQLSchema): JsonObject {
  const types: [string, JsonObject][] = []
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isInputType(type) || SCALARS.has(type.name)) continue
    const description = type.description ? { description: type.description } : {}
    if (isScalarType(type)) types.push([type.name, { title: type.name, ...description }])
    else if (isEnumType(type)) {
      const names = type.getValues().map((value) => value.name)
      types.push([type.name, { type: 'string', enum: names, ...description }])
    } else if (isInputObjectType(type)) {
      const fields = Object.values(type.getFields())
      const properties = fields.map((field) => [
        field.name,
        {
          ...inputOf(field.type),
          ...(field.description ? { description: field.description } : {}),
          ...defaultOf(field.defaultValue),
        },
      ])
      const required = fields.filter(isRequiredInputField).map((field) => field.name)
      types.push([
        type.name,
        {
          type: 'object',
          properties: Object.fromEntries(properties) as JsonObject,
          ...(required.length > 0 ? { required } : {}),
          ...description,
        },
      ])
    }
  }
  return { types: Object.fromEntries(types) }
}
