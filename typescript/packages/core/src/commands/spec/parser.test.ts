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
import { PARSE_KEPT_CHARS, PARSES_KEPT } from './constants.ts'
import { ParsedArgs, parseCommand, parseToKwargs, wordPaths } from './parser.ts'
import { CommandSpec, Argument } from './types.ts'

describe('parseCommand — value flags', () => {
  const spec = new CommandSpec({
    arguments: [
      new Argument('-n'),
      new Argument('-o', { type: 'path' }),
      new Argument('paths', { metavar: '', type: 'path', nargs: '*' }),
    ],
  })

  it('parses separate value form: -n 5', () => {
    const p = parseCommand(spec, ['-n', '5', '/ram/x'], '/')
    expect(p.flags['-n']).toBe('5')
  })

  it('parses attached value form: -n5', () => {
    const p = parseCommand(spec, ['-n5', '/ram/x'], '/')
    expect(p.flags['-n']).toBe('5')
  })

  it('resolves PATH-kind value flag against cwd', () => {
    const p = parseCommand(spec, ['-o', 'out.txt', '/ram/x'], '/ram')
    expect(p.flags['-o']).toBe('/ram/out.txt')
    expect(p.pathFlagValues).toEqual(['/ram/out.txt'])
  })

  it('routes an attached optional long PATH value', () => {
    const p = parseCommand(specOf('mktemp'), ['--tmpdir=staging', 'file.XXXX'], '/data')
    expect(p.flags['--tmpdir']).toBe('/data/staging')
    expect(p.pathFlagValues).toEqual(['/data/staging'])
  })
})

describe('parseCommand — positional classification', () => {
  const spec = new CommandSpec({
    arguments: [
      new Argument('text', { metavar: '', nargs: '?' }),
      new Argument('path2', { metavar: '', type: 'path', nargs: '?' }),
    ],
  })

  it('classifies args by positional kind', () => {
    const p = parseCommand(spec, ['pattern', '/ram/x'], '/')
    expect(p.args).toEqual([
      ['pattern', 'str'],
      ['/ram/x', 'path'],
    ])
  })

  it('passes overflow args through like the last slot when no rest', () => {
    const p = parseCommand(spec, ['pattern', '/ram/x', 'extra'], '/')
    expect(p.args).toHaveLength(3)
    expect(p.args[2]?.[1]).toBe('path')
  })
})

describe('parseCommand on the expression words of find', () => {
  it('takes them as text operands', () => {
    // A rule may name them, and none is a start point.
    const parsed = parseCommand(specOf('find'), ['d', '!', '(', '-name', 'x', ')'], '/w')
    expect(parsed.rawOperands).toEqual([
      ['d', 'path'],
      ['!', 'str'],
      ['(', 'str'],
      [')', 'str'],
    ])
    expect(parsed.paths()).toEqual(['/w/d'])
  })
})

describe('parseCommand — providedBy frees the positional slot', () => {
  // POSIX: `grep -e pat file` must behave like `grep pat file`. Without
  // providedBy, the pattern positional still consumed the first raw arg, so
  // the file path was classified as TEXT and paths() came back empty.
  const grepLike = new CommandSpec({
    arguments: [
      new Argument('-n', { action: 'store_true' }),
      new Argument('-e'),
      new Argument('text', { metavar: '', nargs: '?', providedBy: ['-e'] }),
      new Argument('paths', { metavar: '', type: 'path', nargs: '*' }),
    ],
  })

  it('classifies remaining args as rest paths when the flag is present', () => {
    const p = parseCommand(grepLike, ['-e', 'orange', '/data/a.txt'], '/')
    expect(p.flags['-e']).toBe('orange')
    expect(p.texts()).toEqual([])
    expect(p.paths()).toEqual(['/data/a.txt'])
  })

  it('keeps the positional slot when the flag is absent', () => {
    const p = parseCommand(grepLike, ['orange', '/data/a.txt'], '/')
    expect(p.texts()).toEqual(['orange'])
    expect(p.paths()).toEqual(['/data/a.txt'])
  })

  it('handles extra flags and multiple paths', () => {
    const p = parseCommand(grepLike, ['-n', '-e', 'pat', '/a.txt', '/b.txt'], '/')
    expect(p.flags['-n']).toBe(true)
    expect(p.paths()).toEqual(['/a.txt', '/b.txt'])
  })

  it('fixes `grep -e pat file` with the real builtin spec', () => {
    const p = parseCommand(specOf('grep'), ['-e', 'orange', '/data/a.txt'], '/')
    expect(p.flags['--regexp']).toEqual(['orange'])
    expect(p.texts()).toEqual([])
    expect(p.paths()).toEqual(['/data/a.txt'])
  })

  it('fixes `zgrep -e pat file` with the real builtin spec', () => {
    const p = parseCommand(specOf('zgrep'), ['-e', 'orange', '/data/a.gz'], '/')
    expect(p.flags['--regexp']).toEqual(['orange'])
    expect(p.texts()).toEqual([])
    expect(p.paths()).toEqual(['/data/a.gz'])
  })
})

