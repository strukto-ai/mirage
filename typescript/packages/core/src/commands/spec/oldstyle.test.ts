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
import { specOf } from './builtins.ts'
import { compileSpec } from './compile.ts'
import { expandObsoleteCount, expandOldStyle } from './oldstyle.ts'

const TAR = compileSpec(specOf('tar'))

describe('expandOldStyle', () => {
  it('turns a bools-only cluster into dashed flags', () => {
    const old = expandOldStyle(TAR, ['xz'])
    expect(old.argv).toEqual(['-x', '-z'])
    expect(old.origins).toEqual([0, 0])
    expect(old.needsValue).toBeNull()
  })

  it('lets a value letter pull the next word', () => {
    const old = expandOldStyle(TAR, ['xzf', 'a.tgz'])
    expect(old.argv).toEqual(['-x', '-z', '-f', 'a.tgz'])
    expect(old.origins).toEqual([0, 0, 0, 1])
  })

  it('keeps operands after the cluster arguments', () => {
    const old = expandOldStyle(TAR, ['czf', 'a.tgz', 'one.txt', 'two.txt'])
    expect(old.argv).toEqual(['-c', '-z', '-f', 'a.tgz', 'one.txt', 'two.txt'])
    expect(old.origins).toEqual([0, 0, 0, 1, 2, 3])
  })

  it('consumes words for two value letters in letter order', () => {
    const old = expandOldStyle(TAR, ['xfC', 'a.tgz', 'out', 'one.txt'])
    expect(old.argv).toEqual(['-x', '-f', 'a.tgz', '-C', 'out', 'one.txt'])
    expect(old.origins).toEqual([0, 0, 1, 0, 2, 3])
  })

  it('keeps a bool letter that follows a value letter', () => {
    // GNU: `tar cfz a.tgz f` gzips, so z is a flag and not f's value.
    const old = expandOldStyle(TAR, ['cfz', 'a.tgz', 'one.txt'])
    expect(old.argv).toEqual(['-c', '-f', 'a.tgz', '-z', 'one.txt'])
  })

  it('takes a dashed argument verbatim', () => {
    // GNU looks for an archive literally named -C here.
    const old = expandOldStyle(TAR, ['xzf', '-C', 'out'])
    expect(old.argv).toEqual(['-x', '-z', '-f', '-C', 'out'])
    expect(old.origins).toEqual([0, 0, 0, 1, 2])
  })

  it('leaves an undeclared letter as an undeclared flag token', () => {
    const old = expandOldStyle(TAR, ['xQz', 'a.tgz'])
    expect(old.argv).toEqual(['-x', '-Q', '-z', 'a.tgz'])
    expect(old.needsValue).toBeNull()
  })

  it('reports a value letter that ran off the end of the line', () => {
    expect(expandOldStyle(TAR, ['xzf']).needsValue).toBe('f')
  })

  it('reports the second value letter when only one word is left', () => {
    expect(expandOldStyle(TAR, ['cfC', 'a.tar']).needsValue).toBe('C')
  })

  it('leaves a dashed first word alone', () => {
    const old = expandOldStyle(TAR, ['-x', '-z', '-f', 'a.tgz'])
    expect(old.argv).toEqual(['-x', '-z', '-f', 'a.tgz'])
    expect(old.origins).toEqual([0, 1, 2, 3])
  })

  it('leaves a long-option first word alone', () => {
    const old = expandOldStyle(TAR, ['--extract', '--file', 'a.tgz'])
    expect(old.argv).toEqual(['--extract', '--file', 'a.tgz'])
  })

  it('leaves an empty argv alone', () => {
    const old = expandOldStyle(TAR, [])
    expect(old.argv).toEqual([])
    expect(old.origins).toEqual([])
  })

  it('reads an empty first word as an empty cluster', () => {
    // GNU reads `tar ""` as a cluster with no letters and refuses for
    // want of a mode, so the word is consumed, not treated as an operand.
    const old = expandOldStyle(TAR, ['', 'one.txt'])
    expect(old.argv).toEqual(['one.txt'])
    expect(old.origins).toEqual([1])
  })
})

