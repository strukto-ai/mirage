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
import { helpSpec, specOf } from './builtins.ts'
import { flagOccurrences } from './flag_view.ts'
import { parseCommand } from './parser.ts'
import { CommandSpec, Argument } from './types.ts'

describe('choices violations are reported, never thrown', () => {
  it('reports the canonical spelling, value, and allowed set', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error=bogus', '/f'], '/', 'tee')
    expect(parsed.invalidValueOptions).toEqual([
      ['--output-error', 'bogus', ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']],
    ])
    expect(
      parseCommand(specOf('tee'), ['--output-error=warn', '/f'], '/', 'tee').invalidValueOptions,
    ).toEqual([])
  })

  // Prefix matching is opt-in per (command, option), so a choices set that
  // is NOT in the table compares the whole word, which is argparse's own
  // rule for `choices`. CPython is the measured case: on 3.11.15
  // `--check-hash-based-pycs a` and `al` are both refused where gnulib would
  // have resolved them to `always`.
  it('takes no prefix for a choices set outside the table', () => {
    const parsed = parseCommand(
      specOf('python3'),
      ['--check-hash-based-pycs=a', '-c', 'x'],
      '/',
      'python3',
    )
    expect(parsed.flags['--check-hash-based-pycs']).toBe('a')
    expect(parsed.invalidValueOptions).toEqual([
      ['--check-hash-based-pycs', 'a', ['always', 'default', 'never']],
    ])
    const exact = parseCommand(
      specOf('python3'),
      ['--check-hash-based-pycs=always', '-c', 'x'],
      '/',
      'python3',
    )
    expect(exact.flags['--check-hash-based-pycs']).toBe('always')
    expect(exact.invalidValueOptions).toEqual([])
  })

  // The empty word has no ambiguity wording to reach outside the table:
  // nothing is an exact match, so it is invalid like any other non-candidate.
  it('reports the empty word invalid for a choices set outside the table', () => {
    const parsed = parseCommand(
      specOf('python3'),
      ['--check-hash-based-pycs=', '-c', 'x'],
      '/',
      'python3',
    )
    expect(parsed.invalidValueOptions).toEqual([
      ['--check-hash-based-pycs', '', ['always', 'default', 'never']],
    ])
    expect(parsed.ambiguousValueOptions).toEqual([])
  })

  // A mount author's own command is not a GNU program, so its choices are
  // argparse's: `--mode=rem` is refused rather than resolved to `remove`.
  // Nothing the author can write opts a custom spec into the table, which
  // names three builtin Argument OBJECTS and is tested by identity. Mirrors
  // test_checks.py.
  it.each(['--mode', 'mode'])('never lets a custom argument %s inherit a word choice', (name) => {
    const spec = new CommandSpec({
      arguments: [new Argument(name, { choices: ['read', 'remove'] })],
    })
    const parsed = parseCommand(spec, name.startsWith('-') ? [name, 'rem'] : ['rem'], '/', 'mycmd')
    expect(name.startsWith('-') ? parsed.flags[name] : parsed.texts()[0]).toBe('rem')
    expect(parsed.invalidValueOptions).toEqual([[name, 'rem', ['read', 'remove']]])
    // Even naming it after a real word-choice option changes nothing.
    const named = new CommandSpec({
      arguments: [new Argument('--to', { choices: ['none', 'si'] })],
    })
    expect(parseCommand(named, ['--to=s'], '/', 'mycmd').invalidValueOptions).toEqual([
      ['--to', 's', ['none', 'si']],
    ])
  })

  // A mount may register a command under a builtin's own name, so the name is
  // not the identity. A custom `tee` that reproduces GNU tee's
  // `--output-error` field for field still compares the whole word: the
  // option it declares is its own object, not the one the builtin spec holds.
  // Mirrors test_checks.py.
  it('does not let a command that borrows a builtin name borrow a word choice', () => {
    const lookalike = new Argument('--output-error', {
      nargs: '?',
      attachedOnly: true,
      choices: ['warn', 'warn-nopipe', 'exit', 'exit-nopipe'],
    })
    const builtin = specOf('tee').arguments.find((o) => o.names.includes('--output-error'))
    expect(lookalike).toEqual(builtin)
    expect(lookalike).not.toBe(builtin)
    const parsed = parseCommand(
      new CommandSpec({ arguments: [lookalike] }),
      ['--output-error=exit-n'],
      '/',
      'tee',
    )
    expect(parsed.flags['--output-error']).toBe('exit-n')
    expect(parsed.invalidValueOptions).toEqual([
      ['--output-error', 'exit-n', ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']],
    ])
  })

  // The registry never hands the parser the spec the builtin declared: it
  // appends --help/--version and parses the COPY (commands/registry.ts), so
  // `spec === BUILTIN_SPECS[name]` is false for every builtin by the time a
  // line is read. Identity of the Argument survives that copy, which is the
  // whole reason the table names options rather than specs -- keying on the
  // spec would disable word choices everywhere while every unit test that
  // passes specOf(name) straight in kept passing. Mirrors test_checks.py.
  it('keeps the word choice through the copy the registry parses', () => {
    const tee = specOf('tee')
    const registered = helpSpec(tee)
    expect(registered).not.toBe(tee)
    const parsed = parseCommand(registered, ['--output-error=exit-n'], '/', 'tee')
    expect(parsed.flags['--output-error']).toBe('exit-nopipe')
    expect(parsed.invalidValueOptions).toEqual([])
  })

  // A spec built to look exactly like tee's compiles to tables of its own,
  // in both languages, and the word-choice decision is read off the spec,
  // so the twin never inherits it and the real tee never loses it.
  // Mirrors test_checks.py.
  it('gives a structural twin of a builtin spec no word choice', () => {
    const tee = specOf('tee')
    // Declared the long way round, exactly as builtin_specs/text_proc.ts
    // declares it, so the twin is equal field for field and shares not one
    // Argument object with the builtin.
    const twin = new CommandSpec({
      arguments: [
        new Argument(['-a', '--append'], { action: 'store_true' }),
        new Argument(['-i', '--ignore-interrupts'], { action: 'store_true' }),
        new Argument('-p', { action: 'store_true' }),
        new Argument('--output-error', {
          nargs: '?',
          attachedOnly: true,
          choices: ['warn', 'warn-nopipe', 'exit', 'exit-nopipe'],
        }),
        new Argument('paths', { metavar: '', type: 'path', nargs: '*' }),
      ],
    })
    expect(twin).toEqual(tee)
    expect(twin).not.toBe(tee)
    expect(parseCommand(twin, ['--output-error=exit-n'], '/', 'tee').invalidValueOptions).toEqual([
      ['--output-error', 'exit-n', ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']],
    ])
    expect(parseCommand(tee, ['--output-error=exit-n'], '/', 'tee').flags['--output-error']).toBe(
      'exit-nopipe',
    )
  })

  // An installed CLI's node is outside the table for the same reason, so `gh
  // issue list --state=o` is refused where GNU would resolve it. The CLI's
  // group level already enforces its choices exactly (walk's finishNode), so
  // a leaf that prefix-matched would make one Argument.choices mean two things
  // inside one tree. unknownIsOperand says nothing about this: it governs the
  // dash word, not the value. Mirrors test_checks.py.
  it('compares the whole choice word for a CLI node', () => {
    const options = [new Argument('--state', { choices: ['open', 'closed', 'all'] })]
    const spec = new CommandSpec({ arguments: options })
    const parsed = parseCommand(spec, ['--state=o'], '/', 'gh', undefined, true)
    expect(parsed.flags['--state']).toBe('o')
    expect(parsed.invalidValueOptions).toEqual([['--state', 'o', ['open', 'closed', 'all']]])
    const exact = parseCommand(spec, ['--state=open'], '/', 'gh', undefined, true)
    expect(exact.flags['--state']).toBe('open')
    expect(exact.invalidValueOptions).toEqual([])
    // The same spec parsed without the flag answers identically, which is the
    // point: the choice rule is the table's, not the call's.
    const strict = parseCommand(spec, ['--state=o'], '/', 'gh')
    expect(strict.invalidValueOptions).toEqual([['--state', 'o', ['open', 'closed', 'all']]])
  })

  it('exempts the bare optional-value form', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error', '/f'], '/', 'tee')
    expect(parsed.flags['--output-error']).toBe(true)
    expect(parsed.invalidValueOptions).toEqual([])
  })

  it('checks every value of a multiple flag', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('-m', { action: 'append', choices: ['x', 'y'] })],
    })
    const parsed = parseCommand(spec, ['-m', 'x', '-m', 'z'], '/')
    expect(parsed.invalidValueOptions).toEqual([['-m', 'z', ['x', 'y']]])
  })

  // `tee --output-error` is one of the spec-declared choices sets that
  // GNU really matches as word choices, so the parser resolves a prefix and
  // rewrites the bag to the canonical word. Measured on coreutils 9.7:
  // `tee --output-error=exit-n` exits 0 (exit-nopipe) and `=w` is
  // `ambiguous argument 'w'`.
  it('resolves an unambiguous prefix to the canonical word', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error=warn-', '/f'], '/', 'tee')
    expect(parsed.flags['--output-error']).toBe('warn-nopipe')
    expect(parsed.invalidValueOptions).toEqual([])
    expect(parsed.ambiguousValueOptions).toEqual([])
  })

  it('leaves an exact word alone rather than reading it as a prefix', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error=warn', '/f'], '/', 'tee')
    expect(parsed.flags['--output-error']).toBe('warn')
    expect(parsed.invalidValueOptions).toEqual([])
  })

  // The second table, so the rule is the option's and not one command's:
  // measured on 9.7, `numfmt --to=s` is `si` and `--to=ie` is ambiguous
  // between `iec` and `iec-i`.
  it('resolves the other word-choice table own prefixes', () => {
    const parsed = parseCommand(specOf('numfmt'), ['--to=s', '1'], '/', 'numfmt')
    expect(parsed.flags['--to']).toBe('si')
    expect(parsed.ambiguousValueOptions).toEqual([])
    const ambiguous = parseCommand(specOf('numfmt'), ['--to=ie', '1'], '/', 'numfmt')
    expect(ambiguous.optionErrorKinds).toEqual(['ambiguous_value'])
    expect(ambiguous.ambiguousValueOptions).toEqual([
      ['--to', 'ie', ['none', 'si', 'iec', 'iec-i']],
    ])
  })

  it('puts an ambiguous prefix in its own list and on the tape', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error=w', '/f'], '/', 'tee')
    expect(parsed.optionErrorKinds).toEqual(['ambiguous_value'])
    expect(parsed.ambiguousValueOptions).toEqual([
      ['--output-error', 'w', ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']],
    ])
    expect(parsed.invalidValueOptions).toEqual([])
    // The value the line typed stays in the bag: nothing resolved it, and
    // the renderer names the word as typed.
    expect(parsed.flags['--output-error']).toBe('w')
  })

  it('reports the empty value as ambiguous, not invalid', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error=', '/f'], '/', 'tee')
    expect(parsed.ambiguousValueOptions).toEqual([
      ['--output-error', '', ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']],
    ])
  })

  it('matches prefixes case-sensitively', () => {
    const parsed = parseCommand(specOf('tee'), ['--output-error=W', '/f'], '/', 'tee')
    expect(parsed.invalidValueOptions).toEqual([
      ['--output-error', 'W', ['warn', 'warn-nopipe', 'exit', 'exit-nopipe']],
    ])
  })

  it('resolves every occurrence of a word-choice flag as it is read', () => {
    // Each occurrence goes through the table as it is scanned, so the one the
    // bag drops is still refused and the one it keeps is still rewritten to
    // its candidate.
    const parsed = parseCommand(specOf('numfmt'), ['--to=ie', '--to=s', '1'], '/', 'numfmt')
    expect(parsed.flags['--to']).toBe('si')
    expect(parsed.ambiguousValueOptions).toEqual([['--to', 'ie', ['none', 'si', 'iec', 'iec-i']]])
  })

  it('checks every occurrence of a scalar flag', () => {
    // GNU refuses the argument as it is scanned (`numfmt --to=bogus
    // --to=si` is refused for bogus), so the value the bag dropped is
    // checked too, in line order.
    const parsed = parseCommand(specOf('numfmt'), ['--to=bogus', '--to=si', '1'], '/')
    expect(parsed.flags['--to']).toBe('si')
    expect(parsed.invalidValueOptions).toEqual([['--to', 'bogus', ['none', 'si', 'iec', 'iec-i']]])
    expect(
      parseCommand(specOf('numfmt'), ['--to=si', '--to=si', '1'], '/').invalidValueOptions,
    ).toEqual([])
  })

  it('reports the first refused value on the line first', () => {
    // GNU stops at the first bad argument it reads, whatever its option
    // and whatever check refuses it, so the kinds tape carries each
    // refusal's tag in scan order for the reporter to follow.
    const spec = new CommandSpec({
      arguments: [
        new Argument('-n', { type: 'int' }),
        new Argument('--mode', { choices: ['a', 'b'] }),
      ],
    })
    const parsed = parseCommand(spec, ['--mode', 'bad', '-n', 'abc'], '/')
    expect(parsed.optionErrorKinds).toEqual(['value', 'int'])
    expect(parsed.invalidValueOptions).toEqual([['--mode', 'bad', ['a', 'b']]])
    expect(parsed.invalidIntOptions).toEqual([['-n', 'abc']])
    const both = parseCommand(specOf('numfmt'), ['--from=bad1', '--to=bad2', '1'], '/')
    expect(both.optionErrorKinds).toEqual(['value', 'value'])
    expect(both.invalidValueOptions.map(([dest]) => dest)).toEqual(['--from', '--to'])
  })

  it('counts what the tape read before each refusal', () => {
    // GNU's getopt loop takes every option before the word it refuses, so a
    // program checking its own options in order reads that many first.
    const spec = specOf('sort')
    const parsed = parseCommand(spec, ['--sort=bogus', '-n', '-S'], '/', 'sort')
    expect(parsed.refusedAt).toEqual([2])
    expect(parsed.optionErrorKinds).toEqual(['needs_value'])
    expect(parseCommand(spec, ['-n', '--sort=x'], '/', 'sort').refusedAt).toEqual([])
    expect(parseCommand(spec, ['--nope', '-n'], '/', 'sort').refusedAt).toEqual([0])
    // The letters of a cluster before the one refused are read first.
    for (const argv of [['-cCx'], ['-cCS']]) {
      const cluster = parseCommand(spec, argv, '/', 'sort')
      expect(cluster.refusedAt).toEqual([2])
      expect(flagOccurrences(cluster.flags)).toEqual([
        ['-c', true],
        ['-C', true],
      ])
    }
    const choices = new CommandSpec({
      arguments: [new Argument('-n'), new Argument('--mode', { choices: ['a', 'b'] })],
    })
    expect(parseCommand(choices, ['-n', '1', '--mode=c', '-n', '2'], '/').refusedAt).toEqual([1])
    // One entry per refusal, each where the tape stood when it was made:
    // du's loop goes on past each one.
    const du = parseCommand(
      specOf('du'),
      ['--nope', '-d', 'x', '--bogus', '-s', '--max'],
      '/',
      'du',
    )
    expect(du.optionErrorKinds).toEqual(['invalid', 'invalid', 'needs_value'])
    expect(du.refusedAt).toEqual([0, 1, 2])
  })

  it('int checks cover every occurrence of a scalar flag', () => {
    const spec = new CommandSpec({ arguments: [new Argument('-n', { type: 'int' })] })
    const parsed = parseCommand(spec, ['-n', 'abc', '-n', '3'], '/')
    expect(parsed.flags['-n']).toBe('3')
    expect(parsed.invalidIntOptions).toEqual([['-n', 'abc']])
  })
})

