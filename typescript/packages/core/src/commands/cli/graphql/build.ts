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

import { GraphQLAccessor } from '../../../accessor/graphql.ts'
import { GraphQLConfig } from '../../../core/graphql/config.ts'
import { GraphQLSpecError } from '../../../core/graphql/errors.ts'
import { buildSource } from '../../../core/graphql/spec.ts'
import { CommandSpec } from '../../spec/types.ts'
import { flagLeaf, inputsNote } from '../source.ts'
import { CLI, CLIHandler, type CLIVerbFn } from '../types.ts'
import { callOperation } from './call.ts'
import { HELP_LIMIT, NAME } from './constants.ts'

/** Build one subcommand per named query without contacting the endpoint. */
export function graphqlCli(document: string): CLI {
  const source = buildSource(document)
  const subcommands: CommandSpec[] = []
  const handlers: Record<string, CLIHandler> = Object.create(null) as Record<string, CLIHandler>
  for (const op of source.operations) {
    let leaf
    try {
      leaf = flagLeaf(op.name, op.description, op.inputSchema, HELP_LIMIT)
    } catch (error) {
      throw new GraphQLSpecError(`operation '${op.name}': ${(error as Error).message}`)
    }
    const [spec, inputs] = leaf
    subcommands.push(spec)
    const fn: CLIVerbFn<GraphQLAccessor> = (accessor, paths, texts, ctx) =>
      callOperation(document, op, inputs, accessor, paths, texts, ctx)
    handlers[op.name] = new CLIHandler({ fn, write: false, outputSchema: op.outputSchema })
  }
  return new CLI({
    spec: new CommandSpec({
      name: NAME,
      description: 'Run a named GraphQL query',
      epilog: inputsNote(),
      subcommands,
    }),
    handlers,
    configModel: GraphQLConfig,
    accessor: (config) => new GraphQLAccessor(config as GraphQLConfig),
    graphql: source,
  })
}
