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

import { encodeBase64 } from '@struktoai/mirage-core/stdlib/base64'
import type { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { jsonSchema, tool, type ToolSet } from 'ai'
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
  MirageToolOperations,
  type MirageToolOperationsOptions,
} from '@struktoai/mirage-core/workspace/agent/operations'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type { ToolResult } from '@struktoai/mirage-core/workspace/agent/types'

export { MIRAGE_SYSTEM_PROMPT, buildSystemPrompt } from '@struktoai/mirage-core/agents/prompt'
export type { BuildSystemPromptOptions } from '@struktoai/mirage-core/agents/prompt'

interface Answer {
  text: string
  isError: boolean
  cell_id?: string
}

type ReadAnswer =
  | Answer
  | { kind: 'media'; path: string; mimeType: string; base64: string; bytes: number }

function answer(result: ToolResult): Answer {
  return {
    text: result.content[0]?.text ?? '',
    isError: result.isError === true,
    ...(result.cellId === undefined ? {} : { cell_id: result.cellId }),
  }
}

/**
 * Returns Mirage's shell and file tools as AI SDK tools to spread into
 * `tools`, plus `code_execute` and `code_wait` when the session can run a program on
 * Monty or QuickJS. A session with an outstanding cell keeps `code_wait`
 * even when it can no longer start programs.
 *
 * The set is `MirageToolOperations.names`; `options` takes `sessionId` and
 * `staleWriteProtection`.
 *
 * Each tool has the shared input schema and answers
 * `{ text, isError }` as the MCP tool of the same name does. `read` also
 * hands an image or a PDF to the model as a file, which the AI SDK can
 * carry and the text answer cannot.
 */
export function mirageTools(ws: Workspace, options: MirageToolOperationsOptions = {}): ToolSet {
  const session = new Session(ws, options.sessionId ?? null)
  const operations =
    options.staleWriteProtection === false
      ? new MirageToolOperations(session, false)
      : session.tools
  const mirageTool = (
    name: string,
    description: string,
    input: object,
    execute = (args: Record<string, unknown>, signal?: AbortSignal) =>
      operations.call(name, args, signal),
  ) =>
    tool({
      description,
      inputSchema: jsonSchema<Record<string, unknown>>(input as never),
      execute: async (args, { abortSignal }) => answer(await execute(args, abortSignal)),
    })
  const all: ToolSet = {
    shell: mirageTool('shell', SHELL_DESCRIPTION, SHELL_INPUT),
    read: tool({
      description: `${READ_DESCRIPTION} Images and PDFs come back as files the model can see.`,
      inputSchema: jsonSchema<Record<string, unknown>>(READ_INPUT as never),
      execute: async (args: Record<string, unknown>): Promise<ReadAnswer> => {
        const out = await operations.readMedia(
          args.path as string,
          args.offset as number | undefined,
          args.limit as number | undefined,
        )
        if ('content' in out) return answer(out)
        return {
          kind: 'media',
          path: out.path,
          mimeType: out.mimeType,
          base64: encodeBase64(out.data),
          bytes: out.bytes,
        }
      },
      toModelOutput: ({ output }) => {
        const out: ReadAnswer = output
        if ('kind' in out) {
          return {
            type: 'content',
            value: [
              { type: 'text', text: `[${out.path}] ${out.mimeType} (${String(out.bytes)} bytes)` },
              { type: 'file', data: { type: 'data', data: out.base64 }, mediaType: out.mimeType },
            ],
          }
        }
        return out.isError
          ? { type: 'error-text', value: out.text }
          : { type: 'text', value: out.text }
      },
    }),
    write: mirageTool('write', WRITE_DESCRIPTION, WRITE_INPUT),
    edit: mirageTool('edit', EDIT_DESCRIPTION, EDIT_INPUT),
    ls: mirageTool('ls', LS_DESCRIPTION, LS_INPUT),
    grep: mirageTool('grep', GREP_DESCRIPTION, GREP_INPUT),
    glob: mirageTool('glob', GLOB_DESCRIPTION, GLOB_INPUT),
  }
  const code = operations.codeTool()
  if (code !== undefined) {
    all[code.name] = mirageTool(code.name, code.description, code.inputSchema, code.execute)
  }
  all.code_wait = mirageTool('code_wait', CODE_WAIT_DESCRIPTION, CODE_WAIT_INPUT)
  const names = operations.names()
  return Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name)))
}
