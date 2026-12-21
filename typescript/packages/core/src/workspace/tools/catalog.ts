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
import { SEARCH_LIMIT } from './constants.ts'
import { checked, select } from './search/query.ts'
import type { Candidate } from './search/types.ts'
import { type ToolFunction, compiledTools, pythonFunctions } from './functions.ts'
import type { ToolMatch, ToolSourceSummary } from './types.ts'
import { allowed } from '../documentation/render.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'

export interface ToolEntry {
  source: string
  kind: string
  fn: ToolFunction
  cli?: string
  mcp?: string
  codeMode: Partial<Record<CodeRuntime, string>>
}

/** Resolve names across all installs before selecting permitted paths. */
export function toolCatalog(
  registry: MountRegistry,
  session: SessionState,
  runtimes: readonly CodeRuntime[],
): ToolEntry[] {
  const compiled = compiledTools(registry.tools)
  const entries = new Map<readonly string[], ToolEntry>()
  for (const fn of compiled.operations) {
    if (allowed(session, registry, session.cwd, fn.words, false, true)) {
      const entry: ToolEntry = { source: fn.sourceName, kind: fn.kind, fn, codeMode: {} }
      if (fn.shellEnabled) entry.cli = shellJoin(fn.words)
      entries.set(fn.words, entry)
    }
  }

  function visible(target: 'mcp' | 'code' | 'codex') {
    return new Map([...compiled.resolve(target)].filter(([, fn]) => entries.has(fn.words)))
  }

  for (const [name, fn] of visible('mcp')) {
    const entry = entries.get(fn.words)
    if (entry) {
      entry.mcp = name
      entry.fn = fn
    }
  }
  if (runtimes.length === 0) return [...entries.values()]
  const code = visible(registry.codeMode === 'codex' ? 'codex' : 'code')
  if (runtimes.includes('monty')) {
    for (const [name, fn] of pythonFunctions(code)) {
      const entry = entries.get(fn.words)
      if (entry) entry.codeMode.monty = name
    }
  }
  if (runtimes.includes('quickjs')) {
    for (const [name, fn] of code) {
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

interface SearchToolsOptions {
  cli?: boolean
  mcp?: boolean
  code_mode?: boolean
  limit?: number | null
}

export function selectTools(
  entries: ToolEntry[],
  query: string,
  options: SearchToolsOptions,
): ToolEntry[] {
  const { cli = false, mcp = false, code_mode: codeMode = false } = options
  const [term, limit] = checked(query, options.limit === undefined ? SEARCH_LIMIT : options.limit)
  if (![cli, mcp, codeMode].every((flag) => typeof flag === 'boolean'))
    throw new Error('cli, mcp and code_mode must be booleans')
  const all = !cli && !mcp && !codeMode
  const candidates: Candidate<ToolEntry>[] = []
  for (const entry of entries) {
    const names = []
    if ((cli || all) && entry.cli) names.push(entry.cli)
    if ((mcp || all) && entry.mcp) names.push(entry.mcp)
    if (codeMode || all) names.push(...Object.values(entry.codeMode))
    if (names.length) candidates.push({ value: entry, operation: entry.fn, names })
  }
  return select(candidates, term, limit)
}

export function searchTools(
  entries: ToolEntry[],
  query: string,
  options: SearchToolsOptions,
): ToolMatch[] {
  const all = !options.cli && !options.mcp && !options.code_mode
  return selectTools(entries, query, options).map((entry) => {
    const { description, inputSchema, readOnly, outputSchema } = entry.fn
    const row: ToolMatch = {
      source: entry.source,
      description,
      inputSchema: structuredClone(inputSchema),
      readOnlyHint: readOnly,
    }
    if (outputSchema !== null) row.outputSchema = structuredClone(outputSchema)
    if ((all || options.cli) && entry.cli) row.cli = entry.cli
    if ((all || options.mcp) && entry.mcp) row.mcp = entry.mcp
    if ((all || options.code_mode) && Object.keys(entry.codeMode).length)
      row.code_mode = { ...entry.codeMode }
    return row
  })
}
