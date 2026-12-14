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
    .map((line) => line.length - lstrip(line).length)
  lines[0] = lstrip(lines[0] ?? '')
  if (margins.length > 0) {
    const margin = Math.min(...margins)
    for (let index = 1; index < lines.length; index += 1) {
      lines[index] = (lines[index] ?? '').slice(margin)
    }
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  while (lines.length > 0 && lines[0] === '') lines.shift()
  return lines.join('\n')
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
  let at = 0
  while (at < lines.length) {
    const header = HEADER.exec(strip(lines[at] ?? ''))
    if (header === null || !opensBlock(lines, at)) {
      at += 1
      continue
    }
    first = Math.min(first, at)
    const depth = indent(lines[at] ?? '')
    let stop = at + 1
    while (
      stop < lines.length &&
      (strip(lines[stop] ?? '') === '' || indent(lines[stop] ?? '') > depth)
    ) {
      stop += 1
    }
    const title = (header[1] ?? '').toLowerCase().split(RUNS).filter(Boolean).join(' ')
    if (PARAMETER_SECTIONS.has(title)) entries(lines.slice(at + 1, stop), notes)
    at = stop
  }
  return [strip(lines.slice(0, first).join('\n')), notes]
}

function opensBlock(lines: readonly string[], at: number): boolean {
  const following = lines.slice(at + 1).find((line) => strip(line) !== '')
  return following !== undefined && indent(following) > indent(lines[at] ?? '')
}

function entries(block: readonly string[], notes: Map<string, string>): void {
  const lines = block.filter((line) => strip(line) !== '')
  const [head] = lines
  if (head === undefined) return
  const base = indent(head)
  let current = ''
  for (const line of lines) {
    const entry = indent(line) <= base ? ENTRY.exec(strip(line)) : null
    if (entry !== null) {
      current = entry[1] ?? ''
      notes.set(current, strip(entry[2] ?? ''))
    } else if (current !== '') {
      notes.set(current, strip(`${notes.get(current) ?? ''} ${strip(line)}`))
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
