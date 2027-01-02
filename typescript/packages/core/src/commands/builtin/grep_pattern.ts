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

import { endsCaller } from '../../context/session_context.ts'
import { materialize } from '../../io/types.ts'
import { RegexError } from '../../rs/errors.ts'
import { LineRegex, type LineSyntax } from '../../rs/regex.ts'
import { decodeText, textView } from '../../shell/bytes.ts'
import type { PathSpec } from '../../types.ts'
import { UsageError } from '../errors.ts'
import type { FlagView } from '../spec/flag_view.ts'
import { RegexSyntax } from './types.ts'

export const NEVER_MATCH = '(?!)'

// The matcher options, as GNU grep names them: each one picks the dialect,
// and two different ones on a line are refused.
const MATCHERS: Readonly<Record<string, RegexSyntax>> = {
  E: RegexSyntax.EXTENDED,
  P: RegexSyntax.PERL,
}
// The options that name a matcher, and the one each names.
export const MATCHER_OPTIONS: Readonly<Record<string, string>> = {
  basic_regexp: 'G',
  extended_regexp: 'E',
  fixed_strings: 'F',
  perl_regexp: 'P',
}
export const CONFLICTING_MATCHERS = 'conflicting matchers specified'

// Resolve the pattern-list argument from -e values (list[str] when
// multiple) or the positional. Returns the POSIX newline-joined pattern
// list, or null when neither was supplied.
export function patternArg(texts: readonly string[], flags: FlagView): string | null {
  const patterns = patternArguments(texts, flags)
  return patterns.length > 0 ? patterns.join('\n') : null
}

const SURROGATE = /[\ud800-\udfff]/u

/** The -e values, or the positional where there are none, as typed. */
export function patternArguments(texts: readonly string[], flags: FlagView): string[] {
  const e = flags.asList('regexp')
  return e.length > 0 ? e : texts.slice(0, 1)
}

/** Preserve inline argument boundaries before joining the pattern list. */
export function inlinePatterns(
  texts: readonly string[],
  flags: FlagView,
): readonly string[] | null {
  // Program-file preparation keeps the key with an empty list after merging.
  if (flags.typedOrder('file').length > 0) return null
  const patterns = patternArguments(texts, flags)
  // The public strings carry no representation for invalid UTF-8 bytes.
  if (patterns.length === 0 || patterns.some((text) => SURROGATE.test(text))) return null
  return patterns
}

/**
 * The patterns a -f file holds, one a line; an empty file holds none. rg takes
 * a CRLF for a line's end, where grep keeps the CR.
 */
export function patternLines(name: string, data: Uint8Array): string[] {
  let text = decodeText(data)
  if (name === 'rg') text = text.replaceAll('\r\n', '\n')
  if (text === '') return []
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')
}

/** The -e values and the -f files' patterns, in the order typed. */
export function typedPatterns(flags: FlagView, files: readonly string[][]): string[] {
  const given = flags.asList('regexp').map((pattern) => [pattern])
  return asTyped(flags, given, files)
}

/**
 * Where each pattern of grep's list is from, in the order typed: `FILE:LINE`
 * for a line of a -f file, given with how many it holds, and nothing for one
 * on the command line, where each line of an -e value is a pattern.
 */
export function patternOrigins(
  flags: FlagView,
  files: readonly (readonly [PathSpec, number])[],
): string[] {
  const given = flags.asList('regexp').map((pattern) => pattern.split('\n').map(() => ''))
  const read = files.map(([path, count]) =>
    Array.from({ length: count }, (_, line) => `${path.rawPath}:${String(line + 1)}`),
  )
  return asTyped(flags, given, read)
}

/** What the -e options and the -f files give, in the order typed. */
function asTyped(flags: FlagView, given: readonly string[][], read: readonly string[][]): string[] {
  const values = given.values()
  const files = read.values()
  return flags
    .occurrences('regexp', 'file')
    .flatMap(([name]) => (name === 'regexp' ? values : files).next().value ?? [])
}

/**
 * Every pattern a line gives: each -e value and each line of a -f file (read
 * via the backend stream), or the positional where there are neither; null
 * when it gives none. The list is empty where the -f files hold none.
 */
