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
  lstripSlash,
  rstripSlash,
  stripSlash,
  compareComponents,
  compareCodePoints,
  rstripChars,
  rstripNewlines,
  charAt,
  codePointCount,
  continuesIdentifier,
  expandTabs,
  isAscii,
  isPrintable,
  lstrip,
  splitWords,
  startsIdentifier,
  strip,
} from './str.ts'

const SAMPLES = ['', '/', '//', '///', 'a', '/a', 'a/', '/a/', '//a//', 'a/b/c', '/a/b/c/', 'a//b']

describe('slash helpers match Python str strip and the prior regex', () => {
  it('rstripSlash equals .replace(/\\/+$/, "")', () => {
    for (const s of SAMPLES) expect(rstripSlash(s)).toBe(s.replace(/\/+$/, ''))
  })

  it('lstripSlash equals .replace(/^\\/+/, "")', () => {
    for (const s of SAMPLES) expect(lstripSlash(s)).toBe(s.replace(/^\/+/, ''))
  })

  it('stripSlash equals .replace(/^\\/+|\\/+$/g, "")', () => {
    for (const s of SAMPLES) expect(stripSlash(s)).toBe(s.replace(/^\/+|\/+$/g, ''))
  })

  it('strips all repeated slashes like Python rstrip/lstrip/strip', () => {
    expect(rstripSlash('a///')).toBe('a')
    expect(lstripSlash('///a')).toBe('a')
    expect(stripSlash('///a///')).toBe('a')
    expect(stripSlash('///')).toBe('')
  })
})

// U+E000 is a BMP private-use character; U+1F600 is astral, stored as the
// surrogate pair D83D DE00. Code-point order puts E000 first, UTF-16 code
// unit order puts D83D first. This is issue #370 in two characters.
const BMP = ''

const ASTRAL = '\u{1F600}'

describe('compareCodePoints', () => {
  it('puts a BMP character above U+E000 before an astral one', () => {
    expect(compareCodePoints(BMP, ASTRAL)).toBeLessThan(0)
  })

  it('disagrees with the default comparator on exactly that pair', () => {
    // The assertion that would have failed before the fix: proof the
    // divergence is real rather than theoretical.
    expect([ASTRAL, BMP].sort(compareCodePoints)).toEqual([BMP, ASTRAL])
    expect([ASTRAL, BMP].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([ASTRAL, BMP])
  })

  it('matches Python: sorted(["\\ue000.txt", "\\U0001f600.txt"])', () => {
    expect([`${ASTRAL}.txt`, `${BMP}.txt`].sort(compareCodePoints)).toEqual([
      `${BMP}.txt`,
      `${ASTRAL}.txt`,
    ])
  })

  it('orders plain ASCII the way it always did', () => {
    expect(['b', 'a', 'C', 'A'].sort(compareCodePoints)).toEqual(['A', 'C', 'a', 'b'])
  })

  it('treats a prefix as smaller than the string extending it', () => {
    expect(compareCodePoints('a', 'ab')).toBeLessThan(0)
    expect(compareCodePoints('ab', 'a')).toBeGreaterThan(0)
  })

  it('is zero only for equal strings', () => {
    expect(compareCodePoints('same', 'same')).toBe(0)
    expect(compareCodePoints('', '')).toBe(0)
    expect(compareCodePoints('', 'a')).toBeLessThan(0)
  })

  it('walks past an astral character to compare what follows', () => {
    expect(compareCodePoints(`${ASTRAL}a`, `${ASTRAL}b`)).toBeLessThan(0)
    expect(compareCodePoints(`${ASTRAL}b`, `${ASTRAL}a`)).toBeGreaterThan(0)
  })

  it('orders two astral characters by code point', () => {
    expect(['\u{1F601}', '\u{1F600}', '\u{10000}'].sort(compareCodePoints)).toEqual([
      '\u{10000}',
      '\u{1F600}',
      '\u{1F601}',
    ])
  })
})

describe('compareComponents', () => {
  it('puts a path right after its parent, before a sibling that shares its prefix', () => {
    expect(['/m/a-b', '/m/a/x', '/m/a'].sort(compareComponents)).toEqual([
      '/m/a',
      '/m/a/x',
      '/m/a-b',
    ])
  })
})

describe('rstripNewlines', () => {
  const SAMPLES = ['', 'a', 'a\n', 'a\n\n\n', '\n\n', 'a\nb\n', 'line1\nline2', '\n\na\n']

  it('matches .replace(/\\n+$/, "") for representative inputs', () => {
    for (const s of SAMPLES) expect(rstripNewlines(s)).toBe(s.replace(/\n+$/, ''))
  })

  it('only strips trailing newlines, not interior or other whitespace', () => {
    expect(rstripNewlines('a\nb\n\n')).toBe('a\nb')
    expect(rstripNewlines('a \n')).toBe('a ')
    expect(rstripNewlines('a\t')).toBe('a\t')
  })
})

describe('rstripChars', () => {
  it('strips any trailing run of the given characters', () => {
    expect(rstripChars('a\\b//\\', '\\/')).toBe('a\\b')
    expect(rstripChars('XaXXX', 'X')).toBe('Xa')
    expect(rstripChars('v1.-.', '.-')).toBe('v1')
    expect(rstripChars('===', '=')).toBe('')
    expect(rstripChars('ab', 'c')).toBe('ab')
    expect(rstripChars('x\u{1F200}', '\u{1F600}')).toBe('x\u{1F200}')
    expect(rstripChars('a\u{1F600}\u{1F600}', '\u{1F600}')).toBe('a')
  })
})

// Python's white space is neither JavaScript's trim nor its \s: U+0085 and
// U+001C are in it, U+FEFF is not.
describe("Python's white space", () => {
  it('is what strip, lstrip and splitWords cut at', () => {
    const text = '\x1c a\x85\u2003b\u3000'
    expect(strip(text)).toBe('a\x85\u2003b')
    expect(lstrip(text)).toBe('a\x85\u2003b\u3000')
    expect(splitWords(text)).toEqual(['a', 'b'])
    expect(strip('\ufeffa\u200b ')).toBe('\ufeffa\u200b')
    expect(splitWords(' \t\n')).toEqual([])
  })

  it('takes a tab to the next column of eight on its own line', () => {
    expect(expandTabs('a\tb\n\tc\r\td')).toBe('a       b\n        c\r        d')
  })
})

describe('characters', () => {
  it('reads and counts by code point', () => {
    expect([charAt('a😀b', 1), charAt('a😀b', 3), charAt('a', 1)]).toEqual(['😀', 'b', ''])
    expect([codePointCount('a😀b'), codePointCount('\ud83d'), codePointCount('')]).toEqual([
      3, 1, 0,
    ])
  })

  it.each([
    ['a', true, true, true],
    ['_', true, true, true],
    ['1', false, true, true],
    ['é', true, true, true],
    ['\u00b7', false, true, true],
    ['\u0301', false, true, true],
    [' ', false, false, true],
    ['\u00a0', false, false, false],
    ['\u200b', false, false, false],
    ['😀', false, false, true],
    ['-', false, false, true],
  ])('tells whether %j starts a name, goes on one and prints', (char, starts, goesOn, prints) => {
    expect([startsIdentifier(char), continuesIdentifier(char), isPrintable(char)]).toEqual([
      starts,
      goesOn,
      prints,
    ])
  })

  it('tells ASCII from the rest', () => {
    expect([isAscii('a~\x7f'), isAscii('é'), isAscii('')]).toEqual([true, false, true])
  })
})