describe('expandObsoleteCount for tail', () => {
  it.each([
    [['+2'], ['-n', '+2']],
    [
      ['+2', 'f'],
      ['-n', '+2', 'f'],
    ],
    [
      ['-2', 'f'],
      ['-n', '2', 'f'],
    ],
    [
      ['-2', '-'],
      ['-n', '2', '-'],
    ],
    [
      ['+2', '--', 'f'],
      ['-n', '+2', '--', 'f'],
    ],
    [
      ['-2', '--'],
      ['-n', '2', '--'],
    ],
    [
      ['+3c', 'f'],
      ['-c', '+3', 'f'],
    ],
    [
      ['-2l', 'f'],
      ['-n', '2', 'f'],
    ],
    [['+2b'], ['-c', '+1024']],
    [
      ['-2f', 'f'],
      ['-n', '2', '-f', 'f'],
    ],
    [
      ['+2lf', 'f'],
      ['-n', '+2', '-f', 'f'],
    ],
    [
      ['+', 'f'],
      ['-n', '+10', 'f'],
    ],
    [['-b'], ['-c', '5120']],
    [
      ['-cf', 'f'],
      ['-c', '10', '-f', 'f'],
    ],
    [
      ['-02', 'f'],
      ['-n', '2', 'f'],
    ],
    [['-18446744073709551615'], ['-n', '18446744073709551615']],
    [['-' + '0'.repeat(5000) + '2c'], ['-c', '2']],
    [['+' + '0'.repeat(5000) + '4'], ['-n', '+4']],
  ])('reads %j as an obsolete count', (argv, words) => {
    const old = expandObsoleteCount('tail', argv)
    expect([old.argv, old.refusal]).toEqual([words, null])
    const made = words.length - argv.length + 1
    expect(old.origins.slice(0, made)).toEqual(Array.from({ length: made }, () => 0))
  })

  it.each([
    [[]],
    [['-']],
    [['-c', 'f']],
    [['-q', 'f']],
    [['--', '+2']],
    [['+2', 'f', 'g']],
    [['+2', '-q']],
    [['-2', '-q', 'f']],
    [['+2', 'f', '--']],
    [['+2x', 'f']],
    [['-2fl', 'f']],
    [['-2cl', 'f']],
    [['+-2', 'f']],
    [['f']],
  ])('leaves %j as typed', (argv) => {
    const old = expandObsoleteCount('tail', argv)
    expect([old.argv, old.origins, old.refusal]).toEqual([argv, argv.map((_, at) => at), null])
  })

  it.each([
    [
      ['+99999999999999999999', 'f'],
      "tail: invalid number: '+99999999999999999999': Numerical result out of range",
    ],
    [
      ['-18446744073709551616'],
      "tail: invalid number: '-18446744073709551616': Numerical result out of range",
    ],
    [['-36028797018963968b', 'f'], "tail: invalid number: '-36028797018963968b'"],
    [
      ['-' + '9'.repeat(5000)],
      `tail: invalid number: '-${'9'.repeat(5000)}': Numerical result out of range`,
    ],
  ])('refuses the count of %j', (argv, refusal) => {
    const old = expandObsoleteCount('tail', argv)
    expect([old.argv, old.origins, old.refusal]).toEqual([
      argv.slice(1),
      argv.slice(1).map((_, at) => at + 1),
      refusal,
    ])
  })
})

describe('expandObsoleteCount for head', () => {
  it.each([
    ['-2', ['-n', '2']],
    ['-02', ['-n', '2']],
    ['-2l', ['-n', '2']],
    ['-2c', ['-c', '2']],
    ['-2b', ['-c', '1024']],
    ['-2k', ['-c', '2048']],
    ['-1m', ['-c', '1048576']],
    ['-2bc', ['-c', '2']],
    ['-2cb', ['-c', '1024']],
    ['-2bk', ['-c', '2048']],
    ['-2cl', ['-n', '2']],
    ['-2lc', ['-c', '2']],
    ['-2q', ['-n', '2', '-q']],
    ['-2vq', ['-n', '2', '-v', '-q']],
    ['-2cqz', ['-c', '2', '-q', '-z']],
    ['-18446744073709551616', ['-n', '18446744073709551615']],
    ['-99999999999999999999b', ['-c', '18446744073709551615']],
    ['-' + '0'.repeat(5000) + '2', ['-n', '2']],
    ['-' + '9'.repeat(5000) + 'c', ['-c', '18446744073709551615']],
  ])('reads %s as an obsolete count', (word, words) => {
    const old = expandObsoleteCount('head', [word, 'f', '-q'])
    expect([old.argv, old.refusal]).toEqual([[...words, 'f', '-q'], null])
    expect(old.origins).toEqual([...words.map(() => 0), 1, 2])
  })

  it.each(['x', 'n', '3', 'K', 'M', '-', '.'])(
    'refuses the letter %s after its count',
    (letter) => {
      const old = expandObsoleteCount('head', [`-2c${letter}`, 'f'])
      expect([old.argv, old.origins, old.refusal]).toEqual([
        ['f'],
        [1],
        `head: invalid trailing option -- ${letter}\nTry 'head --help' for more information.`,
      ])
    },
  )

  it.each([[[]], [['-q', '-2']], [['f', '-2']], [['-']], [['+2']]])(
    'leaves %j as typed',
    (argv) => {
      const old = expandObsoleteCount('head', argv)
      expect([old.argv, old.origins, old.refusal]).toEqual([argv, argv.map((_, at) => at), null])
    },
  )
})
