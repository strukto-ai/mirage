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

import type { GraphQLAccessor } from '../../../accessor/graphql.ts'
import { GraphQLRequestError } from '../../../core/graphql/errors.ts'
import type { GraphQLOperation } from '../../../core/graphql/types.ts'
import { compactJsonText } from '../../../core/render/json.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject } from '../operand.ts'
import type { FlagInput } from '../types.ts'

const ENCODER = new TextEncoder()

/** Only the variables come from the caller. The document belongs to the install. */
export async function callOperation(
  document: string,
  operation: GraphQLOperation,
  inputs: readonly FlagInput[],
  accessor: GraphQLAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  let variables
  try {
    variables = flagObject(inputs, new FlagView(ctx.flags, ctx.spec), texts)
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    return [
      null,
      new IOResult({
        exitCode: 2,
        stderr: ENCODER.encode(`${operation.name}: ${(error as Error).message}\n`),
      }),
    ]
  }
  try {
    const data = await accessor.execute(document, operation.operationId, variables, ctx.signal)
    return [ENCODER.encode(compactJsonText(data) + '\n'), new IOResult()]
  } catch (error) {
    if (!(error instanceof GraphQLRequestError) || ctx.signal?.aborted) throw error
    return [
      null,
      new IOResult({
        exitCode: 1,
        stderr: ENCODER.encode(`${operation.name}: ${error.message}\n`),
      }),
    ]
  }
}
