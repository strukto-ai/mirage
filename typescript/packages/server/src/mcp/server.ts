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

import { stderr } from 'node:process'
import { format } from 'node:util'
import { context, propagation } from '@opentelemetry/api'
import { VERSION } from '@struktoai/mirage-core/version'
import type { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import {
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  ProtocolError,
  ProtocolErrorCode,
  type JsonSchemaType,
  type ToolAnnotations,
  type Tool,
} from '@modelcontextprotocol/server'
import {
  CODE_EXECUTE_DESCRIPTION,
  CODE_EXECUTE_INPUT,
  EDIT_DESCRIPTION,
  EDIT_INPUT,
  GLOB_DESCRIPTION,
  GLOB_INPUT,
  GREP_DESCRIPTION,
  GREP_INPUT,
  LS_DESCRIPTION,
  LS_INPUT,
  READ_DESCRIPTION,
  READ_INPUT,
  SHELL_DESCRIPTION,
  SHELL_INPUT,
  WRITE_DESCRIPTION,
  WRITE_INPUT,
} from '@struktoai/mirage-core/workspace/tools/tool_descriptions'
import type {
  ToolResult,
  MCPTool,
  MirageToolOperations,
  MirageToolOperationsOptions,
} from '@struktoai/mirage-core/workspace/tools/tool_operations'
import type { JsonValue } from '@struktoai/mirage-core/types'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { McpToolOperations, OutputProgress } from './progress.ts'
import { fsError, paramOf } from '../errors.ts'
import { answered, bodyOf, checked, explanationToDict } from '../io_serde.ts'
import { VFS_CALLS, schemaOf, type VfsCall } from '../vfs_calls.ts'
import { MachineName } from '@struktoai/mirage-core/execution/types'
import { toFinding } from '../routers/machines.ts'

// Diagnostics go to stderr, never stdout, which a stdio transport speaks on;
// written whole, as a Worker's node:console cannot build a Console.
const logger = {
  debug: (...args: unknown[]): void => {
    stderr.write(`${format(...args)}\n`)
  },
}

const READ_ONLY: ToolAnnotations = { readOnlyHint: true }

/** The tools every entry point serves, in the order a client lists them. */
export const TOOLS: readonly {
  name: string
  description: string
  inputSchema: JsonSchemaType
  annotations?: ToolAnnotations
}[] = [
  {
    name: 'shell',
    description: SHELL_DESCRIPTION,
    inputSchema: SHELL_INPUT as JsonSchemaType,
  },
  {
    name: 'read',
    description: READ_DESCRIPTION,
    annotations: READ_ONLY,
    inputSchema: READ_INPUT as JsonSchemaType,
  },
  {
    name: 'write',
    description: WRITE_DESCRIPTION,
    inputSchema: WRITE_INPUT as JsonSchemaType,
  },
  {
    name: 'edit',
    description: EDIT_DESCRIPTION,
    inputSchema: EDIT_INPUT as JsonSchemaType,
  },
  {
    name: 'ls',
    description: LS_DESCRIPTION,
    annotations: READ_ONLY,
    inputSchema: LS_INPUT as JsonSchemaType,
  },
  {
    name: 'grep',
    description: GREP_DESCRIPTION,
    annotations: READ_ONLY,
    inputSchema: GREP_INPUT as JsonSchemaType,
  },
  {
    name: 'glob',
    description: GLOB_DESCRIPTION,
    annotations: READ_ONLY,
    inputSchema: GLOB_INPUT as JsonSchemaType,
  },
  {
    name: 'code_execute',
    description: CODE_EXECUTE_DESCRIPTION,
    inputSchema: CODE_EXECUTE_INPUT as JsonSchemaType,
  },
]

const EXPLAIN = {
  type: 'boolean',
  description: 'Answer what the call would do instead of doing it.',
}

function explainable(schema: object): JsonSchemaType {
  const { properties } = schema as { properties: object }
  return { ...schema, properties: { ...properties, explain: EXPLAIN } } as JsonSchemaType
}

const EXPLAINED_SHELL: (typeof TOOLS)[number] = {
  name: 'shell',
  description: SHELL_DESCRIPTION,
  inputSchema: explainable(SHELL_INPUT),
}

const DOCTOR_TOOL: (typeof TOOLS)[number] = {
  name: 'doctor',
  description:
    'Check what each machine the workspace runs programs on has of what Mirage needs there, changing nothing: whether it answers, what serving the workspace there takes, whether its runs join a cgroup. Each finding names its fix. A machine that reaching would start, such as an E2B sandbox not running for the workspace, is not checked.',
  annotations: READ_ONLY,
  inputSchema: {
    type: 'object',
    properties: {
      machine: { type: 'string', description: 'Only this machine, as provider:name.' },
    },
    additionalProperties: false,
  } as JsonSchemaType,
}

const VFS_TOOLS: ReadonlyMap<string, { tool: (typeof TOOLS)[number]; call: VfsCall }> = new Map(
  VFS_CALLS.map((call) => [
    `vfs_${call.name}`,
    {
      tool: {
        name: `vfs_${call.name}`,
        description: call.description,
        inputSchema: explainable(schemaOf(call)),
      },
      call,
    },
  ]),
)

function json(value: JsonValue, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? { isError } : {}),
  }
}

