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

import type { MCPAccessor } from '../../../accessor/mcp.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { Argument, CommandSpec } from '../../spec/types.ts'
import { failed, listed, render } from './call.ts'
import { LIST_RESOURCES, READ_RESOURCE } from './constants.ts'

/**
 * The two subcommands a server's resources become: one lists them and its
 * resource templates, one reads a resource by its URI.
 */
export function resourceLeaves(): [CommandSpec, CommandSpec] {
  return [
    new CommandSpec({
      name: LIST_RESOURCES,
      description: "List the server's resources and resource templates, one JSON object a line.",
    }),
    new CommandSpec({
      name: READ_RESOURCE,
      description: 'Read one resource by its URI: a listed one, or a template filled in.',
      arguments: [new Argument('URI', { help: "the resource's URI" })],
    }),
  ]
}

/** Print every resource, then every resource template, as one compact JSON object a line, as the server lists them. */
export async function listResources(
  accessor: MCPAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  let found
  try {
    found = [
      ...(await accessor.listResources(ctx.signal)),
      ...(await accessor.listResourceTemplates(ctx.signal)),
    ]
  } catch (error) {
    return failed(LIST_RESOURCES, error, ctx)
  }
  return [listed(found), new IOResult()]
}

/** Print one resource's contents: one blob alone as its bytes, else each text content as its text and each blob as a one-line note. */
export async function readResource(
  accessor: MCPAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  let result
  try {
    result = await accessor.readResource(texts[0] ?? '', ctx.signal)
  } catch (error) {
    return failed(READ_RESOURCE, error, ctx)
  }
  const content = result.contents.map((resource) => ({ type: 'resource' as const, resource }))
  return [render({ content }), new IOResult()]
}
