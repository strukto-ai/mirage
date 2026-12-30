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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { command } from '../../../commands/registry.ts'
import { SPECS } from '../../../commands/spec/index.ts'
import { FlagView, flagBag, flagOccurrences } from '../../../commands/spec/flag_view.ts'
import { Argument, CommandSpec, type FlagValue } from '../../../commands/spec/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../workspace/workspace.ts'
import { parseFlags } from './flags.ts'
import { readAlike, respelled } from './grammar.ts'

const ENC = new TextEncoder()
const switches = (...names: string[]): Argument[] =>
  names.map((name) => new Argument(name, { action: 'store_true' }))
const FILES = new Argument('paths', { type: 'path', nargs: '*' })
const PATTERN = new Argument('pattern', { nargs: '?' })
const GREP = new CommandSpec({ arguments: [...switches('-i', '-n', '-r'), PATTERN, FILES] })
// -x is a switch to the builtin and takes a value here.
const OTHER_GREP = new CommandSpec({
  arguments: [new Argument('-e'), new Argument('-x'), PATTERN, FILES],
})
const CAT = new CommandSpec({ arguments: [...switches('-n'), FILES] })
const STAT = new CommandSpec({ arguments: [new Argument('-c'), FILES] })
// -c names a file here, and a text to the builtin.
const OTHER_STAT = new CommandSpec({ arguments: [new Argument('-c', { type: 'path' }), FILES] })
const LS = new CommandSpec({ arguments: [...switches('-a', '-l', '-R', '-t'), FILES] })

type Call = [string, Record<string, FlagValue>, string[], string[]]

const given = (flags: Record<string, FlagValue>): Record<string, FlagValue> =>
  Object.fromEntries(Object.entries(flags).filter(([, value]) => Boolean(value)))

const listing = (path: string, flags: Record<string, FlagValue>): string => {
  if (/\/[ab]$/.test(path)) return `${path}\n`
  return flags.R === true ? `${path}:\na\nb\n` : 'a\nb\n'
}

