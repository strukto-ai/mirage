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

import { Glob, globMatcher } from '../rs/glob.ts'
import { makeAbortError } from './abort.ts'

export const QUOTED_CHARS: Readonly<Record<string, string>> = Object.fromEntries(
  ['*', '?', '[', '@', '+', '!', '(', ')', '|'].map((ch, i) => [
    String.fromCharCode(0xfdd0 + i),
    ch,
  ]),
)
export const EXTGLOB_RE = /[@?*+!]\(/
// The most steps one Wasm call takes while the event loop waits. A match can
// take as many as the text's length times the pattern's, and reading the
// pattern as many as its own length squared.
const STEPS = 1 << 18

/** Replace extended groups with wildcards for word classification. */
export function patternShape(pattern: string): string {
  if (!EXTGLOB_RE.test(pattern)) return pattern
  const glob = new Glob(pattern, true)
  try {
    return glob.shape()
  } finally {
    glob.close()
  }
}

/** Split a pathname around slashes outside extended groups. */
export function patternParts(pattern: string): string[] {
  if (!EXTGLOB_RE.test(pattern)) return pattern.split('/')
  const glob = new Glob(pattern, true)
  try {
    return glob.parts()
  } finally {
    glob.close()
  }
}

/** Match a case-sensitive shell pattern, preserving quoting sentinels. */
export function fnmatch(
  name: string,
  pattern: string,
  extglob = false,
  period = false,
  nocase = false,
): boolean {
  return globMatcher(pattern, extglob, period, 'shell', nocase).matches(name)
}

/**
 * `fnmatch` for text and patterns of any length, yielding where a match could
 * take long.
 */
export async function fnmatchAsync(
  name: string,
  pattern: string,
  extglob = false,
  nocase = false,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted === true) throw makeAbortError(signal)
  const size = pattern.length
  if (size * size <= STEPS) {
    const matcher = globMatcher(pattern, extglob, false, 'shell', nocase)
    if (matcher.literal !== null || size * name.length <= STEPS) return matcher.matches(name)
  }
  // A stream of its own: a line aborted midway leaves it part read.
  const glob = new Glob(pattern, extglob, false, 'shell', signal, nocase)
  try {
    return await glob.matchesAsync(name)
  } finally {
    glob.close()
  }
}

/** Match Python's fnmatchcase dialect, including literal class carets. */
export function fnmatchcase(name: string, pattern: string): boolean {
  return globMatcher(pattern, false, false, 'python').matches(name)
}