describe('parseCommand — grep -f pattern file', () => {
  it('frees the positional slot and routes the pattern file', () => {
    const p = parseCommand(specOf('grep'), ['-f', 'pats.txt', 'a.txt'], '/data')
    expect(p.flags['--file']).toEqual(['/data/pats.txt'])
    expect(p.texts()).toEqual([])
    expect(p.paths()).toEqual(['/data/a.txt'])
    expect(p.pathFlagValues).toEqual(['/data/pats.txt'])
  })

  it('keeps -e and -f together', () => {
    const p = parseCommand(specOf('grep'), ['-e', 'foo', '-f', '/p.txt', '/a.txt'], '/')
    expect(p.flags['--regexp']).toEqual(['foo'])
    expect(p.flags['--file']).toEqual(['/p.txt'])
    expect(p.paths()).toEqual(['/a.txt'])
  })

  it('repeated -f accumulates and routes each file', () => {
    const p = parseCommand(specOf('grep'), ['-f', 'p1.txt', '-f', 'p2.txt', 'a.txt'], '/data')
    expect(p.flags['--file']).toEqual(['/data/p1.txt', '/data/p2.txt'])
    expect(p.paths()).toEqual(['/data/a.txt'])
    expect(p.pathFlagValues).toEqual(['/data/p1.txt', '/data/p2.txt'])
  })

  it('keeps rg -f - as stdin, as grep does', () => {
    // Resolved against the cwd, `-` became a pattern file named `/-`.
    const p = parseCommand(specOf('rg'), ['-f', '-', '/a.txt'], '/data', 'rg')
    expect(p.flags['--file']).toEqual(['-'])
    expect(p.paths()).toEqual(['/a.txt'])
  })
})

describe('parseToKwargs', () => {
  it('strips leading dashes and converts kebab to snake', () => {
    const parsed = new ParsedArgs({
      flags: { '-l': true, '--max-depth': '5' },
      args: [],
    })
    expect(parseToKwargs(parsed)).toEqual({ args_l: true, max_depth: '5' })
  })

  it('uses AMBIGUOUS_NAMES map to rename colliding keys', () => {
    const parsed = new ParsedArgs({ flags: { '-l': true, '-O': 'x', '-I': 'y' }, args: [] })
    const kw = parseToKwargs(parsed)
    expect(kw.args_l).toBe(true)
    expect(kw.args_O).toBe('x')
    expect(kw.args_I).toBe('y')
  })

  it('maps -1 to args_1 (numeric flag, not a valid JS identifier)', () => {
    const parsed = new ParsedArgs({ flags: { '-1': true }, args: [] })
    expect(parseToKwargs(parsed)).toEqual({ args_1: true })
  })
})

// There is no per-occurrence record beside the bag. GNU validates every
// value as getopt hands it over, so a scalar dest checks the value it is
// about to drop before the next one replaces it (the int and choices tests
// under 'choices violations'), and a command that must see every value
// declares the option `multiple` (argparse's append).
describe('parseCommand — repeated values', () => {
  it('keeps every value of an accumulating option for the command', () => {
    const parsed = parseCommand(specOf('nl'), ['-w', 'abc', '-v', 'xyz', '-w', '3'], '/')
    expect(parseToKwargs(parsed)).toEqual({
      number_width: ['abc', '3'],
      starting_line_number: ['xyz'],
    })
  })

  it("carries only the line's options in the kwargs bag", () => {
    const parsed = parseCommand(
      specOf('grep'),
      ['-e', 'a', '-e', 'b', '-m', '1', '-m', '2', 'x'],
      '/',
    )
    const kwargs = parseToKwargs(parsed)
    expect(kwargs.regexp).toEqual(['a', 'b'])
    expect(kwargs.max_count).toBe('2')
    expect(Object.keys(kwargs).sort()).toEqual(['max_count', 'regexp'])
  })
})

