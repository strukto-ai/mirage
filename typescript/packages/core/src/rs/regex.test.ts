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
import { RegexError } from './errors.ts'
import { LineRegex, PosixRegex, posixEscape, posixRegex } from './regex.ts'

// Backtracking through every way to split the a's before refusing the b:
// millions of steps, so the search pauses and the loop runs between.
const LONG_PATTERN = '^\\(a\\|aa\\)*\\1c$'
const LONG_SUBJECT = 'a'.repeat(26) + 'b'

async function texts(regex: PosixRegex, subject: string): Promise<(string | null)[]> {
  const found = await regex.search(subject)
  expect(found).not.toBeNull()
  return (found ?? []).map((span) => (span === null ? null : subject.slice(span[0], span[1])))
}

describe('PosixRegex', () => {
  it.each([
    ['(a|ab)(bc|c)', 'abc', ['abc', 'a', 'bc']],
    ['(ab|a)(bc|c)', 'abc', ['abc', 'ab', 'c']],
    ['(a|ab)*', 'abab', ['abab', 'ab']],
    ['(a*)(ab)*(b*)', 'aabab', ['aabab', 'a', 'ab', '']],
    ['(a*)+', 'aa', ['aa', 'aa']],
    ['(a?)*', 'aa', ['aa', 'a']],
    ['((a)|b)*', 'ab', ['ab', 'b', 'a']],
  ])('places the groups of %s on %s as glibc does', async (pattern, subject, want) => {
    expect(await texts(new PosixRegex(pattern, true, 'sed'), subject)).toEqual(want)
  })

  it('counts offsets in characters of the view', async () => {
    expect(await new PosixRegex('é.', false, 'posix', false, true).search('aéb')).toEqual([[1, 3]])
    expect(await new PosixRegex('😀.', false, 'posix', false, true).search('a😀b')).toEqual([
      [1, 4],
    ])
    expect(await new PosixRegex('\\(.\\)').search('\xc3\xa9')).toEqual([
      [0, 1],
      [0, 1],
    ])
  })

  it.each([
    ['a**', false, 'sed'],
    ['*a', true, 'sed'],
    ['\\{1\\}', false, 'sed'],
    ['*a', true, 'posix'],
  ] as const)('refuses %s by its dialect', (pattern, extended, dialect) => {
    expect(() => new PosixRegex(pattern, extended, dialect)).toThrow(
      new RegexError('Invalid preceding regular expression'),
    )
  })

  it("takes in regcomp's basic syntax what sed refuses", async () => {
    expect(await new PosixRegex('a**').search('aa')).toEqual([[0, 2]])
    expect(await new PosixRegex('[z-a]x').search('x')).toBeNull()
    expect(() => new PosixRegex('[z-a]', false, 'sed')).toThrow('Invalid range end')
  })

  it('reads the newlines a match consumes at its anchors', async () => {
    expect(await new PosixRegex('a.^b', true, 'sed').search('a\nb')).toEqual([[0, 3]])
    expect(await new PosixRegex('^b', false, 'sed').search('a\nb')).toBeNull()
    expect(await new PosixRegex('b$.', true, 'sed').search('b\nc')).toEqual([[0, 2]])
    expect(await new PosixRegex('(b)$.', true, 'sed').search('b\nc')).toBeNull()
    expect(await new PosixRegex('^b', false, 'sed', false, false, true).search('a\nb')).toEqual([
      [2, 3],
    ])
  })

  it('skips NUL at a dot for regcomp only', async () => {
    expect(await new PosixRegex('a.b').search('a\0b')).toBeNull()
    expect(await new PosixRegex('a[^x]b').search('a\0b')).toEqual([[0, 3]])
    expect(await new PosixRegex('a.b', false, 'sed').search('a\0b')).toEqual([[0, 3]])
  })

  it('reads classes and case by Unicode under UTF-8', async () => {
    expect(await new PosixRegex('[[:alpha:]]', false, 'posix', false, true).search('-é')).toEqual([
      [1, 2],
    ])
    expect(await new PosixRegex('é', false, 'posix', true, true).search('É')).not.toBeNull()
    expect(await new PosixRegex('[[:alpha:]]').search('\xc3\xa9')).toBeNull()
  })

  it('never finds a raw byte inside a character', async () => {
    const regex = new PosixRegex('\udca9', false, 'posix', false, true)
    expect(await regex.search('é')).toBeNull()
    expect(await regex.search('a\udca9')).toEqual([[1, 2]])
  })

  it('escapes a literal to match only itself', async () => {
    const text = 'a.b*c[d]^$\\(e)'
    expect(await new PosixRegex(posixEscape(text), true).search('x' + text)).toEqual([
      [1, 1 + text.length],
    ])
  })
})

