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

import type { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { toStandardSchema } from '@mastra/core/schema'
import { createTool } from '@mastra/core/tools'
import {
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
  MirageToolOperations,
  type MirageToolOperationsOptions,
} from '@struktoai/mirage-core/workspace/agent/operations'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'

export { MIRAGE_SYSTEM_PROMPT, buildSystemPrompt } from '@struktoai/mirage-core/agents/prompt'
export type { BuildSystemPromptOptions } from '@struktoai/mirage-core/agents/prompt'

/**
 * Returns Mirage's shell and file tools as Mastra tools, plus `code_execute` and `code_wait`
 * when the session can run a program on Monty or QuickJS.
 *
 * Each is a `createTool()` with the id `mirage-<tool>`, as far as
 * `MirageToolOperations.names` lists it; `options` takes `sessionId` and
 * `staleWriteProtection`.
 *
 * Each tool has the shared input schema and answers
 * `{ text, isError }` as the MCP tool of the same name does.
 */
export function mirageTools(ws: Workspace, options: MirageToolOperationsOptions = {}) {
  const session = new Session(ws, options.sessionId ?? null)
  const operations =
    options.staleWriteProtection === false
      ? new MirageToolOperations(session, false)
      : session.tools
  const mirageTool = (
    name: string,
    description: string,
    input: object,
    execute = (args: Record<string, unknown>) => operations.call(name, args),
  ) =>
    createTool({
      id: `mirage-${name}`,
      description,
      inputSchema: toStandardSchema<Record<string, unknown>>(input as never),
      execute: async (args) => {
        const result = await execute(args)
        return {
          text: result.content[0]?.text ?? '',
          isError: result.isError === true,
          ...(result.cellId === undefined ? {} : { cell_id: result.cellId }),
        }
      },
    })
  const code = operations.codeTool()
  const all = {
    shell: mirageTool('shell', SHELL_DESCRIPTION, SHELL_INPUT),
    read: mirageTool('read', READ_DESCRIPTION, READ_INPUT),
    write: mirageTool('write', WRITE_DESCRIPTION, WRITE_INPUT),
    edit: mirageTool('edit', EDIT_DESCRIPTION, EDIT_INPUT),
    ls: mirageTool('ls', LS_DESCRIPTION, LS_INPUT),
    grep: mirageTool('grep', GREP_DESCRIPTION, GREP_INPUT),
    glob: mirageTool('glob', GLOB_DESCRIPTION, GLOB_INPUT),
    ...(code === undefined
      ? {}
      : {
          code_execute: mirageTool(code.name, code.description, code.inputSchema, code.execute),
          code_wait: mirageTool(
            code.wait.name,
            code.wait.description,
            code.wait.inputSchema,
            code.wait.execute,
          ),
        }),
  }
  const names = operations.names()
  return Object.fromEntries(
    Object.entries(all).filter(([name]) => names.includes(name)),
  ) as Partial<typeof all>
}
