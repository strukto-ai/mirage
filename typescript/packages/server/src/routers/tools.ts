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

import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/server'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import * as z from '@struktoai/mirage-core/zod'
import { HttpError, validationError } from '../errors.ts'
import type { RouteApp, RouteRequest } from '../routes.ts'
import type { DaemonToolOperations, McpEndpoint } from '../mcp/http.ts'
import { TOOLS, resolveTool, toolInputError, toolResponse } from '../mcp/server.ts'
import { jsonBody } from './vfs.ts'

const logger = getLogger('mirage.server.routers.tools')

const SearchToolsRequest = z.strictObject({
  query: z
    .string()
    .regex(/\S/)
    .refine((query) => Array.from(query).length <= 256, 'query must be at most 256 characters'),
  cli: z.boolean().default(false),
  mcp: z.boolean().default(false),
  code_mode: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(8),
})

const CallToolRequest = z.strictObject({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
})

interface RouterOptions {
  Params: { wsId: string }
  Querystring: { session_id?: string }
}
type ToolResponse = ReturnType<typeof toolResponse>

async function toolsFor(
  mcp: McpEndpoint,
  req: RouteRequest<RouterOptions>,
): Promise<DaemonToolOperations> {
  const tools = await mcp.tools(req.params.wsId, req.query.session_id ?? null, req.account)
  if (typeof tools === 'string') throw new HttpError('not_found', tools)
  return tools
}

/** Run a validated call on the MCP session and cancel on disconnect. */
async function invokeTool(
  mcp: McpEndpoint,
  req: RouteRequest<RouterOptions>,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResponse> {
  const tools = await toolsFor(mcp, req)
  const tool = await resolveTool(tools, name)
  if (tool === undefined) throw new HttpError('not_found', `tool ${name} not found`)
  const issue = await toolInputError(tool, args)
  if (issue !== undefined) {
    const param = issue[1]
    throw new HttpError(
      param === '' ? 'invalid_request' : 'invalid_value',
      `arguments do not fit tool ${name}'s input schema`,
      { param: param === '' ? undefined : param },
    )
  }
  try {
    const result =
      'execute' in tool
        ? await tool.execute(args, req.closed)
        : await tools.call(name, args, req.closed)
    return toolResponse(result)
  } catch (err) {
    logger.debug?.(`tool ${name} failed: ${err instanceof Error ? err.name : 'Error'}`)
    return { text: `tool ${name} failed`, is_error: true }
  }
}

async function listTools(mcp: McpEndpoint, req: RouteRequest<RouterOptions>) {
  const tools = await toolsFor(mcp, req)
  return { items: await tools.list() }
}

async function searchTools(mcp: McpEndpoint, req: RouteRequest<RouterOptions>) {
  const parsed = SearchToolsRequest.safeParse(jsonBody(req.body))
  if (!parsed.success) throw validationError(parsed.error, req.body)
  const { query, ...options } = parsed.data
  const tools = await toolsFor(mcp, req)
  return { items: await tools.search(query, options) }
}

async function callTool(mcp: McpEndpoint, req: RouteRequest<RouterOptions>): Promise<ToolResponse> {
  const parsed = CallToolRequest.safeParse(jsonBody(req.body))
  if (!parsed.success) throw validationError(parsed.error, req.body)
  return invokeTool(mcp, req, parsed.data.name, parsed.data.arguments)
}

/** The per-tool endpoint reads the arguments directly from the JSON body. */
async function toolRoute(
  mcp: McpEndpoint,
  name: string,
  req: RouteRequest<RouterOptions>,
): Promise<ToolResponse> {
  return invokeTool(mcp, req, name, jsonBody(req.body))
}

/** Tool discovery and calls share the session the MCP endpoint serves. */
export function router(
  app: RouteApp,
  deps: {
    mcp: McpEndpoint
  },
): void {
  const root = '/v1/workspaces/:wsId/tools'
  const config = { bodyLimit: DEFAULT_MAX_REQUEST_BODY_SIZE }
  app.get<RouterOptions>(root, listTools.bind(undefined, deps.mcp))
  app.post<RouterOptions>(`${root}/search`, config, searchTools.bind(undefined, deps.mcp))
  app.post<RouterOptions>(`${root}/call`, config, callTool.bind(undefined, deps.mcp))
  for (const { name } of TOOLS) {
    app.post<RouterOptions>(`${root}/${name}`, config, toolRoute.bind(undefined, deps.mcp, name))
  }
}
