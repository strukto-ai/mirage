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
import { describe, expect, it, vi } from 'vitest'

import * as stream from '../../../rs/stream.ts'
import { yieldBytes } from '../../../io/stream.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { eisdir } from '../../../errors/fs.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../types.ts'
import type { FlagValue } from '../../spec/types.ts'
import { facts, sedGeneric } from './sed.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { Files } from '../../../workspace/files.ts'
import { parseFlags } from '../../../workspace/executor/command/flags.ts'
import { lineStream } from '../../../workspace/lookup/constants.ts'
import { FaultRAM } from '../../../test-utils.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

function noRead(p: PathSpec): AsyncIterable<Uint8Array> {
  throw new Error(`read ${p.virtual}`)
}

describe('sed usage reporting', () => {
  it('reports no input files for -i with no operands', async () => {
    const ctx = {
      stdin: null,
      flags: { in_place: true },
      cwd: PathSpec.fromStrPath('/'),
    } as Context
    const result = await sedGeneric([], ['s/a/b/'], ctx, noRead)
    if (result === null) throw new Error('sed returned nothing')
    if (result[0] !== null) await materialize(result[0])
    const io = result[1]
    expect(io.exitCode).toBe(4)
    expect(DEC.decode(await materialize(io.stderr))).toBe('sed: no input files\n')
  })
})

function writes(flags: Record<string, FlagValue>, texts: string[]): boolean {
  return facts(new FlagView(flags, specOf('sed')), texts).writes
}

describe('sed line writes', () => {
  it.each<[Record<string, FlagValue>, string[], boolean]>([
    [{}, ['p'], false],
    [{}, ['w /o'], true],
    [{}, ['s/a/b/w /dev/stdout'], true],
    [{ expression: ['w /o', 'k'] }, [], true],
    [{ expression: ['k', 'w /o'] }, [], false],
    [{ in_place: true }, ['p'], true],
    [{}, [], false],
  ])('%j %j writes: %s', (flags, texts, expected) => {
    expect(writes(flags, texts)).toBe(expected)
  })
})

describe('sed operands after a directory (GNU sed 4.9)', () => {
  async function run(
    script: string,
    flags: Context['flags'] = {},
  ): Promise<{ out: string; code: number; reads: string[] }> {
    const files = new Map([
      ['/f', ENC.encode('one\ntwo\nthree\n')],
      ['/g', ENC.encode('L1\nL2\n')],
    ])
    const reads: string[] = []
    const paths = ['/f', '/d', '/g'].map((p) => PathSpec.fromStrPath(p))
    const ctx = {
      stdin: null,
      flags: { quiet: true, ...flags },
      cwd: PathSpec.fromStrPath('/'),
    } as Context
    const result = await sedGeneric(paths, [script], ctx, async function* (p) {
      await Promise.resolve()
      reads.push(p.virtual)
      if (p.virtual === '/d') throw eisdir(p)
      yield* yieldBytes(files.get(p.virtual) ?? new Uint8Array())
    })
    if (result === null) throw new Error('sed returned nothing')
    const out = result[0] === null ? '' : DEC.decode(await materialize(result[0]))
    return { out, code: result[1].exitCode, reads }
  }

  // Under -s the lookahead stays in the file; without one nothing past the
  // directory is read either way.
  it.each([
    ['n;p', { separate: true }, 'two\n'],
    ['1,2p', {}, 'one\ntwo\n'],
    ['p', {}, 'one\ntwo\nthree\n'],
  ])('reads nothing past the directory for %s', async (script, flags, out) => {
    expect(await run(script, flags)).toEqual({ out, code: 4, reads: ['/f', '/d'] })
  })
})

it.each([
  ['w /saved', 0],
  ['w /saved\nq7', 7],
] as const)(
  'finalizes reached writes and status when %s output closes early',
  async (script, code) => {
    const files = new Map<string, Uint8Array>()
    const dispatch = async (
      op: string,
      path: PathSpec,
      args: readonly unknown[] = [],
    ): Promise<[unknown, IOResult]> => {
      const body = await materialize((args[0] ?? new Uint8Array()) as ByteSource)
      const kept =
        op === 'append' ? (files.get(path.virtual) ?? new Uint8Array()) : new Uint8Array()
      files.set(path.virtual, new Uint8Array([...kept, ...body]))
      return [null, new IOResult()]
    }
    const data = ENC.encode(Array.from({ length: 100000 }, (_, n) => `${String(n)}\n`).join(''))
    const ctx = {
      stdin: data,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    } as Context
    const result = await sedGeneric([], [script], ctx, noRead)
    if (result === null) throw new Error('no result')
    const output = result[0] as AsyncGenerator<Uint8Array, void>
    const first = await output.next()
    await output.return(undefined)
    const saved = DEC.decode(files.get('/saved'))
    expect(DEC.decode(first.value as Uint8Array).startsWith('0\n')).toBe(true)
    expect(DEC.decode(data).startsWith(saved)).toBe(true)
    expect(saved.length).toBeGreaterThanOrEqual((first.value as Uint8Array).byteLength)
    expect(saved.length).toBeLessThan(data.byteLength)
    expect(result[1].exitCode).toBe(code)
  },
)