describe('a mount with its own command', () => {
  let ws: Workspace
  let calls: Call[]

  const own = (
    name: string,
    spec: CommandSpec,
    prints: (path: string, flags: Record<string, FlagValue>) => string,
    filetype: string | null = null,
  ): ReturnType<typeof command> =>
    command({
      name,
      filetype,
      vfs: 'ram',
      spec,
      fn: (_client, paths, texts, ctx) => {
        const flags = given(ctx.flags)
        calls.push([name, flags, texts, paths.map((path) => path.virtual)])
        const out = paths.map((path) => prints(path.virtual, flags)).join('')
        return [ENC.encode(out), new IOResult()]
      },
    })

  beforeEach(async () => {
    calls = []
    ws = new Workspace({
      '/ram': [new RAMVFS(), MountMode.WRITE],
      '/own': [new RAMVFS(), MountMode.WRITE],
      '/own/in': [new RAMVFS(), MountMode.WRITE],
      '/other': [new RAMVFS(), MountMode.WRITE],
      '/last': [new RAMVFS(), MountMode.WRITE],
    })
    const seeded = await ws.shell(
      "printf 'one\\nNEEDLE own\\n' | tee /own/a /own/b /other/a > /ram/a;" +
        " printf 'needle in\\n' > /own/in/c",
    )
    expect(seeded.exitCode).toBe(0)
    ws.mount('/own/').registerCommands([
      ...own('grep', GREP, (path) => `${path}:own\n`),
      ...own('cat', CAT, () => 'x\ny\n'),
      ...own('stat', STAT, (path) => `own ${path}\n`),
      ...own('ls', LS, listing),
    ])
    ws.mount('/other/').registerCommands([
      ...own('grep', OTHER_GREP, (path) => `${path}:other\n`),
      ...own('stat', OTHER_STAT, (path) => `${path}:other\n`),
    ])
  })

  afterEach(() => ws.close())

  it.each<[string, string, string, Call[]]>([
    [
      'own first',
      'grep -in needle /own/a /ram/a',
      '/own/a:own\n/ram/a:2:NEEDLE own\n',
      [['grep', { i: true, n: true }, ['needle'], ['/own/a']]],
    ],
    [
      'own last',
      'grep -i needle /ram/a /own/a /own/b',
      '/ram/a:NEEDLE own\n/own/a:own\n/own/b:own\n',
      [
        ['grep', { i: true }, ['needle'], ['/own/a']],
        ['grep', { i: true }, ['needle'], ['/own/b']],
      ],
    ],
    [
      'numbered once',
      'cat -n /own/a /ram/a',
      '     1\tx\n     2\ty\n     3\tone\n     4\tNEEDLE own\n',
      [['cat', {}, [], ['/own/a']]],
    ],
    ['joined', 'cat /ram/a /own/a', 'one\nNEEDLE own\nx\ny\n', [['cat', {}, [], ['/own/a']]]],
    [
      'own value',
      'stat -c %n /own/a /ram/a',
      'own /own/a\n/ram/a\n',
      [['stat', { c: '%n' }, [], ['/own/a']]],
    ],
    ['names first', 'ls /ram /own/a', '/own/a\n\n/ram:\na\n', [['ls', {}, [], ['/own/a']]]],
    ['headed', 'ls /ram /own', '/own:\na\nb\n\n/ram:\na\n', [['ls', {}, [], ['/own']]]],
    [
      'names together',
      'ls /own/b /ram/a /own/a',
      '/own/a\n/own/b\n/ram/a\n',
      [['ls', {}, [], ['/own/a', '/own/b']]],
    ],
  ])('runs for its part of a line over mounts: %s', async (_name, line, printed, expected) => {
    const result = await ws.shell(line)
    expect([result.stdoutText, result.exitCode]).toEqual([printed, 0])
    expect(calls).toEqual(expected)
  })

  it.each<[string, string, string, Call[]]>([
    [
      'search',
      'grep -r needle /own',
      '/own:own\n/own/in/c:needle in\n',
      [['grep', { r: true }, ['needle'], ['/own']]],
    ],
    [
      'typed spelling',
      'cd /; grep -r needle own',
      '/own:own\nown/in/c:needle in\n',
      [['grep', { r: true }, ['needle'], ['/own']]],
    ],
    ['listing', 'ls -R /own', '/own:\na\nb\n\n/own/in:\nc\n', [['ls', { R: true }, [], ['/own']]]],
    [
      'ordered listing',
      'ls -tR /own',
      '/own:\na\nb\n\n/own/in:\nc\n',
      [['ls', { R: true, t: true }, [], ['/own']]],
    ],
    [
      'bare listing',
      'cd /own; ls -R',
      '/own:\na\nb\n\n./in:\nc\n',
      [['ls', { R: true }, [], ['/own']]],
    ],
    [
      'bare search',
      'cd /own; grep -r needle',
      'in/c:needle in\n',
      [['grep', { r: true }, ['needle'], []]],
    ],
    [
      'through a link',
      'ln -s /own /ram/l; grep -r needle /ram/l',
      '/own:own\n/ram/l/in/c:needle in\n',
      [['grep', { r: true }, ['needle'], ['/own']]],
    ],
  ])('goes on into the mounts below: %s', async (_name, line, printed, expected) => {
    const result = await ws.shell(line)
    expect([result.stdoutText, result.exitCode]).toEqual([printed, 0])
    expect(calls).toEqual(expected)
  })

  it.each<[string, string, string[]]>([
    ['every folder', 'grep -r needle /top', ['.dot/in', 'skip/in']],
    ['not one left out', 'grep -r --exclude-dir=skip needle /top', ['.dot/in']],
    ['not a dot folder', 'rg needle /top', ['skip/in']],
    ['a dot folder asked for', 'rg --hidden needle /top', ['.dot/in', 'skip/in']],
  ])('goes on through the folders it enters: %s', async (_name, line, found) => {
    const top = new Workspace(
      Object.fromEntries(
        ['/top', '/top/skip/in', '/top/.dot/in'].map((root) => [
          root,
          [new RAMVFS(), MountMode.WRITE] as const,
        ]),
      ),
    )
    try {
      await top.shell('echo needle | tee /top/a /top/.dot/in/c > /top/skip/in/c')
      const specs = {
        grep: [...switches('-r'), new Argument('--exclude-dir')],
        rg: switches('--hidden'),
      }
      top
        .mount('/top/')
        .registerCommands(
          Object.entries(specs).flatMap(([name, options]) =>
            own(
              name,
              new CommandSpec({ arguments: [...options, PATTERN, FILES] }),
              (path) => `${path}:own\n`,
            ),
          ),
        )
      const result = await top.shell(line)
      expect([result.stdoutText, result.stderrText, result.exitCode]).toEqual([
        '/top:own\n' + found.map((root) => `/top/${root}/c:needle\n`).join(''),
        '',
        0,
      ])
      expect(calls.map(([, , , paths]) => paths)).toEqual([['/top']])
    } finally {
      await top.close()
    }
  })

  it('refuses an option it lacks in its own words', async () => {
    const alone = await ws.shell('grep -c needle /own/a')
    expect(alone.exitCode).not.toBe(0)
    for (const line of ['grep -c needle /own/a /ram/a', 'grep -c needle /ram/a /own/a']) {
      const result = await ws.shell(line)
      expect([result.stdoutText, result.stderrText, result.exitCode]).toEqual([
        '',
        alone.stderrText,
        alone.exitCode,
      ])
    }
    expect(calls).toEqual([])
  })

  it.each([
    ['a value, own last', 'grep -e needle -x /ram/a /other/a'],
    ['a value, own first', 'grep -e needle -x /other/a /ram/a'],
    ['one order over all', 'ls -t /own /ram'],
    ['a text or a path', 'stat -c secret /ram/a /other/a'],
  ])('runs nothing on a line the mounts read apart: %s', async (_name, line) => {
    const result = await ws.shell(line)
    expect([result.stdoutText, result.exitCode]).toEqual(['', 2])
    expect(calls).toEqual([])
  })

  it.each(['grep', 'rg'])('keeps pattern file contents with the builtin %s', async (name) => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('-e', { action: 'append' }),
        new Argument('-f', { type: 'path', action: 'append' }),
        FILES,
      ],
    })
    ws.mount('/own/in/').registerCommands(own(name, spec, (path) => `${path}:own\n`))
    await ws.shell('echo NEEDLE > /own/in/rules')
    const line = `${name} -e absent -f /own/in/rules -e missing`
    const result = await ws.shell(`${line} /ram/a /own/in/c`)
    expect([result.stdoutText, result.exitCode]).toEqual(['/ram/a:NEEDLE own\n/own/in/c:own\n', 0])
    expect(calls).toHaveLength(1)
    const flags = new FlagView(calls[0]?.[1], spec)
    expect(flags.asList('e')).toEqual(['absent', 'missing'])
    expect(flags.asPaths('f')).toEqual([PathSpec.fromStrPath('/own/in/rules', 'rules')])
  })

  it.each([
    ['grep', '-f -', 'f'],
    ['grep', '-f - -f -', 'f'],
    ['rg', '-f -', 'f'],
    ['grep', '--exclude-from - -e NEEDLE', 'exclude_from'],
  ])('each handler can read the stdin patterns for %s %s', async (name, options, key) => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('-f', { type: 'path', action: 'append' }),
        new Argument('--exclude-from', { type: 'path', action: 'append' }),
        new Argument('-e', { action: 'append' }),
        FILES,
      ],
    })
    const inputs: [string | undefined, PathSpec[], Uint8Array][] = []
    const handler = command({
      name,
      vfs: 'ram',
      spec,
      fn: async (_client, paths, _texts, ctx) => {
        const data = await materialize(ctx.stdin)
        inputs.push([paths[0]?.virtual, new FlagView(ctx.flags, spec).asPaths(key), data.slice()])
        data.fill(0)
        return [new Uint8Array(), new IOResult()]
      },
    })
    await ws.shell('echo needle > /last/a')
    for (const prefix of ['/own/in/', '/last/']) ws.mount(prefix).registerCommands(handler)
    const result = await ws.shell(
      `printf 'NEEDLE\\nmissing\\n' | ${name} ${options} /own/in/c /ram/a /last/a`,
    )
    expect([result.stdoutText, result.stderrText, result.exitCode]).toEqual([
      '/ram/a:NEEDLE own\n',
      '',
      0,
    ])
    const dash = options
      .split(' ')
      .filter((arg) => arg === '-')
      .map(() => PathSpec.fromStrPath('-', undefined, key === 'exclude_from' ? '/' : undefined))
    expect(inputs).toEqual(
      ['/own/in/c', '/last/a'].map((path) => [path, dash, ENC.encode('NEEDLE\nmissing\n')]),
    )
  })

  it('never turns the globs of an exclusion file into paths', async () => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('--exclude-from', { type: 'path', action: 'append' }),
        PATTERN,
        FILES,
      ],
    })
    ws.mount('/own/in/').registerCommands(own('grep', spec, (path) => `${path}:own\n`))
    await ws.shell("printf 'b\\n*.bak\\n' > /own/in/rules")
    const result = await ws.shell('grep --exclude-from /own/in/rules NEEDLE /own/in/c /ram/a')
    expect([result.stdoutText, result.exitCode]).toEqual(['/own/in/c:own\n/ram/a:NEEDLE own\n', 0])
    expect(calls).toHaveLength(1)
    const flags = new FlagView(calls[0]?.[1], spec)
    expect(flags.asPaths('exclude_from')).toEqual([PathSpec.fromStrPath('/own/in/rules', 'rules')])
  })

  it('runs a command that is not joined as it did', async () => {
    ws.mount('/own/').registerCommands([
      ...own('find', CAT, (path) => `${path}:own\n`),
      ...own('mkdir', CAT, (path) => `${path}:own\n`),
    ])
    const result = await ws.shell('find /ram /own -name a; mkdir -p /ram/q /own/q')
    expect([result.stderrText, result.exitCode]).toEqual(['', 0])
    expect(calls.map(([name, , , paths]) => [name, paths])).toEqual([
      ['find', ['/own']],
      ['mkdir', ['/own/q']],
    ])
  })

  it('does not search a hidden mount below', async () => {
    ws.createSession('s', { profile: { paths: { hide: ['/own/in'] } } })
    const result = await ws.shell('grep -r needle /own; ls -R /own', { sessionId: 's' })
    expect([result.stdoutText, result.stderrText]).toEqual(['/own:own\n/own:\na\nb\n', ''])
  })

  it('is a missing path where it is hidden', async () => {
    ws.createSession('s', { profile: { paths: { hide: ['/own'] } } })
    const result = await ws.shell('ls -R /ram /own', { sessionId: 's' })
    expect([result.stdoutText, result.stderrText]).toEqual([
      '/ram:\na\n',
      "ls: cannot access '/own': No such file or directory\n",
    ])
    expect(calls).toEqual([])
  })

  it.each([
    ['last', 'cat /own/a /ram/a', 'x\ny\n'],
    ['first', 'cat /ram/a /own/a', 'x\ny\n'],
    ['of a search', 'grep needle /own/a /ram/a', '/own/a:own\n'],
  ])('takes a hidden path beside it as a missing one: %s', async (_name, line, printed) => {
    ws.createSession('s', { profile: { paths: { hide: ['/ram'] } } })
    const result = await ws.shell(line, { sessionId: 's' })
    expect([result.stdoutText, result.stderrText]).toEqual([
      printed,
      `${line.split(' ')[0] ?? ''}: /ram/a: No such file or directory\n`,
    ])
    expect(calls.map(([, , , paths]) => paths)).toEqual([['/own/a']])
  })

  it.each<[string, string, string, number, Call[]]>([
    [
      'stat -c %n /own/a /own/b',
      'own /own/a\n',
      "stat: cannot statx '/own/b'",
      1,
      [['stat', { c: '%n' }, [], ['/own/a']]],
    ],
    ['ls /own/a /own/b', '/own/a\n', "ls: cannot access '/own/b'", 2, [['ls', {}, [], ['/own/a']]]],
    ['stat -c %n /own/b', '', "stat: cannot statx '/own/b'", 1, []],
    ['ls /own/b', '', "ls: cannot access '/own/b'", 2, []],
    ['ls -t /own/a /own/b', '', "ls: cannot access '/own/b'", 2, []],
    ['cat /own/b /own/b', '', 'cat: /own/b', 1, []],
  ])(
    'dispatches hidden operands separately on the same mount: %s',
    async (line, printed, error, status, expected) => {
      ws.createSession('s', { profile: { paths: { hide: ['/own/b'] } } })
      const result = await ws.shell(line, { sessionId: 's' })
      expect(result.stdoutText).toBe(printed)
      expect(result.stderrText).toBe(
        `${error}: No such file or directory\n`.repeat(line.split('/own/b').length - 1),
      )
      expect(result.exitCode).toBe(status)
      expect(calls).toEqual(expected)
    },
  )

  it('is not spoken for by a handler for one file type', () => {
    const log = (): ReturnType<typeof command> => own('cat', CAT, () => 'log\n', '.log')
    ws.mount('/own/').registerCommands(log())
    expect(ws.mount('/own/').ownGrammar('cat')).not.toBeNull()
    ws.mount('/ram/').registerCommands(log())
    expect(ws.mount('/ram/').ownGrammar('cat')).toBeNull()
    expect(ws.mount('/ram/').ownGrammar('no-such-builtin')).toBeNull()
  })
})

