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

import { type GlobMatcher, globMatcher } from '../../../../rs/glob.ts'
import { byteView } from '../../../../shell/bytes.ts'
import { escapeGlob } from '../../../../utils/glob_walk.ts'

export const SLASH = '/'
const STARS = /^\*\*+$/
const SPECIAL = /[*?[\\]/
const CLASSES = new Set([
  'alnum',
  'alpha',
  'blank',
  'cntrl',
  'digit',
  'graph',
  'lower',
  'print',
  'punct',
  'space',
  'upper',
  'xdigit',
])

/**
 * The bracket expression open at `at` as the matcher reads one, and where the
 * pattern goes on after it. Null for one left open, or naming a class there is
 * none of.
 *
 * A range whose ends are the wrong way round is its first character alone (git
 * 2.50.1).
 *
 * @param pattern the pattern, in byte view
 * @param at where its `[` is
 */
function bracket(pattern: string, at: number): [string, number] | null {
  let out = '['
  at += 1
  if (pattern[at] === '!' || pattern[at] === '^') {
    out += '!'
    at += 1
  }
  const first = at
  let start = ''
  while (at < pattern.length) {
    let member = pattern.charAt(at)
    const next = pattern.charAt(at + 1)
    if (member === ']' && at > first) return [`${out}]`, at + 1]
    if (member === '-' && start !== '' && next !== '' && next !== ']') {
      at += next === '\\' ? 2 : 1
      const end = pattern.charAt(at)
      if (end > start) out += `-${escapeGlob(end)}`
      start = ''
      at += 1
      continue
    }
    if (member === '[' && next === ':') {
      const close = pattern.indexOf(']', at + 2)
      if (close < 0) return null
      if (close > at + 2 && pattern[close - 1] === ':') {
        const name = pattern.slice(at + 2, close - 1)
        if (!CLASSES.has(name)) return null
        out += `[:${name}:]`
        start = ''
        at = close + 1
        continue
      }
    }
    if (member === '\\') {
      at += 1
      member = next
    }
    out += escapeGlob(member)
    start = member
    at += 1
  }
  return null
}

/**
 * A pattern as the matcher reads it, byte for byte and one folder at a time: cut
 * at each slash no bracket expression holds. Null for one git matches nothing
 * by: a bracket expression it cannot read, or a backslash at the end.
 *
 * @param pattern the pattern
 * @param exact how much of its start stands for itself
 */
export function stepsOf(pattern: string, exact = 0): string[] | null {
  const steps = escapeGlob(byteView(pattern.slice(0, exact))).split(SLASH)
  let step = steps.pop() ?? ''
  const typed = byteView(pattern.slice(exact))
  let at = 0
  while (at < typed.length) {
    let char = typed.charAt(at)
    if (char === '[') {
      const found = bracket(typed, at)
      if (found === null) return null
      step += found[0]
      at = found[1]
      continue
    }
    if (char === '\\') {
      at += 1
      if (at === typed.length) return null
      char = escapeGlob(typed.charAt(at))
    }
    if (char === SLASH) {
      steps.push(step)
      step = ''
    } else step += char
    at += 1
  }
  return [...steps, step]
}

/**
 * How much of a pattern's start stands for itself.
 *
 * @param pattern the pattern
 * @param exact how much of it does whatever it holds
 */
export function literalLength(pattern: string, exact = 0): number {
  const at = pattern.slice(exact).search(SPECIAL)
  return at < 0 ? pattern.length : exact + at
}

/**
 * A pattern as git matches a whole path by it, read once and asked of many
 * paths: a `**` that is a whole step goes through any number of folders, none
 * among them unless it ends the pattern, and any other wildcard stays inside one
 * step (git 2.50.1, on 1,500 generated patterns).
 *
 * git drops the literal start of both first, so `**` right after it stands at a
 * start too.
 */
export class Wildmatch {
  private readonly literal: boolean
  private readonly start: string
  // A `**` step has no matcher: it goes through folders.
  private readonly steps: (GlobMatcher | null)[] | null

  /**
   * @param pattern the pattern
   * @param exact how much of its start stands for itself
   */
  constructor(pattern: string, exact = 0) {
    const fixed = literalLength(pattern, exact)
    this.literal = fixed === pattern.length
    this.start = pattern.slice(0, fixed)
    const steps = stepsOf(pattern.slice(fixed))
    this.steps = steps?.map((step) => (STARS.test(step) ? null : globMatcher(step))) ?? null
  }

  /** Whether the pattern matches a repository-relative path whole. */
  matches(path: string): boolean {
    if (this.literal) return path === this.start
    if (this.steps === null || !path.startsWith(this.start)) return false
    const steps = byteView(path.slice(this.start.length)).split(SLASH)
    // The steps of the path each part of the pattern may start at.
    let starts = new Set([0])
    for (const [index, matcher] of this.steps.entries()) {
      const next = new Set<number>()
      if (matcher === null) {
        const last = index === this.steps.length - 1 ? 1 : 0
        for (let at = Math.min(...starts) + last; at <= steps.length; at++) next.add(at)
      } else {
        for (const at of starts) {
          const step = steps[at]
          if (step !== undefined && matcher.matches(step)) next.add(at + 1)
        }
      }
      if (next.size === 0) return false
      starts = next
    }
    return starts.has(steps.length)
  }
}