describe('int-typed values', () => {
  it.each(['--port', 'port'])('reports a non-integer value for %s, never throws', (name) => {
    const spec = new CommandSpec({ arguments: [new Argument(name, { type: 'int' })] })
    const prefix = name.startsWith('-') ? [name] : ['--']
    const parsed = parseCommand(spec, [...prefix, 'abc'], '/')
    expect(parsed.invalidIntOptions).toEqual([[name, 'abc']])
    const ok = parseCommand(spec, [...prefix, '-42'], '/')
    expect(ok.invalidIntOptions).toEqual([])
    expect(name.startsWith('-') ? ok.flags[name] : ok.texts()[0]).toBe('-42')
  })

  it('checks every value of a multiple flag', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--id', { action: 'append', type: 'int' })],
    })
    const parsed = parseCommand(spec, ['--id', '1', '--id', 'x'], '/')
    expect(parsed.invalidIntOptions).toEqual([['--id', 'x']])
  })
})

describe('float-typed values', () => {
  it.each(['--ratio', 'ratio'])(
    'reports non-numbers and accepts the portable core for %s',
    (name) => {
      const spec = new CommandSpec({
        arguments: [new Argument(name, { type: 'float', nargs: name === 'ratio' ? '+' : null })],
      })
      const prefix = name.startsWith('-') ? [name] : ['--']
      expect(parseCommand(spec, [...prefix, '5x'], '/').invalidFloatOptions).toEqual([[name, '5x']])
      for (const good of ['2.5', '-3', '.5', '1e3', '+0.25']) {
        const ok = parseCommand(spec, [...prefix, good], '/')
        expect(ok.invalidFloatOptions).toEqual([])
        expect(name.startsWith('-') ? ok.flags[name] : ok.texts()[0]).toBe(good)
      }
      for (const bad of ['inf', 'nan', '1_000', '.']) {
        expect(parseCommand(spec, [...prefix, bad], '/').invalidFloatOptions).toEqual([[name, bad]])
      }
      if (name === 'ratio')
        expect(parseCommand(spec, ['0.5', 'bad', '2'], '/').invalidFloatOptions).toEqual([
          [name, 'bad'],
        ])
    },
  )
})
