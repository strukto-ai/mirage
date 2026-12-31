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
import { PathSpec } from '../../types.ts'
import { describe, expect, it } from 'vitest'
import { specOf } from './builtins.ts'
import { flagKwargName, OPERAND, REFUSED } from './constants.ts'
import { CommandSpec, Argument } from './types.ts'

import { flagBag, flagOccurrences, FlagView, specFlagNames, typedValues } from './flag_view.ts'
import { parseCommand, parseToKwargs } from './parser.ts'

// Mirrors python/tests/commands/spec/test_flag_view.py.

describe('FlagView', () => {
  it('copies the scan order independently', () => {
    const flags = { name: 'two' }
    flagOccurrences(flags).push(['name', 'one'], ['name', 'two'])
    const copied = flagBag(flags, { name: 'default', enabled: true })
    expect(copied).toEqual({ name: 'two', enabled: true })
    copied.name = 'three'
    flagOccurrences(copied).push(['name', 'three'])
    expect(flags.name).toBe('two')
    expect(new FlagView(flags).texts('name')).toEqual([
      ['name', 'one'],
      ['name', 'two'],
    ])
    expect(new FlagView(copied).places('name')).toEqual([0, 1, 2])
  })

  it('reads each flag shape at its declared type', () => {
    const path = PathSpec.fromStrPath('hidden/../file', undefined, '/repo')
    const fl = new FlagView({
      i: true,
      m: '5',
      type: 'py',
      e: ['a', 'b'],
      file: path,
      files: [path],
    })
    expect(fl.asBool('i')).toBe(true)
    expect(fl.asBool('v')).toBe(false)
    expect(fl.asInt('m')).toBe(5)
    expect(fl.asInt('A')).toBeUndefined()
    expect(fl.asStr('type')).toBe('py')
    expect(fl.asStr('glob')).toBeUndefined()
    expect(fl.asList('e')).toEqual(['a', 'b'])
    expect(fl.asList('f')).toEqual([])
    expect(fl.asPath('file')).toBe(path)
    expect(fl.asPaths('files')).toEqual([path])
    expect(fl.asStr('file')).toBeUndefined()
    expect(fl.asList('files')).toEqual([])
  })

  it('reads an integer value as its digits', () => {
    const fl = new FlagView({ n: 5, big: 9, switch: true })
    expect(fl.asText('n')).toBe('5')
    expect(fl.asText('switch')).toBeUndefined()
  })

  it('answers its fallback only for an absent flag', () => {
    const fl = new FlagView({ limit: 0, to: '', rate: 0, page: '0' })
    expect(fl.asInt('limit', 20)).toBe(0)
    expect(fl.asInt('page', 1)).toBe(0)
    expect(fl.asInt('count', 20)).toBe(20)
    expect(fl.asStr('to', 'none')).toBe('')
    expect(fl.asStr('from', 'none')).toBe('none')
    expect(fl.asFloat('rate', 0.5)).toBe(0)
    expect(fl.asFloat('threshold', 0.5)).toBe(0.5)
  })

  // Python's as_int calls int(), which raises on a partial or junk value.
  // parseInt would take the '5' out of '5x' and return NaN for 'abc', and
  // NaN is still a number, so a bad value would flow on undetected.
  it('rejects a value that is not wholly an integer', () => {
    expect(() => new FlagView({ m: '5x' }).asInt('m')).toThrow(/expects an integer/)
    expect(() => new FlagView({ m: 'abc' }).asInt('m')).toThrow(/expects an integer/)
    expect(() => new FlagView({ m: '' }).asInt('m')).toThrow(/expects an integer/)
    expect(() => new FlagView({ m: '1.5' }).asInt('m')).toThrow(/expects an integer/)
  })

  it('accepts the forms Python int() accepts', () => {
    expect(new FlagView({ m: ' 42 ' }).asInt('m')).toBe(42)
    expect(new FlagView({ m: '-7' }).asInt('m')).toBe(-7)
    expect(new FlagView({ m: '+7' }).asInt('m')).toBe(7)
    expect(new FlagView({ m: '1_0' }).asInt('m')).toBe(10)
  })

  it('rejects a value that is not wholly a number', () => {
    expect(() => new FlagView({ r: '5x' }).asFloat('r')).toThrow(/expects a number/)
    expect(() => new FlagView({ r: 'abc' }).asFloat('r')).toThrow(/expects a number/)
    expect(() => new FlagView({ r: '' }).asFloat('r')).toThrow(/expects a number/)
  })

  it('accepts the forms Python float() accepts', () => {
    expect(new FlagView({ r: '2.5' }).asFloat('r')).toBe(2.5)
    expect(new FlagView({ r: ' 1e3 ' }).asFloat('r')).toBe(1000)
    expect(new FlagView({ r: '-.5' }).asFloat('r')).toBe(-0.5)
    expect(new FlagView({ r: '1_000.5' }).asFloat('r')).toBe(1000.5)
    expect(new FlagView({ r: 3 }).asFloat('r')).toBe(3)
    expect(new FlagView({ append: true }).asFloat('append')).toBeUndefined()
    expect(new FlagView({}).asFloat('r')).toBeUndefined()
  })

  it('coerces a single string to a one-element list', () => {
    expect(new FlagView({ e: 'solo' }).asList('e')).toEqual(['solo'])
  })

  it('is lenient without a spec', () => {
    const fl = new FlagView({ anything: true })
    expect(fl.asBool('anything')).toBe(true)
    expect(fl.asBool('missing')).toBe(false)
  })

  // The whole point of passing a spec: a missing key is otherwise
  // indistinguishable from "flag not passed", so a typo reads as false.
  it('rejects names the spec does not declare', () => {
    const fl = new FlagView({ ignore_case: true }, specOf('grep'))
    expect(fl.asBool('ignore_case')).toBe(true)
    expect(() => fl.asBool('ignorecase')).toThrow(/ignorecase/)
    expect(() => fl.asInt('max_depth')).toThrow()
    expect(() => fl.asList('patterns')).toThrow()
  })

  it('exposes the raw value for callers that validate it themselves', () => {
    expect(new FlagView({ output_error: 'warn' }).raw('output_error')).toBe('warn')
    expect(new FlagView({}).raw('output_error')).toBeUndefined()
  })
})