it('shares bytes-valued stdin across repeated operands', async () => {
  const dash = new PathSpec({ virtual: '-', directory: '-', vfsPath: '-', rawPath: '-' })
  const ctx = { stdin: ENC.encode('x\n'), flags: {}, cwd: PathSpec.fromStrPath('/') } as Context
  const result = await sedGeneric([dash, dash], [''], ctx, noRead)
  if (result === null) throw new Error('no result')
  expect(DEC.decode(await materialize(result[0]))).toBe('x\n')
  expect(result[1].exitCode).toBe(0)
})

it('does not retain many empty scripts in the write cache', () => {
  const open = vi.spyOn(stream, 'openStreamSync')
  try {
    const scripts = Array<string>(5000).fill('')
    expect(writes({ expression: scripts }, [])).toBe(false)
    expect(writes({ expression: scripts }, [])).toBe(false)
    expect(open).toHaveBeenCalledTimes(2)
    expect(writes({ expression: ['# small cache test'] }, [])).toBe(false)
    expect(writes({ expression: ['# small cache test'] }, [])).toBe(false)
    expect(open).toHaveBeenCalledTimes(3)
  } finally {
    open.mockRestore()
  }
})

// Outputs from GNU sed 4.9 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_sed.py.
it.each([
  ["printf 'a\\n' > f; sed --expression=s/a/b/ f", 'b\n', '', 0],
  ["printf 'a\\n' > f; sed --expression s/a/b/ f", 'b\n', '', 0],
  ["printf 'a\\n' > f; sed --expr=s/a/b/ f", 'b\n', '', 0],
  ["printf 's/a/b/\\n' > s; printf 'a\\n' > f; sed --file=s f", 'b\n', '', 0],
  ["printf 's/a/b/\\n' > s; printf 'a\\n' > f; sed --file s f", 'b\n', '', 0],
  ["printf 's/a/b/\\n' > s; printf 'a\\n' > f; sed -f s -e 's/b/c/' f", 'c\n', '', 0],
  ["printf 'a\\n' > f; sed -n -e p -- f", 'a\n', '', 0],
  [
    "printf 'a\\n' > f; sed -f nope f; echo rc=$?",
    'rc=4\n',
    "sed: couldn't open file nope: No such file or directory\n",
    0,
  ],
  ["mkdir d; printf 'a\\n' > f; sed -f d f; echo rc=$?", 'a\nrc=0\n', '', 0],
  ["printf 'a\\n' > f; sed -i s/a/b/ f; cat f", 'b\n', '', 0],
  ["printf 'a\\n' > f; printf 'a\\n' > g; sed -i s/a/b/ f g; cat f g", 'b\nb\n', '', 0],
  ["printf 'a\\n' > f; sed -i.bak s/a/b/ f; cat f f.bak", 'b\na\n', '', 0],
  ["printf 'a\\n' > f; sed --in-place=.orig s/a/b/ f; cat f.orig", 'a\n', '', 0],
  [
    "printf 'a\\n' > f; sed -i s/a/b/ nope; echo rc=$?",
    'rc=2\n',
    "sed: can't read nope: No such file or directory\n",
    0,
  ],
  [
    'mkdir d; sed -i s/a/b/ d; echo rc=$?',
    'rc=4\n',
    "sed: couldn't edit d: not a regular file\n",
    0,
  ],
  ["printf 'a\\n' > f; sed -s -n '$=' f f", '1\n1\n', '', 0],
  [
    "printf 'a\\nb\\n' > f; sed -z s/a/x/ f | od -c | head -2",
    '0000000   x  \\n   b  \\n\n0000004\n',
    '',
    0,
  ],
  ["printf 'a\\n' > f; sed -E 's/(a)/[\\1]/' f", '[a]\n', '', 0],
  ["printf 'a\\n' > f; sed -r 's/(a)/[\\1]/' f", '[a]\n', '', 0],
  ["printf 'a\\n' > f; sed --regexp-extended 's/(a)/[\\1]/' f", '[a]\n', '', 0],
  ["printf 'a\\n' > f; sed --quiet p f", 'a\n', '', 0],
  ["printf 'a\\n' > f; sed --posix p f", 'a\na\n', '', 0],
  ["printf 'aaa\\n' > f; sed -l 2 l f", 'a\\\na\\\na$\naaa\n', '', 0],
  [
    "printf 'a\\n' > f; sed --debug p f | head -3",
    "SED PROGRAM:\n  p\nINPUT:   'f' line 1\n",
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; sed --sandbox 'w x' f; echo rc=$?",
    'rc=1\n',
    'sed: -e expression #1, char 1: e/r/w commands disabled in sandbox mode\n',
    0,
  ],
  ["printf 'a\\n' > f; sed --separate p f f", 'a\na\na\na\n', '', 0],
  [
    "printf 'a\\n' > f; sed --null-data p f | od -c | head -1",
    '0000000   a  \\n  \\0   a  \\n\n',
    '',
    0,
  ],
  ["printf 'a\\n' > f; sed -u p f", 'a\na\n', '', 0],
  [
    "printf 'a\\n' > f; sed 's/a/b' f; echo rc=$?",
    'rc=1\n',
    "sed: -e expression #1, char 5: unterminated `s' command\n",
    0,
  ],
  [
    "printf 'a\\n' > a; mkdir d; sed -i p d a; echo rc=$?; cat a",
    'rc=4\na\n',
    "sed: couldn't edit d: not a regular file\n",
    0,
  ],
  [
    "printf 'a\\n' > a; mkdir d; sed -i p a d; echo rc=$?; cat a",
    'rc=4\na\na\n',
    "sed: couldn't edit d: not a regular file\n",
    0,
  ],
  [
    "printf 'a\\n' > a; mkdir d; sed -n p d a; echo rc=$?",
    'rc=4\n',
    'sed: read error on d: Is a directory\n',
    0,
  ],
  [
    "printf 'a\\n' > a; ln -s a l; sed -i p l; echo rc=$?; ls -l l | cut -c1; cat a",
    'rc=0\n-\na\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > a; printf 'e\\nf\\n' > b; sed --posix -s N a b; echo --; sed --posix N a b; echo --; sed --posix -s 'N;P;D' a b",
    'a\nb\ne\nf\n--\na\nb\nc\ne\n--\na\nb\ne\n',
    '',
    0,
  ],
  ["seq 9 | sed 3q; seq 9 > a; sed -n '2{p;q}' a; sed 1Q5 a; echo $?", '1\n2\n3\n2\n5\n', '', 0],
])('answers %s as GNU sed does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

// Outputs from GNU sed 4.9 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_sed.py.
it.each([
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sed -i p f; echo rc=$?",
    'rc=2\n',
    "sed: can't read f: Permission denied\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; sed -n p f g; echo rc=$?",
    'rc=2\n',
    "sed: can't read f: Permission denied\nsed: can't read g: No such file or directory\n",
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; printf 'b\\n' > g; sed -n p f g; echo rc=$?",
    'b\nrc=2\n',
    "sed: can't read f: Permission denied\n",
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

describe('the stream a sed line runs as on its standard input', () => {
  it.each([
    [['s/1/x/']],
    [['-n', '-e', 'p', '-e', 's/a/b/']],
    [['-E', '-z', 's/(a)/\\1/']],
    [['--posix', '-s', '-l', '5', 'l']],
  ])('is what sed opens there: %j', async (words) => {
    // A loop's walker runs the stream the handler would open, read off the
    // same parse, so the two never drift apart.
    const env = { LC_ALL: 'C.UTF-8' }
    const open = vi.spyOn(stream, 'openStream')
    try {
      const parsed = parseFlags(words, specOf('sed'), 'sed', '/w', env)
      const ctx = {
        stdin: null,
        flags: parsed.flagKwargs,
        argv: words,
        env,
        cwd: PathSpec.fromStrPath('/w'),
      } as unknown as Context
      const result = await sedGeneric(parsed.paths, parsed.texts, ctx, noRead)
      if (result?.[0] != null) await materialize(result[0])
      const filter = lineStream('sed', words, '/w', env)
      expect(filter?.requests).toBe(true)
      expect(open.mock.calls.map(([kind, config]) => [kind, config])).toEqual([
        [filter?.kind, filter?.config],
      ])
    } finally {
      open.mockRestore()
    }
  })

  it.each([[['p', 'f']], [['-i', 'p']], [['-e', 'p', 'f']], [['-f', 's.sed']], [[]]])(
    'is none for a line that reads or edits a file: %j',
    (words) => {
      expect(lineStream('sed', words, '/', {})).toBeNull()
    },
  )
})