describe('parseCommand — awk spec', () => {
  it('accumulates repeated -v assignments', () => {
    const p = parseCommand(
      specOf('awk'),
      ['-v', 'a=1', '-v', 'b=2', '{print a, b}', '/data/x.txt'],
      '/',
    )
    expect(p.flags['-v']).toEqual(['a=1', 'b=2'])
    expect(p.texts()).toEqual(['{print a, b}'])
    expect(p.paths()).toEqual(['/data/x.txt'])
  })

  it('accumulates repeated -f program files', () => {
    const p = parseCommand(specOf('awk'), ['-f', '/p1.awk', '-f', '/p2.awk', '/data/a.txt'], '/')
    expect(p.flags['-f']).toEqual(['/p1.awk', '/p2.awk'])
    expect(p.texts()).toEqual([])
    expect(p.paths()).toEqual(['/data/a.txt'])
  })

  it('frees the program slot when -f is present', () => {
    const p = parseCommand(specOf('awk'), ['-f', '/prog.awk', '/data/a.txt', '/data/b.txt'], '/')
    expect(p.texts()).toEqual([])
    expect(p.paths()).toEqual(['/data/a.txt', '/data/b.txt'])
  })
})

describe('overflow operand pass-through', () => {
  it('classifies overflow like the last positional slot', () => {
    const uniq = parseCommand(specOf('uniq'), ['a.txt', 'b.txt', 'c.txt'], '/data')
    expect(uniq.args.map(([, k]) => k)).toEqual(['path', 'path', 'path'])
    const tr = parseCommand(specOf('tr'), ['a', 'b', 'extra.txt'], '/data')
    expect(tr.args.map(([, k]) => k)).toEqual(['str', 'str', 'str'])
  })
})

describe('required and default', () => {
  it('reports an absent required option', () => {
    const spec = new CommandSpec({ arguments: [new Argument('--out', { required: true })] })
    expect(parseCommand(spec, [], '/').missingRequiredOptions).toEqual(['--out'])
    expect(parseCommand(spec, ['--out', 'x'], '/').missingRequiredOptions).toEqual([])
  })

  it('lands the default as if typed, satisfying required', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--mode', { required: true, default: 'fast' })],
    })
    const parsed = parseCommand(spec, [], '/')
    expect(parsed.flags['--mode']).toBe('fast')
    expect(parsed.missingRequiredOptions).toEqual([])
    expect(parseCommand(spec, ['--mode', 'slow'], '/').flags['--mode']).toBe('slow')
  })

  it('resolves and routes a PATH default', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--file', { type: 'path', default: 'cfg.txt' })],
    })
    const parsed = parseCommand(spec, [], '/data')
    expect(parsed.flags['--file']).toBe('/data/cfg.txt')
    expect(parsed.pathFlagValues).toEqual(['/data/cfg.txt'])
  })
})

describe('multiple + default', () => {
  it('lands the default as a one-element list and resolves PATH values', () => {
    const spec = new CommandSpec({
      arguments: [
        new Argument(['-f', '--file'], { action: 'append', type: 'path', default: 'cfg.txt' }),
      ],
    })
    const parsed = parseCommand(spec, [], '/data')
    expect(parsed.flags['--file']).toEqual(['/data/cfg.txt'])
    expect(parsed.pathFlagValues).toEqual(['/data/cfg.txt'])
    const typed = parseCommand(spec, ['-f', 'a', '-f', 'b'], '/data')
    expect(typed.flags['--file']).toEqual(['/data/a', '/data/b'])
  })
})

