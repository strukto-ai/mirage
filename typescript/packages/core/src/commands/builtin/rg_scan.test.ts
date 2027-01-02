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

import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { expect, describe, it } from 'vitest'
import { read } from '../../core/ram/fs/read.ts'
import { eacces, enoent } from '../../errors/fs.ts'
import { materialize } from '../../io/types.ts'
import { YIELD_CALLS } from '../../io/yield_budget.ts'
import { decodeText } from '../../shell/bytes.ts'
import { ramPath } from '../../test-utils.ts'
import { ContentType, FileStat, FileType, PathSpec } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { Context } from '../types.ts'
import { specOf } from '../spec/builtins.ts'
import { FlagView } from '../spec/flag_view.ts'
import type { FlagValue } from '../spec/types.ts'
import { parseFlags, rgGeneric, walkFilter } from './generic/rg.ts'
import { IgnoreRules, Verdict, type IgnoreSources } from './rg_glob.ts'
import {
  loopErrorLine,
  onOtherMount,
  openErrorLine,
  osErrorText,
  rootStack,
  walkErrorLine,
  walkHaystacks,
  type IgnoreReader,
  type WalkFilter,
} from './rg_scan.ts'

type RgCase = [
  name: string,
  operand: string,
  pattern: string,
  flags: Context['flags'],
  lines: string[],
  exitCode?: number,
]
type Files = Record<string, string | { hex: string }>
interface Scenario {
  files: Files
  directories?: Record<string, string[]>
  stats?: Record<string, { name: string; size?: number }>
  cases: RgCase[]
}

const scenarios = JSON.parse(
  readFileSync(
    new URL('../../../../../../integ/fixtures/commands/rg.json', import.meta.url),
    'utf8',
  ),
) as Scenario[]

async function scan(
  scenario: Omit<Scenario, 'cases'>,
  operand: string,
  pattern: string,
  flags: Context['flags'],
  missingAtRead?: string,
) {
  const ram = new RAMVFS()
  for (const [name, content] of Object.entries(scenario.files)) {
    await ram.mkdir(ramPath(posix.dirname(name)), true)
    const bytes =
      typeof content === 'string'
        ? new TextEncoder().encode(content)
        : Buffer.from(content.hex, 'hex')
    await ram.write(ramPath(name), bytes)
  }
  const result = await rgGeneric(
    [ramPath(operand)],
    [pattern],
    { flags, stdin: null, cwd: PathSpec.fromStrPath('/') },
    async (p) => {
      if (!scenario.stats) return ram.stat(p)
      const row = scenario.stats[p.virtual]
      if (!row) throw enoent(p)
      return new FileStat({
        ...row,
        type: scenario.directories?.[p.virtual] ? FileType.DIRECTORY : FileType.FILE,
        content: row.size !== undefined ? ContentType.TEXT : null,
      })
    },
    async (p) => {
      if (scenario.directories) {
        const children = scenario.directories[p.virtual]
        if (!children) throw new Error(`Not a directory: ${p.virtual}`)
        return [...children]
      }
      const dir = p.pattern ? p.dir : p
      return (await ram.readdir(p)).map((entry) => posix.join(dir.virtual, entry.name))
    },
    async function* (p) {
      if (p.virtual === missingAtRead) throw enoent(p)
      yield await read(ram.client, p)
    },
  )
  if (result === null) throw new Error('rg returned no result')
  const [stdout, io] = result
  return { stdout: decodeText(await materialize(stdout)), io }
}

function walkOf(flags: Record<string, FlagValue> = {}): WalkFilter {
  return walkFilter(parseFlags(new FlagView(flags, specOf('rg'))))
}

