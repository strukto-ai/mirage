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

import { VERSION } from '@struktoai/mirage-core/version'
import type { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import * as z from 'zod'
import {
  MirageToolOperations,
  type MirageToolOperationsOptions,
} from '@struktoai/mirage-core/workspace/agent/operations'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'
import {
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

/**
 * An in-process MCP server exposing the Mirage tools; pass it to
 * `options.mcpServers`.
 *
 * The SDK takes zod shapes, so each one restates its tool's input schema
 * from `workspace/agent/descriptions`, descriptions read off the same constants. The
 * server carries the tools the session's profile leaves it
 * (`MirageToolOperations.names`).
 */
export function MirageServer(workspace: Workspace, options: MirageToolOperationsOptions = {}) {
  const session = new Session(workspace, options.sessionId ?? null)
  const operations =
    options.staleWriteProtection === false
      ? new MirageToolOperations(session, false)
      : session.tools
  const read = READ_INPUT.properties
  const write = WRITE_INPUT.properties
  const edit = EDIT_INPUT.properties
  const file = write.files.items.properties
  const change = edit.edits.items.properties
  const grep = GREP_INPUT.properties
  const names = operations.names()
  const code = operations.codeTool()
  const runtime = code?.inputSchema.properties.runtime
  const wait = CODE_WAIT_INPUT.properties
  const budget = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
  return createSdkMcpServer({
    name: 'mirage',
    version: VERSION,
    alwaysLoad: true,
    tools: [
      tool(
        'shell',
        SHELL_DESCRIPTION,
        { command: z.string().describe(SHELL_INPUT.properties.command.description) },
        (args) => operations.call('shell', args),
      ),
      tool(
        'read',
        READ_DESCRIPTION,
        {
          path: z.string().describe(read.path.description),
          offset: z.number().int().min(0).optional().describe(read.offset.description),
          limit: z.number().int().min(1).optional().describe(read.limit.description),
        },
        (args) => operations.call('read', args),
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'write',
        WRITE_DESCRIPTION,
        {
          path: z.string().optional().describe(write.path.description),
          content: z.string().optional().describe(write.content.description),
          files: z
            .array(
              z.object({
                path: z.string().describe(file.path.description),
                content: z.string().describe(file.content.description),
              }),
            )
            .min(1)
            .optional()
            .describe(write.files.description),
        },
        (args) => operations.call('write', args),
      ),
      tool(
        'edit',
        EDIT_DESCRIPTION,
        {
          path: z.string().optional().describe(edit.path.description),
          old_string: z.string().optional().describe(edit.old_string.description),
          new_string: z.string().optional().describe(edit.new_string.description),
          replace_all: z.boolean().optional().describe(edit.replace_all.description),
          edits: z
            .array(
              z.object({
                path: z.string().describe(change.path.description),
                old_string: z.string().describe(change.old_string.description),
                new_string: z.string().describe(change.new_string.description),
                replace_all: z.boolean().optional().describe(change.replace_all.description),
              }),
            )
            .min(1)
            .optional()
            .describe(edit.edits.description),
        },
        (args) => operations.call('edit', args),
      ),
      tool(
        'ls',
        LS_DESCRIPTION,
        { path: z.string().describe(LS_INPUT.properties.path.description) },
        (args) => operations.call('ls', args),
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'grep',
        GREP_DESCRIPTION,
        {
          pattern: z.string().describe(grep.pattern.description),
          path: z.string().describe(grep.path.description),
          ignore_case: z.boolean().optional().describe(grep.ignore_case.description),
          fixed_strings: z.boolean().optional().describe(grep.fixed_strings.description),
          include: z.string().optional().describe(grep.include.description),
          context: z.number().int().min(0).optional().describe(grep.context.description),
          files_with_matches: z.boolean().optional().describe(grep.files_with_matches.description),
          count: z.boolean().optional().describe(grep.count.description),
          max_count: z.number().int().min(1).optional().describe(grep.max_count.description),
        },
        (args) => operations.call('grep', args),
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'glob',
        GLOB_DESCRIPTION,
        {
          pattern: z.string().describe(GLOB_INPUT.properties.pattern.description),
          path: z.string().optional().describe(GLOB_INPUT.properties.path.description),
        },
        (args) => operations.call('glob', args),
        { annotations: { readOnlyHint: true } },
      ),
      ...(code === undefined
        ? []
        : [
            tool(
              code.name,
              code.description,
              {
                code: z.string().describe(code.inputSchema.properties.code.description),
                yield_time_ms: budget.describe(
                  code.inputSchema.properties.yield_time_ms.description,
                ),
                max_output_tokens: budget.describe(
                  code.inputSchema.properties.max_output_tokens.description,
                ),
                ...(runtime === undefined
                  ? {}
                  : { runtime: z.enum(runtime.enum).describe(runtime.description) }),
              },
              (args) => code.execute(args),
            ),
            tool(
              code.wait.name,
              code.wait.description,
              {
                cell_id: z.string().min(1).describe(wait.cell_id.description),
                yield_time_ms: budget.describe(wait.yield_time_ms.description),
                max_tokens: budget.describe(wait.max_tokens.description),
                terminate: z.boolean().optional().describe(wait.terminate.description),
              },
              (args) => code.wait.execute(args),
            ),
          ]),
    ].filter((entry) => names.includes(entry.name)),
  })
}
