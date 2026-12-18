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

export const SearchSyntax = Object.freeze({
  RIPGREP: 'ripgrep', // rg regex
  RIPGREP_FIXED: 'ripgrep-fixed', // rg -F
  GREP_BASIC: 'grep-basic', // grep or grep -G
  GREP_EXTENDED: 'grep-extended', // grep -E
  GREP_FIXED: 'grep-fixed', // grep -F
} as const)
export type SearchSyntax = (typeof SearchSyntax)[keyof typeof SearchSyntax]

export const SearchMode = Object.freeze({
  INSENSITIVE: 'insensitive', // Ignore case after resolving -i and smart case.
  WORD: 'word', // Match whole words.
  LINE: 'line', // Match a whole record.
  MULTILINE: 'multiline', // Allow matches across records.
  DOTALL: 'dotall', // Let dot match newlines in multiline mode.
  BYTES: 'bytes', // Use byte-oriented matching rules.
  CRLF: 'crlf', // Recognize CRLF record boundaries.
  NUL_RECORDS: 'nul-records', // Separate records with NUL.
  TEXT: 'text', // Search binary input as text.
  BINARY: 'binary', // Apply rg's explicit --binary policy.
  SKIP_BINARY: 'skip-binary', // Apply grep's binary-without-match policy.
  NO_BOM: 'no-bom', // Disable rg's automatic BOM handling.
} as const)
export type SearchMode = (typeof SearchMode)[keyof typeof SearchMode]

interface Substring {
  readonly kind: 'substring'
  readonly text: string
}
interface FoldedSubstring {
  readonly kind: 'folded-substring'
  readonly text: string
}
interface AllOf {
  readonly kind: 'all-of'
  readonly parts: readonly SubstringFilter[]
}
interface AnyOf {
  readonly kind: 'any-of'
  readonly parts: readonly SubstringFilter[]
}

/** Match UTF-8 bytes exactly or fold ASCII A–Z on both sides. */
export type Leaf = Substring | FoldedSubstring

/** All parts in the same file in any order, or any one of the parts. */
export type SubstringFilter = Leaf | AllOf | AnyOf

/**
 * What to search for and which files are eligible.
 *
 * Keep uncertain files, ignore files and repository markers. Mirage
 * verifies candidates against the original pattern.
 */
export interface FileSearchQuery {
  /** Every matching file satisfies this condition. Null rules out nothing. */
  readonly prefilter: SubstringFilter | null

  /** Original arguments in order after shell expansion. Any alternative can match. */
  readonly patterns: readonly string[] | null

  /** Effective command matcher. null when the original patterns are withheld. */
  readonly syntax: SearchSyntax | null

  /** Sorted, distinct non-default settings. [] means defaults. null means withheld. */
  readonly modes: readonly SearchMode[] | null

  /** False lets the mount skip this file. Pass a path relative to the search scope. */
  readonly shouldSearchFile: (key: string) => boolean
  /** False lets the mount skip this entire subtree. Pass a path relative to the search scope. */
  readonly shouldEnterDirectory: (key: string) => boolean
  /** Largest eligible regular file in bytes. Omit for no size limit. */
  readonly maxFilesize?: number
  /** Require all leaves in at least one group. Null permits every file. */
  literalGroups(): readonly (readonly Leaf[])[] | null
}

const MAX_LEAVES = 64

/** Count groups and leaf occurrences before expanding products. */
function size(node: SubstringFilter): [number, number] {
  if ('text' in node) return [1, 1]
  let groups = node.kind === 'all-of' ? 1 : 0
  let leaves = 0
  for (const part of node.parts) {
    const [n, count] = size(part)
    if (node.kind === 'all-of') {
      leaves = leaves * n + groups * count
      groups *= n
    } else {
      groups += n
      leaves += count
    }
    if (leaves > MAX_LEAVES) break
  }
  return [groups, leaves]
}

/** Drop the last factor of the first conjunction. Keep every alternative. */
function weaken(node: SubstringFilter): SubstringFilter {
  if (node.kind === 'all-of') {
    const parts = node.parts.slice(0, -1)
    return parts.length === 1 && parts[0] !== undefined ? parts[0] : { kind: 'all-of', parts }
  }
  if (node.kind === 'any-of') {
    for (const [i, part] of node.parts.entries()) {
      const weaker = weaken(part)
      if (weaker !== part) {
        const parts = node.parts.slice()
        parts[i] = weaker
        return { kind: 'any-of', parts }
      }
    }
  }
  return node
}

function groups(node: SubstringFilter): Leaf[][] {
  if (node.kind === 'any-of') return node.parts.flatMap(groups)
  if (node.kind === 'all-of') {
    let result: Leaf[][] = [[]]
    for (const part of node.parts) {
      const choices = groups(part)
      result = result.flatMap((prefix) => choices.map((choice) => [...prefix, ...choice]))
    }
    return result
  }
  return [[node]]
}

/** Build the immutable query once per scope. The command owns the frozen shared values. */
export function fileSearchQuery(fields: Omit<FileSearchQuery, 'literalGroups'>): FileSearchQuery {
  return Object.freeze({
    ...fields,
    literalGroups(this: FileSearchQuery): readonly (readonly Leaf[])[] | null {
      if (this.prefilter === null) return null
      let node = this.prefilter
      while (size(node)[1] > MAX_LEAVES) {
        const weaker = weaken(node)
        if (weaker === node) return null
        node = weaker
      }
      return groups(node)
    },
  })
}

function validOriginals(q: Partial<FileSearchQuery>): boolean {
  if (q.patterns === null && q.syntax === null && q.modes === null) return true
  return (
    Array.isArray(q.patterns) &&
    q.patterns.length > 0 &&
    q.patterns.every((p: unknown) => typeof p === 'string') &&
    q.syntax !== undefined &&
    q.syntax !== null &&
    Object.values(SearchSyntax).includes(q.syntax) &&
    Array.isArray(q.modes) &&
    q.modes.every(
      (m: SearchMode, index: number, modes: SearchMode[]) =>
        Object.values(SearchMode).includes(m) && (index === 0 || (modes[index - 1] ?? '') < m),
    )
  )
}

/** Direct dispatch accepts unknown arguments. The compiler decoder checks the tree. */
export function fileSearchQueryArg(value: unknown): FileSearchQuery {
  if (value !== null && typeof value === 'object') {
    const q = value as Partial<FileSearchQuery>
    if (
      (q.prefilter === null || (typeof q.prefilter === 'object' && !Array.isArray(q.prefilter))) &&
      typeof q.literalGroups === 'function' &&
      validOriginals(q) &&
      typeof q.shouldSearchFile === 'function' &&
      typeof q.shouldEnterDirectory === 'function' &&
      (q.maxFilesize === undefined || typeof q.maxFilesize === 'number')
    )
      return q as FileSearchQuery
  }
  throw new TypeError('search_files() needs a FileSearchQuery')
}