describe('specFlagNames', () => {
  it('returns canonical names only, ambiguous spellings mapped', () => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('-l', { action: 'store_true' }),
        new Argument(['-m', '--max-count']),
        new Argument('--hidden', { action: 'store_true' }),
      ],
    })
    // One name per option: the long spelling wins when both exist, so a
    // stale short-name read throws instead of silently reading false.
    expect([...specFlagNames(spec)].sort()).toEqual(['args_l', 'hidden', 'max_count'])
  })
})

describe('flagKwargName', () => {
  it('strips dashes and matches the dispatcher spelling', () => {
    expect(flagKwargName('-i')).toBe('i')
    expect(flagKwargName('--max-count')).toBe('max_count')
    expect(flagKwargName('l')).toBe('args_l')
  })
})

describe('FlagView — count values', () => {
  it('reads a count int through asInt and asBool', () => {
    const fl = new FlagView({ verbose: 3 })
    expect(fl.asInt('verbose')).toBe(3)
    expect(fl.asBool('verbose')).toBe(true)
    expect(new FlagView({ verbose: 0 }).asBool('verbose')).toBe(false)
  })

  it('never reads a boolean as an int', () => {
    const fl = new FlagView({ append: true })
    expect(fl.asInt('append')).toBeUndefined()
    expect(fl.asBool('append')).toBe(true)
  })
})

describe('FlagView.typedOrder', () => {
  it('follows bag insertion order and drops absent names', () => {
    const fl = new FlagView({ exclude: ['a'], n: true, include: ['b'] })
    expect(fl.typedOrder('include', 'exclude')).toEqual(['exclude', 'include'])
    expect(fl.typedOrder('include')).toEqual(['include'])
    expect(fl.typedOrder('color')).toEqual([])
  })
})

function view(name: string, ...words: string[]): FlagView {
  return new FlagView(parseToKwargs(parseCommand(specOf(name), words, '/', name)), specOf(name))
}

function jqView(...words: string[]): FlagView {
  return new FlagView(parseToKwargs(parseCommand(specOf('jq'), words, '/', 'jq')), specOf('jq'))
}

describe('FlagView.texts', () => {
  it('reads an obsolete count where it was typed', () => {
    expect(view('tail', '+4').texts('lines')).toEqual([['lines', '+4']])
    expect(view('head', '-4', '-n', 'x').texts('lines')).toEqual([
      ['lines', '4'],
      ['lines', 'x'],
    ])
  })

  it('reads a digit cluster count where it was typed', () => {
    expect(view('grep', '-C', '1', '-i5', 'p').texts('context')).toEqual([
      ['context', '1'],
      ['context', '5'],
    ])
  })

  it('leaves out a switch that is off', () => {
    const fl = new FlagView({ verbose: false, quiet: true, bytes: '4' }, specOf('cmp'))
    expect(fl.texts('verbose', 'quiet', 'bytes')).toEqual([
      ['quiet', ''],
      ['bytes', '4'],
    ])
  })
})

describe('FlagView.occurrences', () => {
  it('reads the operands where they were typed', () => {
    const fl = jqView('-c', '.', '--args', 'a', '--jsonargs', '1')
    expect(fl.occurrences('args', 'jsonargs', OPERAND)).toEqual([
      [OPERAND, '.'],
      ['args', true],
      [OPERAND, 'a'],
      ['jsonargs', true],
      [OPERAND, '1'],
    ])
    expect(fl.occurrences(OPERAND)).toEqual([
      [OPERAND, '.'],
      [OPERAND, 'a'],
      [OPERAND, '1'],
    ])
  })

  it('reads the refusals where they were typed', () => {
    const fl = jqView('-n', '.', '--bogus', '--args', 'a')
    expect(fl.occurrences('args', OPERAND, REFUSED)).toEqual([
      [OPERAND, '.'],
      [REFUSED, '--bogus'],
      ['args', true],
      [OPERAND, 'a'],
    ])
    expect(fl.occurrences('args')).toEqual([['args', true]])
  })

  it('leaves the operands out unless asked', () => {
    expect(jqView('.', '--args', 'a', '-c').occurrences('compact_output', 'args')).toEqual([
      ['args', true],
      ['compact_output', true],
    ])
  })

  it('reads no operand from a record with no tape', () => {
    expect(new FlagView({ args: true }, specOf('jq')).occurrences('args', OPERAND)).toEqual([
      ['args', true],
    ])
  })
})

it('leaves an option typed with no word out of the typed values', () => {
  expect(
    typedValues([
      ['n', '5'],
      ['follow', true],
      ['v', 2],
      ['c', '+3'],
    ]),
  ).toEqual([
    ['n', '5'],
    ['v', '2'],
    ['c', '+3'],
  ])
})
