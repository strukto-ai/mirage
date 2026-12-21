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

import { route } from '../../engine/route.ts'
import type { Ctx, Route } from '../../engine/route.ts'
import type { Sim } from '../../engine/base.ts'
import type { Reply } from '../../engine/types.ts'
import { config } from './config.ts'
import { OPS, dataReply, errorsReply } from './ops.ts'
import {
  compileOperation,
  parseOperation,
  projectObject,
  projectReply,
  resolveVariables,
} from './project.ts'
import { PyError, pyDict, pyStrOr } from './pyval.ts'
import { afterRows } from './seed.ts'

// The whole surface is one POST. The document is parsed with graphql-js,
// resolved by GraphQL §6.1 operation selection, validated against the sim's
// static shape table before the handler runs, and projected strictly through
// the selected operation's selection set.
const graphql = async (ctx: Ctx): Promise<Reply> => {
  // A body the old sim could not read was a crash, not a refusal: it called
  // request.json() and then .get() on the result, so an empty body, a
  // malformed one, and a JSON array all answered 500. The engine's envelope is
  // that 500; only its body differs, and aiohttp's crash page is not JSON at
  // all so no shape could match it.
  if (ctx.body.length === 0) throw new PyError('request body is not JSON')
  const body = pyDict(ctx.json())
  const query = pyStrOr(body.query)
  const parsed = parseOperation(query, body.operationName)
  if (!parsed.ok) return errorsReply(parsed.message)
  const spec = OPS.get(parsed.value.name.toLowerCase())
  if (spec === undefined) return errorsReply(`unknown operation: ${parsed.value.name}`)
  if (parsed.value.kind !== spec.kind) {
    return errorsReply(`operation ${parsed.value.name} must be a ${spec.kind}`)
  }
  const { effectiveVars, directiveVars } = resolveVariables(parsed.value.operation, body.variables)
  const compiled = compileOperation(parsed.value, spec.rootField, spec.rootShape, directiveVars)
  if (!compiled.ok) return errorsReply(compiled.message)
  if (!compiled.value.hasRootCall) return dataReply(projectObject({}, compiled.value.plan))
  return projectReply(await spec.run(ctx, effectiveVars), compiled.value.plan)
}

// Marked as a write although most operations only read: one path carries both,
// so the serial queue cannot be decided per request without parsing the body
// in the router. Serializing every GraphQL call is the cheap side of that
// trade, and it is what keeps two concurrent issueCreates from minting the
// same issue number.
export const linearSim: Sim = {
  config,
  defaultTenants: ['default'],
  seedRoots: { states: 'WorkflowState', members: 'User' },
  afterRows,
  routes: (): Route[] => [route('POST', '/graphql', graphql, { write: true })],
}