describe('flag-driven operand kinds', () => {
  it('resolves only the value of a path pair', () => {
    const p = parseCommand(specOf('jq'), ['--rawfile', 'body', 'f.txt', '-n', '$body'], '/data')
    expect(p.flags['--rawfile']).toEqual(['body', '/data/f.txt'])
    expect(p.pathFlagValues).toEqual(['/data/f.txt'])
  })

  it('turns later operands into text under --args', () => {
    const p = parseCommand(specOf('jq'), ['--args', '.', 'a', '/etc/passwd'], '/')
    expect(p.texts()).toEqual(['.', 'a', '/etc/passwd'])
    expect(p.paths()).toEqual([])
  })

  it('turns later operands into text under --jsonargs', () => {
    const p = parseCommand(specOf('jq'), ['--jsonargs', '.', '1'], '/')
    expect(p.texts()).toEqual(['.', '1'])
    expect(p.paths()).toEqual([])
  })

  it('keeps operands as paths without those flags', () => {
    const p = parseCommand(specOf('jq'), ['.', '/d/a.json'], '/')
    expect(p.texts()).toEqual(['.'])
    expect(p.paths()).toEqual(['/d/a.json'])
  })

  // jq 1.8.2's option loop files each operand as it reads it: only the
  // operands after the first --args or --jsonargs are positional values.
  it('keeps the jq operands typed before --args as input files', () => {
    const p = parseCommand(specOf('jq'), ['.', '/d/a.json', '--args', 'x', '/d/b.json'], '/', 'jq')
    expect(p.texts()).toEqual(['.', 'x', '/d/b.json'])
    expect(p.paths()).toEqual(['/d/a.json'])
    expect(p.wordKinds).toEqual(['str', 'path', 'str', 'str', 'str'])
  })

  it('keeps a jq program typed after --jsonargs the program', () => {
    const p = parseCommand(specOf('jq'), ['--jsonargs', '.', '1', '--args', 'a'], '/', 'jq')
    expect(p.texts()).toEqual(['.', '1', 'a'])
    expect(p.paths()).toEqual([])
  })

  it('keeps the jq mode for the operands after --', () => {
    const p = parseCommand(specOf('jq'), ['.', '--args', '--', '-x', '--jsonargs'], '/', 'jq')
    expect(p.texts()).toEqual(['.', '-x', '--jsonargs'])
  })

  it('reads a jq --args after -- as an input file', () => {
    const p = parseCommand(specOf('jq'), ['.', '--', '--args', 'a'], '/', 'jq')
    expect(p.texts()).toEqual(['.'])
    expect(p.paths()).toEqual(['/--args', '/a'])
  })

  it('keeps a jq operand before --args an input file when -f gave the program', () => {
    const p = parseCommand(specOf('jq'), ['-f', 'p.jq', 'in.json', '--args', 'b'], '/d', 'jq')
    expect(p.paths()).toEqual(['/d/in.json'])
    expect(p.texts()).toEqual(['b'])
  })

  // GNU tar 1.35 reads the whole line first: `tar -f a.tar d/m -t` lists d/m,
  // as `tar -f a.tar -t d/m` does.
  it('makes the names typed before a tar mode members', () => {
    const p = parseCommand(specOf('tar'), ['-f', '/d/a.tar', 'd/m', '-t'], '/', 'tar')
    expect(p.texts()).toEqual(['d/m'])
    expect(p.paths()).toEqual([])
  })
})

