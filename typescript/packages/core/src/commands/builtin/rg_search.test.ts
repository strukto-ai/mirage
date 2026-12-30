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
import { specOf } from '../spec/builtins.ts'
import { FlagView } from '../spec/flag_view.ts'
import type { FlagValue } from '../spec/types.ts'
import { UsageError } from '../errors.ts'
import { parseFlags } from './generic/rg.ts'
import { formatTotals, openRg, streamHaystack } from './rg_stream.ts'
import { smartCaseFolds, splitFooter, Totals } from './rg_search.ts'
import type { RgFlags } from './types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function flagsOf(flags: Record<string, FlagValue>): RgFlags {
  return parseFlags(new FlagView(flags, specOf('rg')))
}

async function* source(data: string): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  yield ENC.encode(data)
}

async function search(
  data: string,
  pattern: string,
  flags: Record<string, FlagValue>,
  label: string | null = null,
): Promise<string> {
  const f = flagsOf(flags)
  const out: Uint8Array[] = []
  const tally = { selected: false }
  const pat = await openRg([pattern], f)
  try {
    for await (const chunk of streamHaystack(
      source(data),
      pat,
      f,
      'f',
      label,
      tally,
      undefined,
      true,
      'file',
    )) {
      out.push(chunk)
    }
    return out.map((c) => DEC.decode(c)).join('')
  } finally {
    pat.stream.close()
  }
}

describe('smartCaseFolds', () => {
  it.each([
    ['hello', false, true],
    ['Hello', false, false],
    ['\\w+', false, false],
    ['\\Whello', false, true],
    ['[A-Z]', false, false],
    ['a{2}', false, true],
    ['\\x41', false, false],
    ['H.llo', true, false],
    ['\u2102|a', false, false],
    ['\u{1d400}', true, false],
    ['\u01c5', true, true],
    // Escapes name no literal for a Unicode class, and the code point a hex
    // escape spells otherwise (none past U+10FFFF or from bad digits); a
    // class name, a group's name and its flags are syntax, a class's leading
    // ] and an escaped punctuation mark are literals, and a trailing
    // backslash or an unclosed class or name ends the pattern.
    ['\\p{Lu}', false, false],
    ['\\pL', false, false],
    ['\\x61', false, true],
    ['\\x{41}', false, false],
    ['\\x{61}', false, true],
    ['\\x{110000}a', false, true],
    ['\\xZZa', false, true],
    ['\\x{zz', false, false],
    ['[[:upper:]]', false, false],
    ['[]A]', false, false],
    ['[^]a]', false, true],
    ['(?P<Name>x)', false, true],
    ['(?<Name>x)', false, true],
    ['(?i:A)', false, false],
    ['(?i)a', false, true],
    ['\\.x', false, true],
    ['a\\', false, true],
    ['[a-z', false, true],
    ['(?P<Name', false, false],
  ])('%s (fixed %s) folds: %s', (pattern, fixed, folds) => {
    expect(smartCaseFolds([pattern], fixed)).toBe(folds)
  })
})

