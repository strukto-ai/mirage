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

import { isRecord } from '../utils/records.ts'
import { sourceHints } from '../workspace/agent/descriptions.ts'
import { errorResult, sameOperation, textResult } from '../workspace/agent/operations.ts'
import { selectTools, type ToolEntry } from '../workspace/tools/catalog.ts'
import { SEARCH_LIMIT } from '../workspace/tools/constants.ts'
import type { ToolFunction } from '../workspace/tools/functions.ts'
import { Session, type Workspace } from '../workspace/workspace/workspace.ts'
import type { MCPTool, ToolResult } from '../workspace/agent/types.ts'

/** Offer one conversation the MCP operations it has discovered. */
export class DeferredTools {
  private readonly session: Session
  private readonly selected = new Map<
    string,
    { owner: ToolFunction['owner']; words: readonly string[] }
  >()

  constructor(session: Session | Workspace) {
    this.session = session instanceof Session ? session : new Session(session, null)
  }

  private search(hints: string): MCPTool {
    const description =
      'Find tools by name or keyword. Matching tools become available on your next turn.'
    return {
      name: 'tools_search',
      description: hints ? `${description}\n${hints}` : description,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', pattern: '\\S', maxLength: 256 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: SEARCH_LIMIT },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: (args) => this.load(args),
    }
  }

  private async load(args: Readonly<Record<string, unknown>>): Promise<ToolResult> {
    if (!isRecord(args) || Object.keys(args).some((key) => key !== 'query' && key !== 'limit'))
      return errorResult('Expected query and optional limit')
    await this.session.loaded()
    const entries = this.session.toolCatalog()
    let matches: ToolEntry[]
    try {
      matches = selectTools(entries, args.query as string, {
        mcp: true,
        limit: args.limit as number,
      })
    } catch (err) {
      if (!(err instanceof Error)) throw err
      return errorResult(err.message)
    }
    const items: { mcp: string }[] = []
    for (const { mcp, fn } of matches) {
      if (!mcp) continue
      this.selected.set(mcp, { owner: fn.owner, words: fn.words })
      items.push({ mcp })
    }
    return textResult(JSON.stringify({ items }))
  }

  /** Search and matching tools that are still available. */
  async list(): Promise<MCPTool[]> {
    await this.session.loaded()
    const visible = this.session.boundTools('mcp')
    const tools = [this.search(sourceHints(visible.values()))]
    for (const [name, { owner, words }] of this.selected) {
      const current = visible.get(name)
      if (sameOperation(current, owner, words)) tools.push(this.session.tools.mcpTool(current))
      else this.selected.delete(name)
    }
    return tools
  }

  /** Only operations loaded in this conversation are callable. */
  async call(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (name === 'tools_search') return this.load(args)
    const selection = this.selected.get(name)
    if (!selection) return errorResult(`${name}: tool unavailable`)
    return this.session.tools.invokeMcp(name, selection.owner, selection.words, args, signal)
  }
}