// Which walked files rg searches: a dot file only on request or when a glob
// or type keeps it, a negated glob outranking a type, nothing past
// --max-filesize, a binary extension as any file, and nothing its mount's
// exclude names. Mirrors test_rg_scan.py's TestWalkFilter.
describe('WalkFilter', () => {
  it('leaves a dot file out unless asked for it', () => {
    expect(walkOf().admitsFile('.hidden', '.hidden', null)).toBe(false)
    expect(walkOf({ hidden: true }).admitsFile('.hidden', '.hidden', null)).toBe(true)
  })

  it('keeps a file by its type or glob, a hidden one too', () => {
    expect(walkOf({ type: ['py'] }).admitsFile('file.py', 'file.py', null)).toBe(true)
    expect(walkOf({ type: ['py'] }).admitsFile('file.txt', 'file.txt', null)).toBe(false)
    expect(walkOf({ glob: ['*.py'] }).admitsFile('file.py', 'file.py', null)).toBe(true)
    expect(walkOf({ glob: ['*.py'] }).admitsFile('file.txt', 'file.txt', null)).toBe(false)
    expect(walkOf({ type: ['txt'] }).admitsFile('.hid.txt', '.hid.txt', null)).toBe(true)
    expect(walkOf({ glob: ['*.txt'] }).admitsFile('.hid.txt', '.hid.txt', null)).toBe(true)
  })

  it('lets a negated glob outrank a type', () => {
    const walk = walkOf({ type: ['py'], glob: ['!b.py'] })
    expect([walk.admitsFile('b.py', 'b.py', null), walk.admitsFile('a.py', 'a.py', null)]).toEqual([
      false,
      true,
    ])
  })

  it('drops a file past --max-filesize', () => {
    const walk = walkOf({ max_filesize: '10' })
    const small = new FileStat({ name: 'a', size: 10, type: FileType.FILE })
    const big = new FileStat({ name: 'b', size: 11, type: FileType.FILE })
    expect([walk.admitsFile('a', 'a', small), walk.admitsFile('b', 'b', big)]).toEqual([
      true,
      false,
    ])
  })

  // ripgrep tells a binary file by its bytes, never by its name.
  it('walks a binary extension as any file', () => {
    expect(walkOf().admitsFile('m.gguf', 'm.gguf', null)).toBe(true)
    expect(walkOf({ text: true, no_text: true }).admitsFile('m.gguf', 'm.gguf', null)).toBe(true)
  })

  it('leaves out a file its mount excludes', () => {
    const walk = walkFilter(
      parseFlags(new FlagView({}, specOf('rg'))),
      undefined,
      undefined,
      (path) => path.endsWith('.gguf'),
    )
    expect(walk.admitsFile('m.gguf', 'm.gguf', null, undefined, '/m.gguf')).toBe(false)
    expect(walk.mayAdmit('m.gguf', 'm.gguf', false, '/m.gguf')).toBe(false)
    expect(walk.admitsFile('a.txt', 'a.txt', null, undefined, '/a.txt')).toBe(true)
    expect(walk.mayAdmit('models', 'models', true, '/models.gguf')).toBe(true)
  })

  it('may admit all but what no other rule keeps', () => {
    expect(walkOf({ glob: ['!build/'] }).mayAdmit('build', 'build', true)).toBe(false)
    expect(walkOf({ glob: ['*.py'] }).mayAdmit('src', 'src', true)).toBe(true)
    expect(walkOf({ type: ['py'] }).mayAdmit('a.txt', 'a.txt', false)).toBe(false)
    expect(walkOf({ type: ['py'], glob: ['*.txt'] }).mayAdmit('a.txt', 'a.txt', false)).toBe(true)
    expect(walkOf({ type: ['py'], glob: ['!b.py'] }).mayAdmit('b.py', 'b.py', false)).toBe(false)
    expect(walkOf().mayAdmit('.env', '.env', false)).toBe(true)
    expect(walkOf().admitsFile('.env', '.env', null)).toBe(false)
    expect(walkOf().mayAdmit('m.gguf', 'm.gguf', false)).toBe(true)
    const ignoring = walkFilter(
      parseFlags(new FlagView({}, specOf('rg'))),
      undefined,
      new IgnoreRules(['*.log']),
    )
    expect(ignoring.mayAdmit('a.log', 'a.log', false)).toBe(true)
    expect(ignoring.admitsFile('a.log', 'a.log', null)).toBe(false)
  })
})