describe('streamHaystack', () => {
  it.each([
    [{}, 'a1\na2\n'],
    [{ after_context: '1' }, 'a1\na2\nb\n'],
    [{ count: true }, '2\n'],
    [{ passthru: true }, 'a1\na2\nb\n'],
    [{ invert_match: true }, 'b\nc\n'],
  ])('ends a file where ripgrep does under --stop-on-nonmatch: %j', async (flags, want) => {
    // ripgrep 14.1.1 over `a1 a2 b a3 c` with --stop-on-nonmatch.
    expect(await search('a1\na2\nb\na3\nc\n', 'a', { stop_on_nonmatch: true, ...flags })).toBe(want)
  })

  it('bounds -w with half boundaries', async () => {
    // ripgrep 14.1.1: -w is \b{start-half}...\b{end-half}, so `-foo` matches
    // after a space, which \b-foo\b never does.
    expect(await search('a -foo b\nx-foo\n', '-foo', { word_regexp: true })).toBe('a -foo b\n')
  })

  it('lets the later of -w and -x bound the pattern', async () => {
    const data = 'hello there\nhello\n'
    expect(await search(data, 'hello', { line_regexp: true, word_regexp: true })).toBe(data)
    expect(await search(data, 'hello', { word_regexp: true, line_regexp: true })).toBe('hello\n')
  })

  it('prints a --vimgrep record per match with its column', async () => {
    expect(await search('ab ab\n', 'ab', { vimgrep: true }, '/m')).toBe(
      '/m:1:1:ab ab\n/m:1:4:ab ab\n',
    )
    expect(await search('ab ab\n', 'ab', { vimgrep: true, no_column: true }, '/m')).toBe(
      '/m:1:ab ab\n/m:1:ab ab\n',
    )
  })

  it.each([
    [{ max_columns: '3' }, '[Omitted long matching line]\n'],
    [{ max_columns: '3', column: true }, '1:1:[Omitted long line with 2 matches]\n'],
    [{ max_columns: '3', max_columns_preview: true }, 'ab  [... omitted end of long line]\n'],
  ])('words what -M left out: %j', async (flags, want) => {
    expect(await search('ab ab\n', 'ab', flags)).toBe(want)
  })

  it('counts -o offsets in bytes', async () => {
    expect(await search('café abc abc\n', 'abc', { only_matching: true, byte_offset: true })).toBe(
      '6:abc\n10:abc\n',
    )
  })
})

it.each([
  [{ line_number: true, byte_offset: true }, '1:0:a\0' + '5:8:a\0'],
  [{ count: true }, '2\0'],
  [{ files_with_matches: true }, 'f\0'],
  [{ after_context: '1' }, 'a\0b\0--\0a\0'],
  [{ only_matching: true }, 'a\0a\0'],
  [{ max_count: '1' }, 'a\0'],
])('reads and prints NUL records with %j', async (flags, expected) => {
  expect(await search('a\0b\0c\0d\0a', 'a', { ...flags, null_data: true })).toBe(expected)
})

it.each([{}, { line_regexp: true }])(
  'NUL data anchors match embedded newlines with %j',
  async (flags) => {
    expect(await search('a\nb\0', '^a$', { ...flags, null_data: true })).toBe('a\nb\0')
  },
)

// ripgrep 14.1.1 through PCRE2: `rg -oP`, `-r`, `-b` and `--column` report
// the match from its last `\\K`. Mirrors `test_rg_search.py`.
describe('PCRE2 keep', () => {
  it.each([
    ['a\\Ka', 'aaa\n', { only_matching: true, pcre2: true }, 'a\n'],
    ['a\\Kbc', 'abc\n', { only_matching: true, byte_offset: true, pcre2: true }, '1:bc\n'],
    ['a\\Kbc', 'abc\n', { column: true, pcre2: true }, '1:2:abc\n'],
    ['a\\Kb', 'abc\n', { replace: 'X', pcre2: true }, 'aXc\n'],
    ['a\\K(b)', 'abc\n', { replace: '[$1]', pcre2: true }, 'a[b]c\n'],
    ['(?<=id=)[0-9]+', 'id=42\n', { only_matching: true, pcre2: true }, '42\n'],
  ] as [string, string, Record<string, FlagValue>, string][])(
    '%j over %j',
    async (pattern, data, flags, out) => {
      expect(await search(data, pattern, flags)).toBe(out)
    },
  )

  it('takes the engine the line names last', () => {
    expect(flagsOf({}).engine).toBe('default')
    expect(flagsOf({ pcre2: true }).engine).toBe('pcre2')
    expect(flagsOf({ engine: 'auto' }).engine).toBe('auto')
    expect(() => flagsOf({ engine: 'foo' })).toThrow(
      "rg: error parsing flag --engine: unrecognized regex engine 'foo'",
    )
  })

  it('falls back to PCRE2 under auto only when the default refuses', async () => {
    expect(await search('aa\nab\n', '(a)\\1', { engine: 'auto' })).toBe('aa\n')
    await expect(openRg(['(a)\\1'], flagsOf({}))).rejects.toThrow(
      /backreferences are not supported/,
    )
  })
})

async function* parts(...chunks: number[][]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    await Promise.resolve()
    yield new Uint8Array(chunk)
  }
}

