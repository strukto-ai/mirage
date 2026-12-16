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

import type { CodeRuntime } from '../../runtime/types.ts'
import { shellJoin } from '../../shell/join.ts'
import type { Operation } from '../cli/declarations.ts'
import { rank } from '../cli/discovery.ts'
import {
  type CLIFunction,
  operationsOf,
  pythonFunctions,
  resolveFunctions,
} from '../cli/functions.ts'
import { toolName } from '../cli/registry.ts'
import type { CLIInstall, MCPInstall } from '../cli/types.ts'
import { allowed } from '../documentation/render.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import type { ToolMatch, ToolSourceSummary } from './types.ts'

export interface ToolEntry {
  source: string
  kind: string
  fn: CLIFunction
  cli?: string
  mcp?: string
  codeMode: Partial<Record<CodeRuntime, string>>
}

function kind(install: CLIInstall | MCPInstall): string {
  if ('source' in install || install.cli.mcp) return 'mcp'
  const { cli } = install
  if (cli.openapi) return 'openapi'
  if (cli.functions) return 'functions'
  if (cli.script) return 'script'
  if (cli.program) return 'program'
  return 'cli'
}

/** Resolve names across all installs before selecting permitted paths. */
export function toolCatalog(
  registry: MountRegistry,
  session: SessionState,
  runtimes: readonly CodeRuntime[],
): ToolEntry[] {
  const operations = operationsOf(registry.clis.registrations())
  const entries = new Map<readonly string[], ToolEntry>()
  for (const { install, fn } of operations) {
    if (allowed(session, registry, session.cwd, fn.words, false, true)) {
      const entry: ToolEntry = { source: toolName(install), kind: kind(install), fn, codeMode: {} }
      if ('cli' in install && install.shellEnabled !== false) entry.cli = shellJoin(fn.words)
      entries.set(fn.words, entry)
    }
  }

  function visible(target: 'mcp' | 'code' | 'codex') {
    return new Map(
      [...resolveFunctions(operations, target)].filter(([, fn]) => entries.has(fn.words)),
    )
  }

  for (const [name, fn] of visible('mcp')) {
    const entry = entries.get(fn.words)
    if (entry) {
      entry.mcp = name
      entry.fn = fn
    }
  }
  if (runtimes.includes('monty')) {
    for (const [name, fn] of pythonFunctions(visible('code'))) {
      const entry = entries.get(fn.words)
      if (entry) entry.codeMode.monty = name
    }
  }
  if (runtimes.includes('quickjs')) {
    const target = registry.codeMode === 'codex' ? 'codex' : 'code'
    for (const [name, fn] of visible(target)) {
      const entry = entries.get(fn.words)
      if (entry) entry.codeMode.quickjs = name
    }
  }
  return [...entries.values()]
}

export function sources(entries: ToolEntry[]): ToolSourceSummary[] {
  const rows = new Map<string, ToolSourceSummary>()
  for (const entry of entries) {
    const codeMode = Object.keys(entry.codeMode).length > 0
    if (!entry.cli && !entry.mcp && !codeMode) continue
    const row = rows.get(entry.source) ?? {
      name: entry.source,
      kind: entry.kind,
      cli: entry.cli ? (entry.fn.words[0] ?? null) : null,
      mcp: false,
      code_mode: false,
    }
    if (entry.mcp) row.mcp = true
    if (codeMode) row.code_mode = true
    rows.set(entry.source, row)
  }
  return [...rows.values()]
}

export function searchTools(
  entries: ToolEntry[],
  query: string,
  options: { cli?: boolean; mcp?: boolean; code_mode?: boolean; limit?: number },
): ToolMatch[] {
  if (typeof query !== 'string' || !query.trim() || Array.from(query).length > 256)
    throw new Error('query must contain 1 to 256 characters')
  const { cli = false, mcp = false, code_mode: codeMode = false, limit = 8 } = options
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('limit must be an integer between 1 and 100')
  if (![cli, mcp, codeMode].every((flag) => typeof flag === 'boolean'))
    throw new Error('cli, mcp and code_mode must be booleans')
  const term = query.trim()
  const all = !cli && !mcp && !codeMode
  const rows = new Map<string, ToolMatch>()
  const documents = new Map<string, Operation>()
  const exact: ToolMatch[] = []
  for (const entry of entries) {
    const { description, inputSchema } = entry.fn
    const row: ToolMatch = { source: entry.source, description, inputSchema }
    const names: string[] = []
    if ((cli || all) && entry.cli) {
      row.cli = entry.cli
      names.push(entry.cli)
    }
    if ((mcp || all) && entry.mcp) {
      row.mcp = entry.mcp
      names.push(entry.mcp)
    }
    if ((codeMode || all) && Object.keys(entry.codeMode).length) {
      row.code_mode = entry.codeMode
      names.push(...Object.values(entry.codeMode))
    }
    if (!names.length) continue
    if (entry.cli && !all && !cli) names.push(entry.cli)
    const key = [entry.source, ...new Set(names)].join('\n')
    rows.set(key, row)
    if (names.includes(term)) exact.push(row)
    else documents.set(key, { name: key, description, inputSchema, definition: undefined })
  }
  const ranked = rank(documents, term)
  for (const fn of ranked) {
    if (exact.length >= limit) break
    const row = rows.get(fn.name)
    if (row) exact.push(row)
  }
  return exact.slice(0, limit)
}