for (const scenario of scenarios) {
  it.each(scenario.cases)('%s: %s', async (_name, operand, pattern, flags, lines, exitCode) => {
    const { stdout, io } = await scan(scenario, operand, pattern, flags)
    expect(stdout).toBe(lines.map((line) => line + '\n').join(''))
    expect(await io.stderrStr()).toBe('')
    if (exitCode !== undefined) expect(io.exitCode).toBe(exitCode)
  })
}

it('names a walked path that disappears before its read', async () => {
  const scenario = scenarios.find((s) => s.directories?.['/db'])
  if (!scenario) throw new Error('missing /db walk fixture')
  const { stdout, io } = await scan(scenario, '/db', 'Graph', {}, '/db/b.txt')
  expect(stdout).toBe('/db/a.txt:Graph\n/db/a.txt:Graph again\n')
  expect(await io.stderrStr()).toBe('rg: /db/b.txt: No such file or directory (os error 2)\n')
})

describe('ripgrep error lines', () => {
  it('numbers what the vocabulary names', () => {
    // Rust's io::Error display: the strerror, then Linux's errno. A failure
    // the vocabulary cannot number keeps its own words.
    expect(osErrorText(enoent('x'))).toBe('No such file or directory (os error 2)')
    expect(osErrorText(new Error('Server disconnected'))).toBe('Server disconnected')
  })

  it("takes ripgrep's two shapes", () => {
    // ripgrep 14.1.1: the walker names the path twice, the searcher once.
    expect(walkErrorLine('nope', enoent('nope'))).toBe(
      'rg: nope: IO error for operation on nope: No such file or directory (os error 2)',
    )
    expect(openErrorLine('locked', eacces('locked'))).toBe(
      'rg: locked: Permission denied (os error 13)',
    )
  })
})

describe('rg -L walk lines', () => {
  it('names the link, then the ancestor it leads to', () => {
    // ripgrep 14.1.1's ignore crate, for a link -L follows back up the walk.
    expect(loopErrorLine('s/sub/up', 's')).toBe(
      'rg: File system loop found: s/sub/up points to an ancestor s',
    )
  })

  it.each([
    ['/data/s', false],
    ['/data/m', true],
    ['/ro/sub', true],
  ])('keeps --one-file-system on the operand mount: %s crosses %s', (path, crosses) => {
    // A directory crosses by being a mount root, a link by leading onto
    // another mount: both are a different mount root than the operand's.
    const roots: Record<string, string> = { '/data/m': '/data/m/', '/ro/sub': '/ro/' }
    expect(onOtherMount((p) => roots[p] ?? '/data/', '/data/', path)).toBe(crosses)
  })
})

// Files by path on a mount at /db, and the ignore files a walk that began at
// `start` (the operand of the walk a run carries on) reads there.
class Tree implements IgnoreReader {
  readonly listed: string[] = []

  constructor(
    readonly files: Record<string, string>,
    readonly start?: string,
  ) {}

  scopeRoot(): string {
    return '/db'
  }

  walkRoot(path: string): string {
    return this.start ?? path
  }

  read(path: string): Promise<Uint8Array | null> {
    const body = this.files[path]
    return Promise.resolve(body === undefined ? null : new TextEncoder().encode(body))
  }

  names(dir: string): Promise<ReadonlySet<string>> {
    this.listed.push(dir)
    const below = Object.keys(this.files).filter((path) => path.startsWith(`${dir}/`))
    return Promise.resolve(
      new Set(below.map((path) => path.slice(dir.length + 1).split('/')[0] ?? '')),
    )
  }

  readonly readdir = async (path: string): Promise<string[]> =>
    [...(await this.names(path))].sort().map((name) => `${path}/${name}`)

  readonly stat = (path: string): Promise<FileStat> =>
    Promise.resolve(
      new FileStat({ name: path, type: path in this.files ? FileType.FILE : FileType.DIRECTORY }),
    )
}