describe("parseCommand — tar's old option style", () => {
  it('parses a cluster as flags', () => {
    const p = parseCommand(specOf('tar'), ['xzf', '/data/a.tgz'], '/')
    expect(p.flags['--extract']).toBe(true)
    expect(p.flags['--gzip']).toBe(true)
    expect(p.flags['--file']).toBe('/data/a.tgz')
    expect(p.paths()).toEqual([])
    expect(p.pathFlagValues).toEqual(['/data/a.tgz'])
  })

  it('marks the cluster word TEXT so it is never classified as a path', () => {
    // The cluster carries no dash, so without a TEXT kind the shape
    // heuristic would classify it and dispatch would re-read it as a
    // resolved path instead of letters.
    const p = parseCommand(specOf('tar'), ['xzf', '/data/a.tgz'], '/')
    expect(p.wordKinds).toEqual(['str', 'path'])
  })

  it('keeps operands in their own argv slots', () => {
    const p = parseCommand(
      specOf('tar'),
      ['czf', '/data/a.tgz', '/data/one.txt', '/data/two.txt'],
      '/',
    )
    expect(p.paths()).toEqual(['/data/one.txt', '/data/two.txt'])
    expect(p.wordKinds).toEqual(['str', 'path', 'path', 'path'])
  })

  it('binds two value letters in letter order', () => {
    const p = parseCommand(specOf('tar'), ['xfC', '/data/a.tgz', '/data/out'], '/')
    expect(p.flags['--file']).toBe('/data/a.tgz')
    expect(p.flags['--directory']).toEqual(['/data/out'])
  })

  it('keeps a bool letter that follows a value letter', () => {
    const p = parseCommand(specOf('tar'), ['cfz', '/data/a.tgz'], '/')
    expect(p.flags['--file']).toBe('/data/a.tgz')
    expect(p.flags['--gzip']).toBe(true)
  })

  it('reports a missing cluster argument instead of throwing', () => {
    expect(parseCommand(specOf('tar'), ['xzf'], '/').oldOptionNeedsValue).toBe('f')
  })

  it('reports an undeclared cluster letter as an undeclared option', () => {
    const p = parseCommand(specOf('tar'), ['xQz', '/data/a.tgz'], '/')
    expect(p.invalidOptions).toEqual(['Q'])
    expect(p.oldOptionNeedsValue).toBeNull()
  })

  it('reports no old option on a dashed line', () => {
    const p = parseCommand(specOf('tar'), ['-x', '-z', '-f', '/data/a.tgz'], '/')
    expect(p.oldOptionNeedsValue).toBeNull()
    expect(p.wordKinds).toEqual(['str', 'str', 'str', 'path'])
  })

  it('still accepts long options after the cluster', () => {
    const p = parseCommand(
      specOf('tar'),
      ['xzf', '/data/a.tgz', '--strip-components', '1', '-C', '/data/out'],
      '/',
    )
    expect(p.flags['--strip-components']).toBe('1')
    expect(p.flags['--directory']).toEqual(['/data/out'])
  })

  it('is off for every other command', () => {
    // A first word with no dash stays an operand everywhere else.
    const p = parseCommand(specOf('gzip'), ['dkf'], '/')
    expect(p.paths()).toEqual(['/dkf'])
    expect(p.oldOptionNeedsValue).toBeNull()
  })
})

describe('the kind of a word the scan reads as syntax', () => {
  // A null kind sent the word to the shape heuristic, which read
  // `-o/data/s1.txt` as the relative path <cwd>/-o/data/s1.txt, so sort
  // got a phantom input file and no output option at all.
  it.each([
    [['-o/data/s1.txt', '/data/in.txt']],
    [['-uo/data/s1.txt', '/data/in.txt']],
    [['--output=/data/s1.txt', '/data/in.txt']],
  ])('an option word carrying its path is TEXT: %j', (argv) => {
    const p = parseCommand(specOf('sort'), argv, '/')
    expect(p.wordKinds).toEqual(['str', 'path'])
    expect(p.pathFlagValues).toEqual(['/data/s1.txt'])
    expect(p.paths()).toEqual(['/data/in.txt'])
  })

  it('a value word keeps its option kind', () => {
    const p = parseCommand(specOf('sort'), ['-o', '/data/s1.txt', '/data/in.txt'], '/')
    expect(p.wordKinds).toEqual(['str', 'path', 'path'])
  })

  it('an invalid option word is TEXT', () => {
    // GNU refuses the letter: `sort: invalid option -- '/'`. Read as a
    // path, the word reached dispatch resolved and was opened instead.
    const p = parseCommand(specOf('sort'), ['-/data/x.txt', '/data/in.txt'], '/')
    expect(p.wordKinds).toEqual(['str', 'path'])
    expect(p.invalidOptions).toEqual(['/'])
  })

  it('a dash word that is an operand keeps the operand kind', () => {
    expect(parseCommand(specOf('head'), ['--', '-o/data/x.txt'], '/').wordKinds).toEqual([
      'str',
      'path',
    ])
    // unzip has no long-option parser, so an undeclared `--` word is its
    // archive operand.
    expect(parseCommand(specOf('unzip'), ['--a/b.zip'], '/', 'unzip').wordKinds).toEqual(['path'])
  })
})

