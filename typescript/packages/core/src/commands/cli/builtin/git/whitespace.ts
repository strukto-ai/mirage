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

import { UNMERGED } from './constants.ts'
import { type Change, shownPath } from './diff_output.ts'
import { GitError } from './errors.ts'
import { lineOpcodes } from './opcodes.ts'
import { blobData, byteLines } from './patch.ts'
import type { Repo } from './repo.ts'
import { BINARY_SNIFF } from './summary.ts'

const BLANK_END = /[ \t\r]+$/
const BLANK_LINE = /^[ \t\r\n]*$/
const MARKER = /^(<{7}|={7}|>{7}|\|{7})([ \t\r]|$)/

/** What `core.whitespace` has git call an error. */
export interface WhitespaceRules {
  readonly atEol: boolean
  readonly atEof: boolean
  readonly beforeTab: boolean
  readonly spaces: boolean
  readonly tabs: boolean
  readonly cr: boolean
  readonly tabWidth: number
}

const DEFAULTS: WhitespaceRules = {
  atEol: true,
  atEof: true,
  beforeTab: true,
  spaces: false,
  tabs: false,
  cr: false,
  tabWidth: 8,
}

const RULES = new Map<string, readonly (keyof WhitespaceRules)[]>([
  ['blank-at-eol', ['atEol']],
  ['blank-at-eof', ['atEof']],
  ['trailing-space', ['atEol', 'atEof']],
  ['space-before-tab', ['beforeTab']],
  ['indent-with-non-tab', ['spaces']],
  ['tab-in-indent', ['tabs']],
  ['cr-at-eol', ['cr']],
])

/**
 * The rules a `core.whitespace` value sets over git's defaults; refuses a value
 * that enforces both kinds of indent. Mirrors Python's `parse_rules`.
 */
export function parseRules(value: string | undefined): WhitespaceRules {
  let rules = DEFAULTS
  for (const word of (value ?? '').split(/[,\s]+/)) {
    const width = /^tabwidth=([1-9]\d?)$/.exec(word)?.[1]
    if (width !== undefined) rules = { ...rules, tabWidth: Number(width) }
    for (const name of RULES.get(word.replace(/^-/, '')) ?? [])
      rules = { ...rules, [name]: !word.startsWith('-') }
  }
  if (rules.spaces && rules.tabs)
    throw new GitError('cannot enforce both tab-in-indent and indent-with-non-tab')
  return rules
}

function faults(line: string, rules: WhitespaceRules): string[] {
  const body = rules.cr ? line.replace(/\r$/, '') : line
  const kept = rules.atEol ? body.replace(BLANK_END, '') : body
  const indent = /^[ \t]*/.exec(kept)?.[0] ?? ''
  // A tab after a space is that fault alone.
  const tabs = rules.beforeTab ? indent.replaceAll(' \t', '') : indent
  const found: [boolean, string][] = [
    [kept !== body, 'trailing whitespace'],
    [rules.beforeTab && indent.includes(' \t'), 'space before tab in indent'],
    [
      rules.spaces && indent.length - indent.lastIndexOf('\t') - 1 >= rules.tabWidth,
      'indent with spaces',
    ],
    [rules.tabs && tabs.includes('\t'), 'tab in indent'],
  ]
  return found.filter(([wrong]) => wrong).map(([, fault]) => fault)
}

function blankTail(lines: readonly string[]): number {
  let count = 0
  while (count < lines.length && BLANK_LINE.test(lines[lines.length - 1 - count] ?? '')) count++
  return count
}

/**
 * What `git diff --check` prints of one file's added lines. Mirrors Python's
 * `whitespace_errors`.
 *
 * @param path the file's path, printed as it is.
 * @param old the old side's lines, newlines kept.
 * @param fresh the new side's.
 * @param rules what counts as an error.
 */
export function whitespaceErrors(
  path: string,
  old: readonly string[],
  fresh: readonly string[],
  rules: WhitespaceRules,
): string {
  const out: string[] = []
  for (const [tag, , , start, stop] of lineOpcodes(old, fresh)) {
    if (tag === 'equal') continue
    for (let at = start; at < stop; at++) {
      const line = (fresh[at] ?? '').replace(/\n$/, '')
      const where = `${path}:${String(at + 1)}: `
      if (MARKER.test(line)) out.push(`${where}leftover conflict marker\n`)
      const wrong = faults(line, rules)
      if (wrong.length > 0) out.push(`${where}${wrong.join(', ')}.\n+${line}\n`)
    }
  }
  const blank = blankTail(fresh)
  if (rules.atEof && blankTail(old) < blank && blank < fresh.length)
    out.push(`${path}:${String(fresh.length - blank + 1)}: new blank line at EOF.\n`)
  return out.join('')
}

/**
 * What `git diff --check` prints of a comparison; empty when clean. A file
 * now binary is passed over, as git does. The rules a `.gitattributes` sets for
 * a path are not read. `relative` is what `--relative` takes off the front of a
 * name. Mirrors Python's `check_changes`.
 */
export async function checkChanges(
  repo: Repo,
  rows: readonly Change[],
  rules: WhitespaceRules,
  relative = '',
): Promise<string> {
  const out: string[] = []
  for (const row of rows) {
    if (row.new === null || row.status === UNMERGED) continue
    const old = await blobData(repo, row.old),
      fresh = await blobData(repo, row.new)
    if (!fresh.subarray(0, BINARY_SNIFF).includes(0))
      out.push(
        whitespaceErrors(
          shownPath(row.names?.[1] ?? row.path, relative),
          byteLines(old),
          byteLines(fresh),
          rules,
        ),
      )
  }
  return out.join('')
}
