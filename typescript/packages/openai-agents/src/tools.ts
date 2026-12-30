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

import { tool } from '@openai/agents'
import type { CallToolResult, MCPCallToolOptions, MCPServer } from '@openai/agents-core'
import { DeferredTools } from '@struktoai/mirage-core/agents/deferred'
import type { CodeRuntime } from '@struktoai/mirage-core/runtime/types'
import {
  CODE_WAIT_DESCRIPTION,
  CODE_WAIT_INPUT,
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
} from '@struktoai/mirage-core/workspace/agent/descriptions'
import {
  codeMode as bindCodeMode,
  MirageToolOperations,
  type MirageToolOperationsOptions,
} from '@struktoai/mirage-core/workspace/agent/operations'
import { Session, type Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type { CodeTool, MCPTool, ToolResult } from '@struktoai/mirage-core/workspace/agent/types'

class DeferredServer implements MCPServer {
  readonly name = 'mirage'
  readonly cacheToolsList = false
  readonly useStructuredContent = true
  private readonly tools: DeferredTools

  constructor(session: Session | Workspace) {
    this.tools = new DeferredTools(session)
  }

  connect(): Promise<void> {
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }

  invalidateToolsCache(): Promise<void> {
    return Promise.resolve()
  }

  async listTools(): ReturnType<MCPServer['listTools']> {
    const current = await this.tools.list()
    return current.map(({ name, description, inputSchema, definition }) => ({
      ...definition,
      name,
      description,
      inputSchema,
    })) as Awaited<ReturnType<MCPServer['listTools']>>
  }

  async callToolResult(
    name: string,
    args: Record<string, unknown> | null,
    _meta?: Record<string, unknown> | null,
    options?: MCPCallToolOptions,
  ): Promise<CallToolResult> {
    const result = await this.tools.call(name, args ?? {}, options?.signal)
    return result.mcp ? (result.mcp as CallToolResult) : result
  }

  async callTool(...args: Parameters<MCPServer['callTool']>) {
    const { content, ...metadata } = await this.callToolResult(...args)
    return Object.assign([...content], metadata)
  }
}

/** Pass one instance per conversation to an Agent's mcpServers array. */
export function deferredTools(session: Session | Workspace): MCPServer {
  return new DeferredServer(session)
}

function codeText(result: ToolResult): string {
  const text = result.content[0]?.text ?? ''
  return result.isError && !text.startsWith('Script failed\n') ? `Script failed\n${text}` : text
}

function codeFunction(
  entry: Pick<MCPTool, 'name' | 'description' | 'execute'>,
  input: CodeTool['inputSchema'] | typeof CODE_WAIT_INPUT,
  rawJs = false,
) {
  const required = new Set<string>(input.required)
  const fields = Object.entries(input.properties)
  const optional = fields.map(([name]) => name).filter((name) => !required.has(name))
  return tool({
    name: entry.name,
    description:
      entry.description +
      (rawJs ? '\nPass JavaScript source in the code field.' : '') +
      ' Use null for optional fields to accept defaults.',
    parameters: {
      type: 'object' as const,
      additionalProperties: false as const,
      properties: Object.fromEntries(
        fields.map(([name, field]) => [
          name,
          required.has(name) ? field : { anyOf: [field, { type: 'null' }] },
        ]),
      ),
      required: Object.keys(input.properties),
    },
    execute: async (args, _context, details) => {
      const given = Object.fromEntries(
        Object.entries(args as Record<string, unknown>).filter(
          ([key, value]) => value !== null || !optional.includes(key),
        ),
      )
      return codeText(await entry.execute(given, details?.signal))
    },
  })
}

/**
 * Pass `tools: [codeMode(session), codeWait(session)]` to an OpenAI agent
 * to run programs and collect output. A workspace uses its default session.
 * Programs share the session's files, permissions and
 * stored values. Pin a runtime or let the agent choose when both are available.
 *
 * @throws If the session cannot run code on the requested runtime.
 */
export function codeMode(session: Session | Workspace, runtime?: CodeRuntime) {
  const code = bindCodeMode(session, runtime)
  return codeFunction(code, code.inputSchema, code.rawJs)
}

/** Collect output or stop a program started by the companion Code Mode tool. */
export function codeWait(session: Session | Workspace, runtime?: CodeRuntime) {
  const operations = session.tools
  const code = operations.codeTool(runtime)
  if (code) return codeFunction(code.wait, CODE_WAIT_INPUT)
  const id = session instanceof Session ? session.sessionId : session.defaultSessionId
  if (!session.codeCells.count(id)) throw new Error('code_wait is unavailable for this session')
  return codeFunction(
    {
      name: 'code_wait',
      description: CODE_WAIT_DESCRIPTION,
      execute: (args, signal) => operations.call('code_wait', args, signal),
    },
    CODE_WAIT_INPUT,
  )
}

/**
 * Returns Mirage's shell and file tools as OpenAI Agents function tools,
 * plus `code_execute` and `code_wait` when the session can run a program on Monty or QuickJS.
 * A session with an outstanding cell keeps `code_wait` even when it can no longer start programs.
 *
 * The set is `MirageToolOperations.names`. Each tool has the shared input
 * schema and answers with the text the MCP tool of the same name answers. `read` also hands an
 * image or a PDF to the model as input it can see. They work with Chat
 * Completions and Responses; with Responses, `shellTool` over
 * `MirageShellExecutor` and `applyPatchTool` over `MirageEditor` are the hosted
 * alternative.
 */
export function mirageTools(ws: Workspace, options: MirageToolOperationsOptions = {}) {
  const session = new Session(ws, options.sessionId ?? null)
  const operations =
    options.staleWriteProtection === false
      ? new MirageToolOperations(session, false)
      : session.tools
  const names = operations.names()
  const call = async (name: string, args: unknown): Promise<string> =>
    (await operations.call(name, args as Record<string, unknown>)).content[0]?.text ?? ''
  const mirageTool = (name: string, description: string, input: object) =>
    tool({
      name,
      description,
      parameters: { ...input, additionalProperties: true } as never,
      strict: false,
      execute: (args) => call(name, args),
    })
  const tools = [
    mirageTool('shell', SHELL_DESCRIPTION, SHELL_INPUT),
    tool({
      name: 'read',
      description: `${READ_DESCRIPTION} Images and PDFs come back as input the model can see.`,
      parameters: { ...READ_INPUT, additionalProperties: true } as never,
      strict: false,
      execute: async (args) => {
        const { path, offset, limit } = args as { path: string; offset?: number; limit?: number }
        const out = await operations.readMedia(path, offset, limit)
        if ('content' in out) return out.content[0]?.text ?? ''
        const data = Uint8Array.from(out.data)
        if (out.kind === 'file') {
          return {
            type: 'file' as const,
            file: { data, mediaType: out.mimeType, filename: out.filename },
          }
        }
        return { type: 'image' as const, image: { data, mediaType: out.mimeType } }
      },
    }),
    mirageTool('write', WRITE_DESCRIPTION, WRITE_INPUT),
    mirageTool('edit', EDIT_DESCRIPTION, EDIT_INPUT),
    mirageTool('ls', LS_DESCRIPTION, LS_INPUT),
    mirageTool('grep', GREP_DESCRIPTION, GREP_INPUT),
    mirageTool('glob', GLOB_DESCRIPTION, GLOB_INPUT),
  ].filter((entry) => names.includes(entry.name))
  if (names.includes('code_execute')) tools.push(codeMode(session))
  if (names.includes('code_wait')) tools.push(codeWait(session))
  return tools
}
