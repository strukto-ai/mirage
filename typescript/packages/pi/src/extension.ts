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
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type InlineExtension,
} from '@earendil-works/pi-coding-agent'
import { buildSystemPrompt } from '@struktoai/mirage-core/agents/prompt'
import { bindOperations, type MirageOperationsOptions } from './operations.ts'

/**
 * Options for `mirageExtension`: `cwd` (default `/`), `systemPrompt` (a
 * string to append, or `false` for none), plus `staleWriteProtection` and
 * `sessionId` from `MirageOperationsOptions`.
 */
export interface MirageExtensionOptions extends MirageOperationsOptions {
  cwd?: string
  systemPrompt?: string | false
}

function bashAtCwd(operations: BashOperations, cwd: string): BashOperations {
  return {
    exec: (command, _hostCwd, options) => operations.exec(command, cwd, options),
  }
}

function readTool(
  cwd: string,
  { operations, versions }: ReturnType<typeof bindOperations>,
): ReturnType<typeof createReadToolDefinition> {
  return {
    ...createReadToolDefinition(cwd, { operations: operations.read }),
    async execute(...args) {
      // Pi applies offsets, limits and output caps after readFile. Only the
      // returned text shows whether the agent received this entire version.
      let file: Awaited<ReturnType<typeof versions.read>> | undefined
      const tool = createReadToolDefinition(cwd, {
        operations: {
          access: operations.read.access,
          readFile: async (path) => {
            file = await versions.read(path)
            return Buffer.from(file.data)
          },
        },
      })
      const result = await tool.execute(...args)
      const part = result.content[0]
      if (file && part?.type === 'text' && Buffer.from(part.text).equals(file.data)) {
        file.markSeen()
      }
      return result
    },
  }
}

/**
 * Returns a Pi `InlineExtension` named `mirage` that registers all seven
 * tools against `ws` and appends a mount-aware system prompt.
 */
export function mirageExtension(ws: Workspace, opts: MirageExtensionOptions = {}): InlineExtension {
  const cwd = opts.cwd ?? '/'
  const bound = bindOperations(ws, opts)
  const ops = bound.operations
  const userBash = bashAtCwd(ops.bash, cwd)
  return {
    name: 'mirage',
    factory: (pi) => {
      pi.registerTool(readTool(cwd, bound))
      pi.registerTool(createWriteToolDefinition(cwd, { operations: ops.write }))
      pi.registerTool(createEditToolDefinition(cwd, { operations: ops.edit }))
      pi.registerTool(createBashToolDefinition(cwd, { operations: ops.bash }))
      pi.registerTool(createGrepToolDefinition(cwd, { operations: ops.grep }))
      pi.registerTool(createFindToolDefinition(cwd, { operations: ops.find }))
      pi.registerTool(createLsToolDefinition(cwd, { operations: ops.ls }))
      pi.on('user_bash', () => ({ operations: userBash }))
      const systemPrompt = opts.systemPrompt
      if (systemPrompt !== false) {
        pi.on('before_agent_start', async (event) => ({
          systemPrompt: `${event.systemPrompt}\n\n${systemPrompt ?? (await buildSystemPrompt({ workspace: ws, sessionId: opts.sessionId }))}`,
        }))
      }
    },
  }
}