function builtins(names: readonly string[], allCalls: boolean): (typeof TOOLS)[number][] {
  const tools = TOOLS.filter((tool) => names.includes(tool.name))
  if (!allCalls) return tools
  return [
    ...tools.map((tool) => (tool.name === 'shell' ? EXPLAINED_SHELL : tool)),
    ...[...VFS_TOOLS.values()].map(({ tool }) => tool),
    DOCTOR_TOOL,
  ]
}

/** List the session's tools with the agent-facing Code Mode schema. */
export async function listedTools(
  operations: MirageToolOperations,
  allCalls = false,
): Promise<Tool[]> {
  const names = await operations.offered()
  const code = names.includes('code_execute') ? operations.codeTool() : undefined
  const tools: Tool[] = builtins(names, allCalls).map((tool) =>
    tool.name === code?.name
      ? {
          name: code.name,
          description: code.description,
          inputSchema: code.inputSchema as { type: 'object' },
        }
      : { ...tool, inputSchema: tool.inputSchema as { type: 'object' } },
  )
  const reserved = new Set([...TOOLS, ...tools].map((tool) => tool.name))
  for (const tool of operations.mcp.values()) {
    if (!reserved.has(tool.name)) {
      tools.push({
        ...(tool.definition ?? { description: tool.description }),
        name: tool.name,
        inputSchema: tool.inputSchema as { type: 'object' },
      })
    }
  }
  return tools
}

/** Resolve a visible tool with its full wire schema, including runtime. */
export async function resolveTool(
  operations: MirageToolOperations,
  name: string,
  allCalls = false,
): Promise<(typeof TOOLS)[number] | MCPTool | undefined> {
  const tool = builtins(await operations.offered(), allCalls).find((t) => t.name === name)
  if (tool !== undefined || TOOLS.some((t) => t.name === name)) return tool
  return operations.mcp.get(name)
}

/** The validation message and field, if invalid. Never fetch remote schema references. */
export async function toolInputError(
  tool: (typeof TOOLS)[number] | MCPTool,
  args: Readonly<Record<string, unknown>>,
): Promise<[string, string] | undefined> {
  try {
    const { issues } = await fromJsonSchema(tool.inputSchema as JsonSchemaType)[
      '~standard'
    ].validate(args)
    if (issues === undefined) return undefined
    const required = tool.inputSchema.required
    const missing: unknown = Array.isArray(required)
      ? required.find((key: unknown) => typeof key === 'string' && !Object.hasOwn(args, key))
      : undefined
    const why =
      typeof missing === 'string'
        ? `'${missing}' is a required property`
        : 'input does not match the schema'
    const at = /^data(\/\S+)? /.exec(issues[0]?.message ?? '')?.[1] ?? ''
    const param = paramOf(
      at
        .split('/')
        .filter((key) => key !== '')
        .map((key) => (/^\d+$/.test(key) ? Number(key) : key)),
    )
    return [`Invalid arguments for tool ${tool.name}: ${why}`, param]
  } catch (error) {
    logger.debug(
      'invalid input schema for %s: %s',
      tool.name,
      error instanceof Error ? error.name : 'Error',
    )
    return [`Invalid input schema for tool ${tool.name}`, '']
  }
}

