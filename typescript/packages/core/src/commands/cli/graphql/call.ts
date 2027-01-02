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

import type { GraphQLClient } from '../../../core/graphql/client.ts'
import { GraphQLRequestError } from '../../../core/graphql/errors.ts'
import type { GraphQLOperation } from '../../../core/graphql/types.ts'
import { compactJsonText } from '../../../core/render/json.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { PathSpec } from '../../../types.ts'
import type { Context } from '../../types.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject } from '../operand.ts'
import type { FlagInput } from '../types.ts'
import { encodeText } from '../../../shell/bytes.ts'

/** Call one operation with the object its options describe. Its data is printed even where the service says something went wrong beside it, which fails the command. */
export async function callOperation(
  operation: GraphQLOperation,
  inputs: readonly FlagInput[],
  client: GraphQLClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  ctx.signal?.throwIfAborted()
  let args
  try {
    args = flagObject(inputs, new FlagView(ctx.flags, ctx.spec), texts)
  } catch (error) {
    return [
      null,
      new IOResult({
        exitCode: 2,
        stderr: encodeText(`${operation.name}: ${(error as Error).message}\n`),
      }),
    ]
  }
  try {
    const { data, errors } = await client.execute(operation, args, ctx.signal)
    const printed = encodeText(compactJsonText(data) + '\n')
    if (errors === null) return [printed, new IOResult()]
    const stderr = encodeText(`${operation.name}: ${errors}\n`)
    return [printed, new IOResult({ exitCode: 1, stderr })]
  } catch (error) {
    if (!(error instanceof GraphQLRequestError) || ctx.signal?.aborted) throw error
    return [
      null,
      new IOResult({
        exitCode: 1,
        stderr: encodeText(`${operation.name}: ${error.message}\n`),
      }),
    ]
  }
}
