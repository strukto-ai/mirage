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

import type { GraphQLSchema } from 'graphql/type/schema.js'
import { getIntrospectionQuery } from 'graphql/utilities/getIntrospectionQuery.js'
import { GraphQLClient } from '../../../core/graphql/client.ts'
import { type GraphQLConfig, parseGraphQLConfig } from '../../../core/graphql/config.ts'
import { HTTP_URL } from '../../../core/api/constants.ts'
import { GraphQLRequestError, GraphQLSpecError } from '../../../core/graphql/errors.ts'
import { schemaFromIntrospection, schemaFromSdl } from '../../../core/graphql/schema.ts'
import { buildSource, generateSource } from '../../../core/graphql/spec.ts'
import type { GraphQLSource } from '../../../core/graphql/types.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.cli.graphql.discover')

/** The schema an endpoint describes itself with. Throws GraphQLRequestError for one that does not. */
async function introspected(config: GraphQLConfig, signal?: AbortSignal): Promise<GraphQLSchema> {
  const client = new GraphQLClient(config)
  const query = getIntrospectionQuery()
  const { data, errors } = await client.query(query, 'IntrospectionQuery', {}, signal)
  if (errors !== null) throw new GraphQLRequestError(errors)
  return schemaFromIntrospection(data)
}

/**
 * The operations of a GraphQL tool: those of its document, or, when `source`
 * is the endpoint's URL, one for each query and mutation the API has.
 *
 * The schema that types them is `config.schemaSdl`, else what the endpoint
 * answers to introspection. A document an endpoint does not describe keeps its
 * operations, untyped.
 *
 * Throws GraphQLSpecError for a document that cannot be read or does not match
 * `schemaSdl`, and for an endpoint whose schema cannot be read.
 */
export async function discoverSource(
  config: GraphQLConfig | Record<string, unknown>,
  source: string,
  signal?: AbortSignal,
): Promise<GraphQLSource> {
  const url = HTTP_URL.test(source.trim()) ? source.trim() : null
  const validated = parseGraphQLConfig(config as Record<string, unknown>)
  const selected = validated.operations ?? null
  const sdl = validated.schemaSdl ?? null
  if (sdl !== null) {
    const schema = schemaFromSdl(sdl)
    return url === null
      ? buildSource(source, schema, selected)
      : generateSource(url, schema, selected)
  }
  let schema: GraphQLSchema
  try {
    schema = await introspected(validated, signal)
  } catch (error) {
    if (!(error instanceof GraphQLRequestError || error instanceof GraphQLSpecError)) throw error
    if (url !== null) throw new GraphQLSpecError(`cannot read the schema: ${error.message}`)
    logger.debug?.(`the endpoint does not describe its schema: ${error.message}`)
    return buildSource(source, null, selected)
  }
  if (url !== null) return generateSource(url, schema, selected)
  try {
    return buildSource(source, schema, selected)
  } catch (error) {
    if (!(error instanceof GraphQLSpecError)) throw error
    logger.debug?.(`reading the document without the endpoint's schema: ${error.message}`)
    return buildSource(source, null, selected)
  }
}