/** HTTP and RPC carry the native MCP result alongside the text projection. */
export function toolResponse(result: ToolResult): Record<string, JsonValue> {
  return {
    text: result.content[0]?.text ?? '',
    is_error: result.isError === true,
    ...(result.mcp === undefined ? {} : { mcp: result.mcp }),
  }
}

export interface MirageMcpServerOptions extends MirageToolOperationsOptions {
  name?: string
  version?: string
  /**
   * The tool table to serve; the session's own (`session.tools`) when
   * absent. The HTTP endpoint passes one that runs each call through its API.
   */
  operations?: MirageToolOperations
  /**
   * Also serve each `session.vfs` call as a `vfs_<call>` tool, and take
   * `explain` on `shell` and on each of them, as the HTTP routes do.
   */
  allCalls?: boolean
}

export function createMirageMcpServer(
  workspace: Workspace,
  options: MirageMcpServerOptions = {},
): McpServer {
  const session = new Session(workspace, options.sessionId ?? null)
  const operations =
    options.operations ??
    new McpToolOperations(
      workspace,
      options.sessionId ?? null,
      options.staleWriteProtection ?? true,
    )
  const server = new McpServer({
    name: options.name ?? 'mirage',
    version: options.version ?? VERSION,
  })
  // The session's profile leaves it these tools, read on every request:
  // a stored session loads after the server is built and a profile can
  // change while it serves, so a list fixed at construction would offer
  // what a call refuses and miss what a widened profile allows. A tool
  // the session is not offered is "not found", as Python's server says.
  server.server.registerCapabilities({ tools: { listChanged: true } })
  server.server.setRequestHandler('tools/list', async () => ({
    tools: await listedTools(operations, options.allCalls),
  }))
  server.server.setRequestHandler('tools/call', (request, ctx) =>
    context.with(
      propagation.extract(context.active(), ctx.mcpReq._meta ?? {}),
      async (): Promise<CallToolResult> => {
        const name = request.params.name
        const tool = await resolveTool(operations, name, options.allCalls)
        if (tool === undefined) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found`)
        }
        const args = request.params.arguments ?? {}
        const issue = await toolInputError(tool, args)
        if (issue !== undefined) {
          const text = `Input validation error: ${issue[0]}`
          return { content: [{ type: 'text', text }], isError: true }
        }
        const { explain, ...given } = args
        const vfs = options.allCalls ? VFS_TOOLS.get(name) : undefined
        try {
          if ('execute' in tool) {
            const result = await tool.execute(args, ctx.mcpReq.signal)
            return (result.mcp ?? result) as CallToolResult
          }
          if (vfs !== undefined) {
            return json(
              bodyOf(
                vfs.call,
                await answered(session, vfs.call, await checked(vfs.call, given), explain === true),
                explain === true,
              ),
            )
          }
          if (tool === DOCTOR_TOOL) {
            const machine = typeof given.machine === 'string' ? given.machine : null
            const found = await workspace.doctor(
              machine === null ? null : MachineName.parse(machine),
            )
            return json({ items: found.map(toFinding) as unknown as JsonValue })
          }
          if (tool === EXPLAINED_SHELL && explain === true) {
            return json(explanationToDict(await session.explain.shell(String(given.command))))
          }
          if (name === 'shell' && operations instanceof McpToolOperations) {
            const token = ctx.mcpReq._meta?.progressToken
            const progress =
              token === undefined
                ? undefined
                : new OutputProgress((value, message) =>
                    ctx.mcpReq.notify({
                      method: 'notifications/progress',
                      params: { progressToken: token, progress: value, message },
                    }),
                  )
            return await operations.shell(String(given.command), ctx.mcpReq.signal, progress)
          }
          return await operations.call(name, given, ctx.mcpReq.signal)
        } catch (err) {
          logger.debug('mcp tool %s failed', name, err)
          // A call that failed is a tool result the agent reads, not a
          // protocol error.
          if (vfs !== undefined) return json(fsError(err).record(), true)
          const text = err instanceof Error ? err.message : String(err)
          return { content: [{ type: 'text', text }], isError: true }
        }
      },
    ),
  )
  return server
}
