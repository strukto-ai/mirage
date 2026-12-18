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

import type { SqlAccessor } from '../../accessor/sql.ts'
import type { FileEntry, FileSearchQuery, Leaf, PathSpec, SubstringFilter } from '../../types.ts'
import { norm } from '../../utils/path.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { mountedPath } from '../../utils/key_prefix.ts'
import { SqlDialect, type SqlRow, type SqlValue } from '../../vfs/sql/types.ts'
import { candidateFiles, MAX_PARAMS, READ_RUN_BYTES } from './constants.ts'
import { fillBytes } from './data.ts'
import { inodeOf, inodeStat, isFile } from './inode.ts'
import { namesOf } from './path.ts'

const MAX_CANDIDATES = 512
// For a dense result the ordinary tree walk can batch reads beyond the
// inline allowance, where a partial search answer would read each separately.
const MAX_GROUPED = 64

function literalMatch(fold: boolean): string {
  const folded = (blob: string): string => (fold ? `CAST(lower(${blob}) AS BLOB)` : blob)
  return `(instr(${folded('b.data')}, ?) > 0 OR
       (length(b.data) = ? AND instr(${folded('substr(b.data, ?)')}, ?) > 0) OR
       (b.chunk_index > 0 AND instr(${folded('substr(b.data, 1, ?)')}, ?) > 0))`
}

/** Look for any of these leaves in one pass over a file's chunk rows. */
function chunkMatches(terms: readonly Leaf[], literals: Leaf[]): string {
  literals.push(...terms)
  const predicates = terms.map((term) => literalMatch(term.kind === 'folded-substring'))
  if (terms.some((term) => term.kind === 'folded-substring')) {
    // SQLite folds BLOBs as database-encoded text and may stop at a NUL.
    predicates.push("CAST('A' AS BLOB) <> X'41' OR instr(b.data, X'00') > 0")
  }
  // Keep potential UTF-16 files for rg's BOM decoding.
  predicates.push("(b.chunk_index = 0 AND substr(b.data, 1, 1) IN (X'FE', X'FF'))")
  return `EXISTS (
      SELECT 1 FROM fs_data b WHERE b.ino = t.ino AND
      (${predicates.join(' OR ')}))`
}

function matchesRequirement(prefilter: SubstringFilter, literals: Leaf[]): string {
  if ('text' in prefilter) return chunkMatches([prefilter], literals)
  // Each AND child gets its own file predicate since its bytes may be in
  // different chunk rows. OR siblings that are leaves share one scan.
  const alternatives: Leaf[] = []
  const predicates: string[] = []
  const anyOf = prefilter.kind === 'any-of'
  for (const part of prefilter.parts) {
    if (anyOf && 'text' in part) alternatives.push(part)
    else predicates.push(matchesRequirement(part, literals))
  }
  if (alternatives.length) predicates.push(chunkMatches(alternatives, literals))
  return `(${predicates.join(anyOf ? ' OR ' : ' AND ')})`
}

/** Find possible matches in SQLite chunk rows. */
async function candidates(
  accessor: SqlAccessor,
  path: PathSpec,
  prefilter: SubstringFilter | null,
  inlineBytes: number | null,
  maxFilesize?: number,
): Promise<SqlRow[] | null> {
  const grouped = inlineBytes !== null
  const sizeLimited =
    grouped && maxFilesize !== undefined && maxFilesize >= 0 && Number.isSafeInteger(maxFilesize)
  if (
    accessor.driver.dialect !== SqlDialect.SQLITE ||
    prefilter == null ||
    (grouped && accessor.synced())
  )
    return null
  const literals: Leaf[] = []
  const matches = matchesRequirement(prefilter, literals)
  if (
    6 * literals.length + 5 + Number(sizeLimited) > MAX_PARAMS ||
    literals.some((term) => !term.text || /[^ -~]/.test(term.text))
  )
    return null
  const chunkSize = await accessor.chunkSize()
  const names = [...accessor.rootNames, ...namesOf(norm(path.mountPath))]
  const params: SqlValue[] = [names.map((name) => name + '/').join('')]
  if (sizeLimited) params.push(maxFilesize)
  for (const term of literals) {
    const literal = term.kind === 'folded-substring' ? term.text.toLowerCase() : term.text
    // A needle no longer than a chunk spans at most two rows. One of
    // its halves must appear in full.
    const needle = new TextEncoder().encode(literal.slice(0, chunkSize))
    const cut = Math.ceil(needle.length / 2)
    const first = needle.subarray(0, cut)
    const second = cut === needle.length ? first : needle.subarray(cut)
    const overlap = needle.length - 1
    params.push(needle, chunkSize, -overlap, first, overlap, second)
  }
  params.push((grouped ? MAX_GROUPED : MAX_CANDIDATES) + 1)
  if (grouped) {
    const room = Math.min(READ_RUN_BYTES, inlineBytes)
    const small = Math.min(room, 8 * chunkSize)
    params.push(small, small, room)
  }
  const sql = candidateFiles(matches, grouped, sizeLimited)
  const rows = await accessor.query(sql, params)
  return rows[0]?.rel === null ? null : rows
}

export async function filesContaining(
  accessor: SqlAccessor,
  path: PathSpec,
  text: string,
  ignoreCase: boolean,
): Promise<PathSpec[] | null> {
  if (!text || /[^ -~]/.test(text)) return null
  let prefilter: Leaf = { kind: 'substring', text }
  if (ignoreCase) {
    // Legacy search also covers matchers whose folds go beyond ASCII.
    const literal = text
      .toLowerCase()
      .split(/[iks]/)
      .reduce((a, b) => (a.length >= b.length ? a : b))
    if (!literal) return null
    prefilter = { kind: 'folded-substring', text: literal }
  }
  const rows = await candidates(accessor, path, prefilter, null)
  if (rows === null || rows.length > MAX_CANDIDATES) return null
  const base = rstripSlash(path.mountPath)
  return rows.map((row) => mountedPath(path, `${base}/${String(row.rel)}`))
}

/** A single snapshot supplies the candidates, stats and complete small bodies. */
export async function searchFiles(
  accessor: SqlAccessor,
  path: PathSpec,
  query: FileSearchQuery,
  inlineBytes: number,
): Promise<AsyncIterable<FileEntry> | null> {
  const rows = await candidates(accessor, path, query.prefilter, inlineBytes, query.maxFilesize)
  if (rows === null) return null
  const files = new Map<string, SqlRow[]>()
  for (const row of rows) {
    const rel = String(row.rel)
    const chunks = files.get(rel) ?? []
    chunks.push(row)
    files.set(rel, chunks)
    if (files.size > MAX_GROUPED) return null
  }
  const base = rstripSlash(path.mountPath)
  async function* entries(): AsyncIterable<FileEntry> {
    const cs = await accessor.chunkSize()
    for (const [rel, chunks] of files) {
      const hit = mountedPath(path, `${base}/${rel}`)
      const node = inodeOf(chunks[0])
      if (node === null || !isFile(node)) {
        yield { path: hit }
        continue
      }
      const stat = inodeStat(hit.mountPath, node)
      if (chunks[0]?.chunk_index === null) yield { path: hit, stat }
      else yield { path: hit, stat, content: fillBytes(chunks, cs, 0, node.size) }
    }
  }
  return entries()
}