describe('respelled', () => {
  it.each(['-', './-', '/-'])('does not turn %s from text into an admitted path', (word) => {
    const parts = ['grep', '-f', word, PathSpec.fromStrPath('/ram/a')]
    const parsed = parseFlags(parts.slice(1), SPECS.grep ?? null, 'grep', '/')
    expect(readAlike('grep', parts, parsed, [], '/')).toBe(false)
  })

  it.each<
    [string, CommandSpec, Record<string, FlagValue>, string[], Record<string, FlagValue> | null]
  >([
    ['renamed', GREP, { ignore_case: true }, ['ignore_case'], { i: true }],
    ['off', GREP, { ignore_case: false }, [], {}],
    ['untyped and undeclared', GREP, { with_filename: true }, [], {}],
    ['typed and undeclared', GREP, { with_filename: true }, ['with_filename'], null],
    ['takes a value', OTHER_GREP, { line_regexp: true }, ['line_regexp'], null],
    [
      'value',
      new CommandSpec({ arguments: [new Argument('-m', { type: 'int' }), PATTERN, FILES] }),
      { max_count: '3' },
      ['max_count'],
      { m: '3' },
    ],
  ])('%s', (_name, spec, flags, typed, expected) => {
    const bag = flagBag(flags)
    for (const name of typed) flagOccurrences(bag).push([name, flags[name] as string | boolean])
    const path = PathSpec.fromStrPath('/own/a')
    const said = respelled('grep', spec, bag, ['needle'], [path], '/')
    expect(said === null ? null : given(said.flagKwargs)).toEqual(expected)
    if (said !== null) expect([said.texts, said.paths]).toEqual([['needle'], [path]])
  })

  it('reads as the line does on the mount alone', () => {
    const parts = ['-in', 'needle', PathSpec.fromStrPath('/own/a')]
    const shared = parseFlags(parts, SPECS.grep ?? null, 'grep', '/')
    const own = parseFlags(parts, GREP, 'grep', '/')
    const said = respelled('grep', GREP, shared.flagKwargs, shared.texts, shared.paths, '/')
    expect(said?.flagKwargs).toEqual(own.flagKwargs)
  })

  it('keeps interleaved occurrences and path spellings', () => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('-e', { action: 'append' }),
        new Argument('-f', { type: 'path', action: 'append' }),
        FILES,
      ],
    })
    const rules = PathSpec.fromStrPath('/own/rules')
    const extra = PathSpec.fromStrPath('/own/extra')
    const parts = ['-e', 'one', '-f', rules, '-e', 'two', '-f', extra]
    const shared = parseFlags(parts, SPECS.grep ?? null, 'grep', '/')
    const alone = parseFlags(parts, spec, 'grep', '/')
    const said = respelled('grep', spec, shared.flagKwargs, [], [], '/')
    expect(flagOccurrences(said?.flagKwargs ?? {})).toEqual(flagOccurrences(alone.flagKwargs))
    const paths = new FlagView(said?.flagKwargs, spec).asPaths('f')
    expect(paths).toHaveLength(2)
    expect(paths[0]).toBe(rules)
    expect(paths[1]).toBe(extra)
  })
})