async function bytesOf(stream: AsyncIterable<Uint8Array>): Promise<number[]> {
  const out: number[] = []
  for await (const chunk of stream) out.push(...chunk)
  return out
}

describe('encoded haystacks', () => {
  it('feeds the search what -E names', async () => {
    async function found(data: number[], pattern: string, flags: Record<string, FlagValue>) {
      const f = flagsOf(flags)
      const tally = { selected: false }
      const pat = await openRg([pattern], f)
      try {
        const out = await bytesOf(
          streamHaystack(parts(data), pat, f, 'f', null, tally, undefined, true, 'file'),
        )
        return [DEC.decode(new Uint8Array(out)), tally.selected]
      } finally {
        pat.stream.close()
      }
    }
    expect(await found([0xff, 0xfe, 0x68, 0, 0x69, 0, 0x0a, 0], 'hi', {})).toEqual(['hi\n', true])
    expect(await found([0x63, 0x61, 0x66, 0xe9, 0x0a], 'café', { encoding: 'latin1' })).toEqual([
      'café\n',
      true,
    ])
    expect(await found([0xef, 0xbb, 0xbf, 0x68, 0x69, 0x0a], '^hi', { encoding: 'none' })).toEqual([
      '',
      false,
    ])
  })

  it.each<[Record<string, FlagValue>, string]>([
    [{}, 'auto'],
    [{ encoding: 'latin1' }, 'windows-1252'],
    [{ encoding: 'none' }, 'none'],
    [{ encoding: 'latin1', no_encoding: true }, 'auto'],
  ])('resolves -E from %j', (flags, want) => {
    expect(flagsOf(flags).encoding).toBe(want)
  })

  it('refuses a label naming no encoding', () => {
    expect(() => flagsOf({ encoding: 'utf16le' })).toThrow(UsageError)
    expect(() => flagsOf({ encoding: 'utf16le' })).toThrow(/unknown encoding: utf16le$/)
  })
})

function tallied(): Totals {
  const totals = new Totals()
  totals.add({ selected: true, matches: 3, matchedLines: 2, searched: 100 }, 10, 0.25)
  return totals
}

// A run split over mounts prints one footer for all its runs, so each run's
// footer is cut off and read back; the --stats block and the --json summary
// record round trip through the footer rg prints.
describe('splitFooter', () => {
  it.each([
    ['stats', false],
    ['summary', true],
  ] as const)('reads back the %s footer it printed', async (kind, summary) => {
    const body = ENC.encode('x.txt:1:hello\n')
    const footer = await formatTotals(tallied(), kind, 0.5)
    const [kept, read] = splitFooter(new Uint8Array([...body, ...footer]), summary)
    expect(DEC.decode(kept)).toBe('x.txt:1:hello\n')
    expect([
      read?.matches,
      read?.matchedLines,
      read?.withMatch,
      read?.searched,
      read?.printed,
      read?.bytesSearched,
    ]).toEqual([3, 2, 1, 1, 10, 100])
  })

  // Output that ends in no footer, too short to hold one, with a row that is
  // not the footer's, or with a last record that is not a summary, is kept
  // whole with no totals.
  it.each([
    ['x.txt:1:hello', false],
    ['one\ntwo\n', false],
    ['x\n\n3 matches\n2 matched lines\n1 files\n1 a\n1 b\n1 c\n1 d\n1 e\n', false],
    ['{"type":"end"}\n', true],
    ['\n', true],
  ])('keeps %j whole', (text, summary) => {
    const data = ENC.encode(text)
    expect(splitFooter(data, summary)).toEqual([data, null])
  })

  it('merges totals by adding every count', () => {
    const totals = tallied()
    totals.merge(tallied())
    expect([totals.matches, totals.searched, totals.elapsed]).toEqual([6, 2, 0.5])
  })
})

// A pattern that is not UTF-8, or one the regex engine refuses, is a usage
// error in rg's words before any haystack is read.
it('refuses a pattern that is not UTF-8 or does not parse', async () => {
  await expect(openRg(['\udcff'], flagsOf({}))).rejects.toThrow(
    new UsageError('rg: pattern given is not valid UTF-8'),
  )
  await expect(openRg(['('], flagsOf({}))).rejects.toThrow(/^rg: regex parse error/)
})