function ignoreSources(flags: Record<string, FlagValue> = {}): IgnoreSources {
  return parseFlags(new FlagView(flags, specOf('rg'))).ignoreSources
}

const everything = walkFilter(parseFlags(new FlagView({}, specOf('rg'))))

describe('a walk another run carries on', () => {
  it.each<[string | undefined, Record<string, FlagValue>, string[]]>([
    [undefined, {}, ['n.txt', 'z.txt']],
    [undefined, { no_ignore_parent: true }, []],
    ['/db/team', {}, ['n.txt', 'z.txt']],
    ['/db/team', { no_ignore_parent: true }, ['z.txt']],
  ])('keeps the rules it came through: from %s with %o', async (start, flags, ignored) => {
    // A rule the walk came through matches by path and is no parent's.
    const tree = new Tree({ '/db/.ignore': 'n.txt\n', '/db/team/.ignore': '/old/z.txt\n' }, start)
    const stack = await rootStack('/db/team/old', ignoreSources(flags), tree)
    expect(
      ['n.txt', 'z.txt'].filter(
        (entry) => stack.verdict(`/db/team/old/${entry}`, false) === Verdict.IGNORE,
      ),
    ).toEqual(ignored)
  })

  it.each([undefined, '/db'])(
    'lists nothing above it with no ignore file on: %s',
    async (start) => {
      const tree = new Tree({ '/db/.ignore': '*\n' }, start)
      await rootStack('/db/team/old', ignoreSources({ no_ignore: true }), tree)
      expect(tree.listed).toEqual([])
    },
  )

  it.each([
    [
      undefined,
      ["rg: /db/.ignore: line 1: error parsing glob '[': unclosed character class; missing ']'"],
    ],
    ['/db', []],
  ])('reports a bad line above only where it starts: %s', async (start, warnings) => {
    const tree = new Tree({ '/db/.ignore': '[\n', '/db/team/a.txt': '' }, start)
    const said: string[] = []
    const found: string[] = []
    for await (const h of walkHaystacks(
      tree.readdir,
      tree.stat,
      '/db/team',
      '/db/team',
      '/',
      everything,
      false,
      said,
      null,
      null,
      false,
      false,
      { sources: ignoreSources(), reader: tree },
    ))
      found.push(h.virtual)
    expect([found, said]).toEqual([['/db/team/a.txt'], warnings])
  })
})

it('gives the loop a turn in a walk over many rows', async () => {
  const names = Array.from({ length: 2 * YIELD_CALLS }, (_, n) => [`/db/${String(n)}.txt`, ''])
  const tree = new Tree(Object.fromEntries(names) as Record<string, string>)
  let turns = 0
  setImmediate(() => (turns += 1))
  const found = new Set<string>()
  for await (const h of walkHaystacks(
    tree.readdir,
    tree.stat,
    '/db',
    '/db',
    '/',
    everything,
    false,
    null,
  ))
    found.add(h.virtual)
  expect([found.size, turns]).toEqual([2 * YIELD_CALLS, 1])
})

it('hands a whole directory over unless a rule drops it', async () => {
  const tree = new Tree({
    '/db/.ignore': 'skip/\n',
    '/db/keep/a.txt': '',
    '/db/skip/b.txt': '',
    '/db/split/c.txt': '',
  })
  const found: [string, FileType | null | undefined][] = []
  for await (const h of walkHaystacks(
    tree.readdir,
    tree.stat,
    '/db',
    'db',
    '/',
    everything,
    false,
    null,
    null,
    null,
    false,
    false,
    { sources: ignoreSources(), reader: tree },
    null,
    undefined,
    undefined,
    undefined,
    null,
    (path) => path !== '/db/split',
  ))
    found.push([h.shown, h.stat?.type])
  expect(found).toEqual([
    ['db/keep', FileType.DIRECTORY],
    ['db/split/c.txt', FileType.FILE],
  ])
  expect(tree.listed).not.toContain('/db/keep')
})