describe('required operands and typed dests', () => {
  it('reports a missing required operand rather than throwing', () => {
    // The parser classifies and reports; the dialect that words the refusal is
    // the caller's choice, which is why this is a list of names.
    const spec = new CommandSpec({ arguments: [new Argument('PAGE_ID')] })
    expect(parseCommand(spec, [], '/').missingRequiredOperands).toEqual(['PAGE_ID'])
    expect(parseCommand(spec, ['abc'], '/').missingRequiredOperands).toEqual([])
    for (const { nargs, words, prefix, paths } of [
      { nargs: null, words: ['report.txt'], prefix: [], paths: ['/work/report.txt'] },
      {
        nargs: null,
        words: ['prefix', 'report.txt'],
        prefix: ['prefix'],
        paths: ['/work/report.txt'],
      },
      { nargs: 2, words: ['a', 'b'], prefix: [], paths: ['/work/a', '/work/b'] },
      { nargs: '+' as const, words: ['a'], prefix: [], paths: ['/work/a'] },
      { nargs: '+' as const, words: ['prefix', 'a'], prefix: ['prefix'], paths: ['/work/a'] },
    ]) {
      const optional = new CommandSpec({
        arguments: [
          new Argument('prefix', { nargs: '?', choices: ['prefix'] }),
          new Argument('FILE', { type: 'path', nargs }),
        ],
      })
      const parsed = parseCommand(optional, words, '/work')
      expect(parsed.missingRequiredOperands).toEqual([])
      expect(parsed.texts()).toEqual(prefix)
      expect(parsed.paths()).toEqual(paths)
      expect(parsed.optionErrorKinds).toEqual([])
      expect(parsed.wordKinds).toEqual([...prefix.map(() => 'str'), ...paths.map(() => 'path')])
      expect(parseCommand(optional, [], '/work').missingRequiredOperands).toEqual(
        Array<string>(typeof nargs === 'number' ? nargs : 1).fill('FILE'),
      )
    }
  })

  it('lets a flag that supplies a slot satisfy required', () => {
    // providedBy is the declarative form of grep's `if (!pattern_given)`: the
    // slot is skipped, so it cannot also be missing.
    const spec = new CommandSpec({
      arguments: [new Argument(['-e', '--expr']), new Argument('PATTERN', { providedBy: ['-e'] })],
    })
    expect(parseCommand(spec, [], '/').missingRequiredOperands).toEqual(['PATTERN'])
    expect(parseCommand(spec, ['-e', 'x'], '/').missingRequiredOperands).toEqual([])
    const withFile = new CommandSpec({
      arguments: [
        ...spec.arguments,
        new Argument('prefix', { nargs: '?' }),
        new Argument('FILE', { type: 'path' }),
      ],
    })
    const supplied = parseCommand(withFile, ['-e', 'x', 'file.txt'], '/work')
    expect(supplied.missingRequiredOperands).toEqual([])
    expect(supplied.paths()).toEqual(['/work/file.txt'])
    expect(supplied.texts()).toEqual([])
  })

  it('excludes defaults from typed dests and keeps scan order', () => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('--limit', { type: 'int', default: '25' }),
        new Argument('--sort'),
        new Argument('--json', { action: 'store_true' }),
      ],
    })
    // --limit is present in flags (the default landed) but was never typed,
    // which is the whole distinction a clap usage line needs.
    const parsed = parseCommand(spec, ['--json', '--sort', 'x'], '/')
    expect(parsed.flags['--limit']).toBe('25')
    expect(parsed.typedDests).toEqual(['--json', '--sort'])
  })
})

