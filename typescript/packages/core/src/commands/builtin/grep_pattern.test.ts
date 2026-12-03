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

import { describe, expect, it } from 'vitest'
import {
  compilePattern,
  matcherSyntax,
  mergePatternList,
  NEVER_MATCH,
  patternWarnings,
  resolvePattern,
} from './grep_pattern.ts'
import { RegexSyntax } from './types.ts'
import { PathSpec } from '../../types.ts'
import { byteView } from '../../shell/bytes.ts'
import { UsageError } from '../errors.ts'
import { specOf } from '../spec/builtins.ts'
import { FlagView } from '../spec/flag_view.ts'
import type { FlagValue } from '../spec/types.ts'

const ENC = new TextEncoder()

describe('compilePattern', () => {
  it('single pattern keeps regex semantics', async () => {
    const pat = compilePattern('fo+')
    expect(await pat.matches('foo')).toBe(true)
    expect(await pat.matches('f')).toBe(false)
  })

  it('single fixed string escapes regex chars', async () => {
    const pat = compilePattern('a.b', false, true)
    expect(await pat.matches('xa.by')).toBe(true)
    expect(await pat.matches('axb')).toBe(false)
  })

  it('newline-separated patterns match any', async () => {
    const pat = compilePattern('foo\nbar')
    expect(await pat.matches('a foo b')).toBe(true)
    expect(await pat.matches('a bar b')).toBe(true)
    expect(await pat.matches('baz')).toBe(false)
  })

  it('newline-separated regex alternation grouping', async () => {
    const pat = compilePattern('ab+\ncd')
    expect(await pat.matches('abb')).toBe(true)
    expect(await pat.matches('xcdy')).toBe(true)
    expect(await pat.matches('ax')).toBe(false)
  })

  it('newline-separated fixed strings escape each', async () => {
    const pat = compilePattern('a.b\nc+', false, true)
    expect(await pat.matches('xa.by')).toBe(true)
    expect(await pat.matches('c+')).toBe(true)
    expect(await pat.matches('axb')).toBe(false)
    expect(await pat.matches('cc')).toBe(false)
  })

  it('newline-separated whole word applies per pattern', async () => {
    const pat = compilePattern('foo\nbar', false, false, true)
    expect(await pat.matches('a foo b')).toBe(true)
    expect(await pat.matches('bar.')).toBe(true)
    expect(await pat.matches('foobar')).toBe(false)
  })

  it('newline-separated ignore case', async () => {
    const pat = compilePattern('foo\nbar', true)
    expect(await pat.matches('FOO')).toBe(true)
    expect(await pat.matches('Bar')).toBe(true)
  })
})

describe('mergePatternList', () => {
  it('file only', () => {
    expect(mergePatternList(null, ENC.encode('foo\nbar\n'))).toBe('foo\nbar')
  })

  it('combines flag and file patterns', () => {
    expect(mergePatternList('x', ENC.encode('y\nz\n'))).toBe('x\ny\nz')
  })

  it('no file keeps the pattern', () => {
    expect(mergePatternList('x', null)).toBe('x')
  })

  it('empty file yields null (GNU: zero patterns)', () => {
    expect(mergePatternList(null, new Uint8Array())).toBeNull()
  })

  it('single blank line is one empty pattern', () => {
    expect(mergePatternList(null, ENC.encode('\n'))).toBe('')
  })
})

describe('NEVER_MATCH', () => {
  it('matches nothing', async () => {
    const pat = compilePattern(NEVER_MATCH)
    expect(await pat.matches('')).toBe(false)
    expect(await pat.matches('anything')).toBe(false)
  })
})

describe('ASCII semantics for word boundaries and case folding', () => {
  // Every row measured against GNU grep 3.11 under LC_ALL=C, which is the
  // locale mirage renders in: `grep -w ab` on `éab` and `grep -w a` on `aé`
  // both select the line, while `grep -i k` on U+212A and `grep -i s` on
  // U+017F select nothing. The subjects are the byte views of their UTF-8.
  it.each([
    ['ab', 'éab', false, true, true],
    ['a', 'aé', false, true, true],
    ['k', 'K', true, false, false],
    ['s', 'ſ', true, false, false],
    ['ab', 'xab', false, true, false],
    ['k', 'K', true, false, true],
  ])('%j on %j', async (pattern, subject, ignoreCase, wholeWord, selected) => {
    const pat = compilePattern(pattern, ignoreCase, false, wholeWord, RegexSyntax.BASIC)
    expect(await pat.matches(byteView(subject))).toBe(selected)
  })

  it('keeps the word class ASCII in an extended expression', async () => {
    // -E takes the same compile, so `\w` must not grow a Unicode meaning
    // there either.
    const pat = compilePattern('\\w', false, false, false, RegexSyntax.EXTENDED)
    expect(await pat.matches(byteView('é'))).toBe(false)
    expect(await pat.matches('a')).toBe(true)
  })
})