describe('a long search', () => {
  it('lets the loop run between its steps', async () => {
    let ticks = 0
    const done = new AbortController()
    const ticker = (async () => {
      while (!done.signal.aborted) {
        ticks += 1
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    })()
    try {
      expect(await new PosixRegex(LONG_PATTERN).matches(LONG_SUBJECT)).toBe(false)
    } finally {
      done.abort()
      await ticker
    }
    expect(ticks).toBeGreaterThan(1)
  })

  it('keeps the searches of tasks sharing one expression apart', async () => {
    const regex = posixRegex(LONG_PATTERN)
    const found = await Promise.all([
      regex.matches(LONG_SUBJECT),
      regex.search('a'.repeat(26) + 'c'),
      regex.matches('aac'),
    ])
    expect(found).toEqual([
      false,
      [
        [0, 27],
        [24, 25],
      ],
      true,
    ])
  })

  it('stops at an abort and leaves the expression usable', async () => {
    const regex = new PosixRegex(LONG_PATTERN)
    const signal = AbortSignal.timeout(1)
    await expect(regex.matches('a'.repeat(40) + 'b', signal)).rejects.toThrow()
    expect(await regex.matches('aac')).toBe(true)
  })
})

describe('LineRegex', () => {
  it.each([
    [['ab', 'bc|c'], 'perl', false, 'abc', ['ab', 'c']],
    [['abc', '..'], 'perl', false, 'abcdef', ['abc', 'de']],
    [['a', 'ab'], 'perl', false, 'ababa', ['ab', 'ab', 'a']],
    [['foo', '\\bbar'], 'perl', false, 'foobar', ['foo', 'bar']],
    [['foo|\\bbar'], 'extended', false, 'foobar', ['foo', 'bar']],
    [['é', '\\w'], 'perl', false, 'éé_', ['é', 'é', '_']],
    [['é', '(?<!.)b'], 'perl', false, 'éb', ['é', 'b']],
    [['é', '(?<=.)b|^b'], 'perl', false, 'éb', ['é']],
    [[' +'], 'extended', true, 'a-  b', []],
    [['(ab){2}-?'], 'perl', true, 'abab-ab', []],
    [['a', 'é'], 'extended', true, 'aéé', ['a', 'é', 'é']],
  ] as const)(
    "searches a line by git's rules: %j %s -w %s in %s",
    async (patterns, syntax, word, line, want) => {
      const regex = new LineRegex(patterns, syntax, false, true, word, false, true)
      const found = await regex.extents(line)
      expect(found.map(([start, end]) => line.slice(start, end))).toEqual(want)
      expect(await regex.first(line)).toEqual(found[0] ?? null)
      expect(await regex.matches(line)).toBe(want.length > 0)
    },
  )

  it('resumes counted extents with Unicode offsets', async () => {
    const block = 'λ'.repeat(5000) + 'needle'
    const regex = new LineRegex(['.{900}needle.{1600}'], 'extended', false, true)
    expect(await regex.extents(block.repeat(209))).toEqual(
      Array.from({ length: 208 }, (_, i) => {
        const at = (i + 1) * block.length
        return [at - 906, at + 1600]
      }),
    )
    expect(await regex.extents('needle')).toEqual([])
    const emojis = '🍐'.repeat(65)
    const pair = new LineRegex(['🍐{2}x'], 'extended', false, true)
    expect(await pair.extents(emojis + 'x' + emojis + 'x')).toEqual([
      [126, 131],
      [257, 262],
    ])
  })

  it.each<[string, string, [number, number]]>([
    [String.raw`\w{0,250}NEEDLE`, 'x é' + 'a'.repeat(40) + 'NEEDLE', [2, 49]],
    ['.{0,3000}NEEDLE.{0,600}', 'é'.repeat(5000) + 'NEEDLE' + 'c'.repeat(900), [2000, 5606]],
    [String.raw`\b\w{3,2000}\b`, 'é ' + 'aé'.repeat(900) + '.', [2, 1802]],
  ])('takes a count of any width: %j', async (pattern, line, want) => {
    const lines = new LineRegex([pattern], 'extended', false, true)
    expect(await lines.extents(line)).toEqual([want])
    const regex = new PosixRegex(pattern, true, 'posix', false, true)
    expect(await regex.search(line)).toEqual([want])
    expect(await regex.matches(line)).toBe(true)
  })

  it.each(['extended', 'perl'] as const)(
    'stops a search with a wide count at an abort: %s',
    async (syntax) => {
      const regex = new LineRegex(['.{0,3000}(foo|bar).{3000}Q'], syntax, false, true)
      const controller = new AbortController()
      const search = regex.extents('foo bar '.repeat(1 << 15), controller.signal)
      controller.abort()
      await expect(search).rejects.toMatchObject({ name: 'AbortError' })
      const line = 'foo' + 'a'.repeat(3000) + 'Q'
      expect(await regex.extents(line)).toEqual([[0, line.length]])
    },
  )

  it('cancels a long automata search and reuses the matcher', async () => {
    const regex = new LineRegex(['^[a-z]+Q$'], 'extended', false, true)
    const controller = new AbortController()
    const search = regex.extents('a'.repeat(1 << 20), controller.signal)
    controller.abort()
    await expect(search).rejects.toMatchObject({ name: 'AbortError' })
    expect(await regex.extents('abcQ')).toEqual([[0, 4]])
  })

  it('selects and extends lines as grep does', async () => {
    const regex = new LineRegex(['ab|abcd', 'x'], 'extended', false, false, true)
    expect(await regex.matches('abcd y')).toBe(true)
    expect(await regex.matches('abcde')).toBe(false)
    expect(await regex.extents('abcd x')).toEqual([
      [0, 4],
      [5, 6],
    ])
    expect(regex.needles).toEqual(['ab', 'abcd', 'x'])
  })

  it("carries grep's warnings and refusals", () => {
    expect(new LineRegex(['*a'], 'extended').warnings).toEqual(['* at start of expression'])
    expect(() => new LineRegex(['\\(a'], 'basic')).toThrow('Unmatched ( or \\(')
  })

  it('drops the needles Unicode folding could miss', () => {
    expect(new LineRegex(['kelvin'], 'fixed', true, true).needles).toBeNull()
    expect(new LineRegex(['KELVIN'], 'fixed', true).needles).toEqual(['kelvin'])
  })

  it('names the texts every match of a POSIX expression holds', () => {
    expect(new PosixRegex('FETCH_HEAD').needles).toEqual(['FETCH_HEAD'])
    expect(new PosixRegex('foo.*bar|baz1', true).needles).toEqual(['foo', 'baz1'])
    expect(new PosixRegex(posixEscape('a.b*c'), true).needles).toEqual(['a.b*c'])
    expect(new PosixRegex('Fetch', false, 'posix', true).needles).toEqual(['fetch'])
    expect(new PosixRegex('a*').needles).toBeNull()
  })
})