describe('operandBase (tar -C)', () => {
  it('re-bases the operands typed after it, leaving -f on the cwd', () => {
    // GNU tar's -C is a chdir for the operands that follow it, so the
    // archive stays relative to the session cwd while the files move.
    const parsed = parseCommand(
      specOf('tar'),
      ['-czf', 'out.tgz', '-C', '/work/check', 'my_paper'],
      '/home',
    )
    expect(parsed.args.filter(([, k]) => k === 'path').map(([v]) => v)).toEqual([
      '/work/check/my_paper',
    ])
    expect(parsed.flags['--file']).toBe('/home/out.tgz')
    expect(parsed.flags['--directory']).toEqual(['/work/check'])
    for (const nargs of [1, 2, 3]) {
      const invalid = new CommandSpec({
        arguments: [new Argument('-C', { type: 'path', nargs })],
        operandBase: '-C',
      })
      expect(() =>
        parseCommand(invalid, ['-C', ...Array<string>(nargs).fill('directory')], '/'),
      ).toThrow(/single-token path option/)
    }
  })

  it('is cumulative like a real chdir', () => {
    const parsed = parseCommand(
      specOf('tar'),
      ['-cf', 'a.tar', '-C', 'd1', 'x', '-C', '../d2', 'y'],
      '/work',
    )
    expect(parsed.args.filter(([, k]) => k === 'path').map(([v]) => v)).toEqual([
      '/work/d1/x',
      '/work/d2/y',
    ])
    // Every occurrence is kept in order: GNU chdirs at each one.
    expect(parsed.flags['--directory']).toEqual(['/work/d1', '/work/d2'])
  })

  it('only moves what follows it', () => {
    const parsed = parseCommand(
      specOf('tar'),
      ['-cf', 'a.tar', 'top.txt', '-C', '/work/e', 'e.txt'],
      '/work',
    )
    expect(parsed.args.filter(([, k]) => k === 'path').map(([v]) => v)).toEqual([
      '/work/top.txt',
      '/work/e/e.txt',
    ])
  })

  it('survives the old-style cluster', () => {
    const parsed = parseCommand(specOf('tar'), ['czf', 'a.tgz', '-C', 'sub', 'x'], '/work')
    expect(parsed.args.filter(([, k]) => k === 'path').map(([v]) => v)).toEqual(['/work/sub/x'])
    expect(parsed.wordBases.at(-1)).toBe('/work/sub')
  })

  it('records no bases for a spec that declares none', () => {
    const parsed = parseCommand(specOf('cat'), ['a.txt'], '/work')
    expect(parsed.wordBases).toEqual([null])
  })
})

describe('options an environment variable supplies', () => {
  const versioned = new CommandSpec({
    arguments: [new Argument('--version', { env: 'X_VERSION' })],
  })

  it('fills an option the line omitted', () => {
    expect(parseCommand(versioned, [], '/', '', { X_VERSION: '9' }).flags['--version']).toBe('9')
  })

  it('yields to what the line typed', () => {
    const parsed = parseCommand(versioned, ['--version', 'typed'], '/', '', {
      X_VERSION: '9',
    })
    expect(parsed.flags['--version']).toBe('typed')
  })

  it('outranks a declared default', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--version', { default: 'fallback', env: 'X_VERSION' })],
    })
    expect(parseCommand(spec, [], '/', '', { X_VERSION: '9' }).flags['--version']).toBe('9')
    expect(parseCommand(spec, [], '/', '', {}).flags['--version']).toBe('fallback')
  })

  it('satisfies a required option before it is refused', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--version', { env: 'X_VERSION', required: true })],
    })
    expect(parseCommand(spec, [], '/', '', { X_VERSION: '9' }).missingRequiredOptions).toEqual([])
    expect(parseCommand(spec, [], '/', '', {}).missingRequiredOptions).toEqual(['--version'])
  })

  it('is coerced and choice-checked like a typed value', () => {
    // Filling after the parse left these unchecked: an int stayed a string
    // nobody validated and a choice was never tested.
    const ints = new CommandSpec({
      arguments: [new Argument('--count', { type: 'int', env: 'X_COUNT' })],
    })
    expect(parseCommand(ints, [], '/', '', { X_COUNT: 'nope' }).invalidIntOptions).toEqual([
      ['--count', 'nope'],
    ])
    expect(parseCommand(ints, [], '/', '', { X_COUNT: '4' }).invalidIntOptions).toEqual([])
    const picks = new CommandSpec({
      arguments: [new Argument('--mode', { choices: ['a', 'b'], env: 'X_MODE' })],
    })
    expect(parseCommand(picks, [], '/', '', { X_MODE: 'zzz' }).invalidValueOptions.length).toBe(1)
    expect(parseCommand(picks, [], '/', '', { X_MODE: 'a' }).invalidValueOptions).toEqual([])
  })

  it('resolves a path value against the cwd like a typed one', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--conf', { type: 'path', env: 'X_CONF' })],
    })
    expect(parseCommand(spec, [], '/work', '', { X_CONF: 'rel.json' }).flags['--conf']).toBe(
      '/work/rel.json',
    )
  })

  it('does not count as typed', () => {
    // clap's usage line echoes what the line carried; an env-supplied option
    // is supplied but not typed.
    const parsed = parseCommand(versioned, [], '/', '', { X_VERSION: '9' })
    expect(parsed.flags['--version']).toBe('9')
    expect(parsed.typedDests).toEqual([])
  })
})

