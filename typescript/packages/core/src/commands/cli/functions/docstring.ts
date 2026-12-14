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

const PARAMETER_SECTIONS: ReadonlySet<string> = new Set([
  'args',
  'arguments',
  'params',
  'parameters',
  'keyword args',
  'keyword arguments',
  'other args',
  'other arguments',
  'other params',
  'other parameters',
])
const HEADER = /^([A-Za-z][A-Za-z -]*):$/
const ENTRY = /^(\*{0,2}[^ \t:()]+)[ \t]*(?:\([^)]*\))?[ \t]*:[ \t]*([^\n]*)$/
const SPACE =
  '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const LEADING = new RegExp(`^[${SPACE}]+`)
const TRAILING = new RegExp(`[${SPACE}]+$`)
const RUNS = new RegExp(`[${SPACE}]+`)

/**
 * A docstring as `inspect.cleandoc` cleans it: tabs expanded, the first line's
 * leading whitespace and the common indentation of the others removed, and
 * blank lines at either end dropped. Whitespace is what Python's `str.strip`
 * strips, not JavaScript's `trim`. Mirrors Python's `cleaned`.
 */
export function cleaned(doc: string): string {
  const lines = expandTabs(doc).split('\n')
  const margins = lines
    .slice(1)
    .filter((line) => lstrip(line) !== '')
    .map(indent)
  const margin = margins.length > 0 ? Math.min(...margins) : 0
  const kept = lines.map((line, index) => (index === 0 ? lstrip(line) : line.slice(margin)))
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
  while (kept.length > 0 && kept[0] === '') kept.shift()
  return kept.join('\n')
}

/**
 * A cleaned docstring's description and what it says of each parameter, in
 * Google style. A section opens at a line such as `Args:` or `Returns:`, a
 * title and a colon alone, whose next line is indented under it, and runs
 * while the lines stay indented under it. The description is the text above
 * the first section. In an `Args:`, `Arguments:`, `Parameters:` or `Params:`
 * section (`Keyword` and `Other` ones too), each line at the section's own
 * indentation is `name: text` or `name (type): text`, and a line indented
 * deeper continues it, joined with a space. Mirrors Python's `described`.
 */
export function described(doc: string): [string, Map<string, string>] {
  const lines = doc.split('\n')
  let first = lines.length
  const notes = new Map<string, string>()
  let resume = 0
  for (const [at, line] of lines.entries()) {
    if (at < resume) continue
    const header = HEADER.exec(strip(line))
    const below = lines.slice(at + 1)
    if (header === null || !opensBlock(below, indent(line))) continue
    first = Math.min(first, at)
    const end = below.findIndex((one) => strip(one) !== '' && indent(one) <= indent(line))
    const block = end < 0 ? below : below.slice(0, end)
    const title = header[0].slice(0, -1).toLowerCase().split(RUNS).filter(Boolean).join(' ')
    if (PARAMETER_SECTIONS.has(title)) entries(block, notes)
    resume = at + 1 + block.length
  }
  return [strip(lines.slice(0, first).join('\n')), notes]
}

function opensBlock(below: readonly string[], depth: number): boolean {
  const following = below.find((line) => strip(line) !== '')
  return following !== undefined && indent(following) > depth
}

function entries(block: readonly string[], notes: Map<string, string>): void {
  let base: number | undefined
  let current = ''
  let note = ''
  for (const line of block) {
    if (strip(line) === '') continue
    base ??= indent(line)
    const entry = indent(line) <= base ? ENTRY.exec(strip(line)) : null
    if (entry !== null) {
      const [, name = '', text = ''] = entry
      current = name
      note = strip(text)
      notes.set(current, note)
    } else if (current !== '') {
      note = strip(`${note} ${strip(line)}`)
      notes.set(current, note)
    }
  }
}

function indent(line: string): number {
  return line.length - lstrip(line).length
}

function lstrip(text: string): string {
  return text.replace(LEADING, '')
}

function strip(text: string): string {
  return lstrip(text).replace(TRAILING, '')
}

function expandTabs(text: string): string {
  let out = ''
  let column = 0
  for (const char of text) {
    if (char === '\t') {
      const width = 8 - (column % 8)
      out += ' '.repeat(width)
      column += width
    } else {
      out += char
      column = char === '\n' || char === '\r' ? 0 : column + 1
    }
  }
  return out
}