export async function patternList(
  name: string,
  texts: readonly string[],
  flags: FlagView,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
): Promise<{ patterns: string[] | null; error: string | null }> {
  const read: string[][] = []
  for (const file of flags.asPaths('file')) {
    let fileData: Uint8Array
    try {
      fileData = await materialize(stream(file))
    } catch (err) {
      if (endsCaller(err)) throw err
      const msg = err instanceof Error ? err.message : String(err)
      return { patterns: null, error: `${name}: ${file.rawPath}: ${msg}\n` }
    }
    read.push(patternLines(name, fileData))
  }
  if (read.length > 0) return { patterns: typedPatterns(flags, read), error: null }
  const patterns = patternArguments(texts, flags)
  // Program-file preparation keeps the option once it read the files.
  const none = patterns.length === 0 && flags.raw('file') === undefined
  return { patterns: none ? null : patterns, error: null }
}

// `patternList` as grep and zgrep read it: a newline in an argument separates
// patterns too. When -f supplies zero patterns the NEVER_MATCH sentinel is
// returned with neverMatch=true (callers must skip -F escaping for it).
export async function resolvePattern(
  name: string,
  texts: readonly string[],
  flags: FlagView,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
) {
  const { patterns, error } = await patternList(name, texts, flags, stream)
  if (patterns === null) return { pattern: null, neverMatch: false, error }
  const neverMatch = patterns.length === 0
  return { pattern: neverMatch ? NEVER_MATCH : patterns.join('\n'), neverMatch, error }
}

/**
 * The dialect grep's matcher options pick, refusing a mixture. GNU grep 3.11
 * keeps one matcher: -G, -E, -F and -P each name one, repeating the same is
 * harmless, and any two different ones are `conflicting matchers specified`
 * (exit 2) in either order. -F is carried as `fixedString`, so it only takes
 * part in the check.
 */
export function matcherSyntax(fl: FlagView, prog = 'grep'): RegexSyntax {
  const chosen = new Set<string>()
  for (const [dest, matcher] of Object.entries(MATCHER_OPTIONS)) {
    if (fl.asBool(dest)) chosen.add(matcher)
  }
  if (chosen.size > 1) throw new UsageError(`${prog}: ${CONFLICTING_MATCHERS}`)
  for (const matcher of chosen) {
    const syntax = MATCHERS[matcher]
    if (syntax !== undefined) return syntax
  }
  return RegexSyntax.BASIC
}

/**
 * GNU grep's compile-time warnings for a pattern list, as stderr. Only an
 * extended expression has any: GNU warns about a repetition operator at the
 * start of an expression (`grep: warning: * at start of expression`), once per
 * occurrence, which is also how GNU reads `(?<=...)`.
 */
export function patternWarnings(matcher: LineRegex, prog = 'grep'): string {
  return matcher.warnings.map((w) => `${prog}: warning: ${w}\n`).join('')
}

/**
 * Compile a pattern list into one matcher; `utf8` means the lines are text
 * under a UTF-8 locale, and `origins` is from `patternOrigins`. A refusal is
 * in real grep's words, and exits 2 as grep does.
 */
export function compilePattern(
  pattern: string,
  ignoreCase = false,
  fixedString = false,
  wholeWord = false,
  syntax = RegexSyntax.EXTENDED,
  utf8 = false,
  lineRegexp = false,
  origins: readonly string[] = [],
): LineRegex {
  // GNU grep 3.11: -x overrides -w in either order.
  wholeWord = wholeWord && !lineRegexp
  const kind: LineSyntax = fixedString
    ? 'fixed'
    : syntax === RegexSyntax.PERL
      ? 'perl'
      : syntax === RegexSyntax.BASIC
        ? 'basic'
        : 'extended'
  try {
    const patterns = pattern.split('\n')
    return new LineRegex(patterns, kind, ignoreCase, utf8, wholeWord, lineRegexp, false, origins)
  } catch (err) {
    if (err instanceof RegexError) throw new UsageError(`grep: ${textView(err.message)}`)
    throw err
  }
}
