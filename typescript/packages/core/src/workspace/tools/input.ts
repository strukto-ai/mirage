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

import { toolInput } from '../../auth/input.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import { Tool } from '../../tools/base.ts'
import type { ToolSpec } from '../../tools/types.ts'
import type { ToolBlock } from './config.ts'

export type ToolInput = Readonly<Record<string, Tool | ToolSpec>>

/** Keep handler instances outside the validated document. */
export function toolDeclaration(name: string, value: Tool | ToolSpec): ToolBlock {
  if (!(value instanceof Tool)) return toolInput(value)
  if (value.source === null) {
    if (value.execute === Tool.prototype.execute) throw new TypeError('Tool must implement execute')
    const { interfaces = {}, auth, ...other } = value.options
    if (auth != null || Object.keys(other).length)
      throw new Error('a host-defined tool takes only interfaces')
    return { source: { cli: name }, interfaces }
  }
  return toolInput({ source: value.source, ...value.options })
}

/** Bind a host tool through the same policy and lifecycle as a CLI. */
export function hostCli(name: string, tool: Tool): CLI {
  return new CLI({
    spec: new CommandSpec({ name, description: tool.description, arguments: tool.arguments }),
    hostTool: true,
    handlers: {
      '': new CLIHandler({
        write: tool.write,
        fn: async (_client, _paths, texts) => {
          const result = await tool.execute(...texts)
          const text = typeof result === 'string' ? result : JSON.stringify(result)
          return [encodeText(text), new IOResult()]
        },
      }),
    },
  })
}