// GNU grep 3.11: one matcher, and two different ones are refused. Mirrors
// `test_grep_pattern.py`.
describe('matcherSyntax', () => {
  it.each([
    [{}, RegexSyntax.BASIC],
    [{ basic_regexp: true }, RegexSyntax.BASIC],
    [{ extended_regexp: true }, RegexSyntax.EXTENDED],
    [{ perl_regexp: true }, RegexSyntax.PERL],
    [{ fixed_strings: true }, RegexSyntax.BASIC],
  ] as [Record<string, FlagValue>, RegexSyntax][])('%j reads %s', (flags, syntax) => {
    expect(matcherSyntax(new FlagView(flags, specOf('grep')))).toBe(syntax)
  })

  it.each([
    { extended_regexp: true, perl_regexp: true },
    { fixed_strings: true, perl_regexp: true },
    { basic_regexp: true, perl_regexp: true },
    { extended_regexp: true, fixed_strings: true },
  ] as Record<string, FlagValue>[])('refuses %j', (flags) => {
    expect(() => matcherSyntax(new FlagView(flags, specOf('grep')))).toThrow(
      new UsageError('grep: conflicting matchers specified'),
    )
  })
})

describe('the other dialects', () => {
  it('warns only for an extended expression', () => {
    const extended = compilePattern('*a\n?b', false, false, false, RegexSyntax.EXTENDED)
    expect(patternWarnings(extended)).toBe(
      'grep: warning: * at start of expression\ngrep: warning: ? at start of expression\n',
    )
    expect(patternWarnings(compilePattern('*a', false, false, false, RegexSyntax.BASIC))).toBe('')
  })

  it('takes one PCRE2 pattern', async () => {
    expect(() => compilePattern('a\nb', false, false, false, RegexSyntax.PERL)).toThrow(
      new UsageError('grep: the -P option only supports a single pattern'),
    )
    expect(await compilePattern('\\d+', false, false, false, RegexSyntax.PERL).matches('x45')).toBe(
      true,
    )
    const word = compilePattern('a', false, false, true, RegexSyntax.PERL)
    expect(await word.matches('ab')).toBe(false)
    expect(await word.matches('a b')).toBe(true)
  })

  it("refuses in PCRE2's words", () => {
    expect(() => compilePattern('(', false, false, false, RegexSyntax.PERL)).toThrow(
      new UsageError('grep: missing closing parenthesis'),
    )
  })
})

// A -f file that fails as it is read is named as it was typed, in the
// command's words; an -f list of no patterns matches nothing.
describe('resolvePattern', () => {
  const view = (raw: Record<string, FlagValue>) => new FlagView(raw, specOf('grep'))
  const failing = (thrown: unknown) =>
    async function* (): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield* []
      throw thrown
    }

  it('names a pattern file that fails as it is read', async () => {
    const typed = PathSpec.fromStrPath('pats', undefined, '/w')
    const denied = failing(new Error('Permission denied'))
    expect(await resolvePattern('grep', ['x'], view({ file: [typed] }), denied)).toEqual({
      pattern: null,
      neverMatch: false,
      error: 'grep: pats: Permission denied\n',
    })
    const gone = failing('gone')
    expect(await resolvePattern('zgrep', [], view({ file: ['/w/p'] }), gone)).toEqual({
      pattern: null,
      neverMatch: false,
      error: 'zgrep: /w/p: gone\n',
    })
  })

  it('matches nothing for an -f list of no patterns', async () => {
    const empty = async function* (): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield* []
    }
    expect(await resolvePattern('grep', [], view({ file: ['/w/empty'] }), empty)).toEqual({
      pattern: NEVER_MATCH,
      neverMatch: true,
      error: null,
    })
  })
})