describe('ParsedArgs helpers', () => {
  const parsed = new ParsedArgs({
    flags: { '-l': true, '--name': 'README' },
    args: [
      ['/ram/x', 'path'],
      ['literal', 'str'],
      ['/ram/y', 'path'],
    ],
  })

  it('paths() returns PATH args only', () => {
    expect(parsed.paths()).toEqual(['/ram/x', '/ram/y'])
  })

  it('texts() returns TEXT args only', () => {
    expect(parsed.texts()).toEqual(['literal'])
  })
})

it.each([['-O', '-'], ['-O-']])('keeps wget stdout out of path operands', (...argv) => {
  const parsed = parseCommand(specOf('wget'), [...argv, 'https://example.test/'], '/data', 'wget')
  expect(parsed.flags['-O']).toBe('-')
  expect(parsed.pathFlagValues).toEqual([])
  const literal = parseCommand(
    specOf('wget'),
    ['-O', './-', 'https://example.test/'],
    '/data',
    'wget',
  )
  expect(literal.flags['-O']).toBe('/data/-')
  expect(literal.pathFlagValues).toEqual(['/data/-'])
})

describe('readings a spec keeps', () => {
  it('reads one command twice once', () => {
    const spec = specOf('grep')
    const first = parseCommand(spec, ['-c', 'x', 'f'], '/')
    expect(parseCommand(spec, ['-c', 'x', 'f'], '/')).toBe(first)
    expect(parseCommand(spec, ['-c', 'x', 'f'], '/w')).not.toBe(first)
  })

  it('reads a line past the kept length afresh', () => {
    const spec = specOf('grep')
    const words = ['-e', 'x'.repeat(PARSE_KEPT_CHARS)]
    expect(parseCommand(spec, words, '/')).not.toBe(parseCommand(spec, words, '/'))
  })

  it('stays right once the table starts over', () => {
    const spec = new CommandSpec({ arguments: [new Argument('--count', { type: 'int' })] })
    for (let round = 0; round < 2; round++) {
      for (let n = 0; n <= PARSES_KEPT; n++) {
        expect(parseCommand(spec, ['--count', String(n)], '/').flags).toEqual({
          '--count': String(n),
        })
      }
    }
  })
})

describe('wordPaths', () => {
  const virtuals = (argv: string[], name: string): (string | null)[] =>
    wordPaths(parseCommand(specOf(name), argv, '/d', name), argv, '/d', true).map(
      (p) => p?.virtual ?? null,
    )

  it.each([
    [
      ['-C', 'a', '-Cb', 'x'],
      [null, '/d/a', '/d/a/b', '/d/a/b/x'],
    ],
    [
      ['-C', 'a', '--directory=b', 'x'],
      [null, '/d/a', '/d/a/b', '/d/a/b/x'],
    ],
    [
      ['-C', 'a', '-cfrel.tar', 'x'],
      [null, '/d/a', '/d/rel.tar', '/d/a/x'],
    ],
    [
      ['--file=-', '-c', 'x'],
      ['/d/-', null, '/d/x'],
    ],
  ])('resolves each word where tar reads it: %j', (argv, expected) => {
    expect(virtuals(argv, 'tar')).toEqual(expected)
  })

  it.each([
    [
      ['-f', '-', 'x'],
      [null, '/d/-', '/d/x'],
    ],
    [
      ['--file=', 'x'],
      [null, '/d/x'],
    ],
    [
      ['--file=../p', 'x'],
      ['/p', '/d/x'],
    ],
  ])('names no file for an empty value, and a file for an option dash: %j', (argv, expected) => {
    expect(virtuals(argv, 'grep')).toEqual(expected)
  })

  it('names a directory for a dash given to cp -t', () => {
    expect(virtuals(['-t', '-', 'a'], 'cp')).toEqual([null, '/d/-', '/d/a'])
  })
})
