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
import { materialize, type ByteSource, type IOResult } from '../../../io/types.ts'
import { FileStat, FileType, Limit, MountMode, PathSpec } from '../../../types.ts'
import type { Context } from '../../types.ts'
import { eacces, enoent } from '../../../errors/fs.ts'
import { OpenStream } from '../../../rs/stream.ts'
import { MachineVFS } from '../../../vfs/machine/machine.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { ScriptedMachine } from '../../../../tests/fixtures/machine.ts'
import { FakeFiles } from '../../../../tests/fixtures/machine_files.ts'
import { rgGeneric } from './rg.ts'
import { FaultRAM } from '../../../test-utils.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

it('leaves the machine above the search mount asleep', async () => {
  const files = new FakeFiles({ '/.gitignore': 'x.txt\n', '/.git/info/exclude': '' })
  const box = new ScriptedMachine('box', files.answer)
  const ws = new Workspace(
    { '/': new MachineVFS({ root: '/' }), '/workspace': new RAMVFS() },
    { mode: MountMode.WRITE, machines: { box }, env: { PATH: '/usr/bin' } },
  )
  try {
    expect((await ws.shell("printf 'foo\\n' > /workspace/x.txt")).exitCode).toBe(0)
    const before = box.execCalls
    const result = await ws.shell('rg foo', { cwd: '/workspace' })
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('x.txt:foo\n')
    expect(DEC.decode(result.stderr)).toBe('')
    expect(box.execCalls).toBe(before)
  } finally {
    await ws.close()
  }
})

it("keeps a nested mount run's operand ignores", async () => {
  const files = new FakeFiles({ '/.ignore': '*.txt\n' })
  const box = new ScriptedMachine('box', files.answer)
  const ws = new Workspace(
    {
      '/': new MachineVFS({ root: '/' }),
      '/workspace': new RAMVFS(),
      '/workspace/m': new RAMVFS(),
    },
    { mode: MountMode.WRITE, machines: { box }, env: { PATH: '/usr/bin' } },
  )
  try {
    const setup = await ws.shell(
      "printf '*.log\\n' > /workspace/.ignore && printf 'foo\\n' > /workspace/m/debug.log && printf 'foo\\n' > /workspace/m/a.txt",
    )
    expect(setup.exitCode).toBe(0)
    const before = box.execCalls
    const walked = await ws.shell('rg foo', { cwd: '/workspace' })
    expect(DEC.decode(walked.stdout)).toBe('m/a.txt:foo\n')
    expect(walked.exitCode).toBe(0)
    const typed = await ws.shell('rg foo m', { cwd: '/workspace' })
    expect(DEC.decode(typed.stdout).split('\n').filter(Boolean).sort()).toEqual([
      'm/a.txt:foo',
      'm/debug.log:foo',
    ])
    const both = await ws.shell('rg foo m .', { cwd: '/workspace' })
    expect(DEC.decode(both.stdout).split('\n').filter(Boolean).sort()).toEqual([
      './m/a.txt:foo',
      'm/a.txt:foo',
      'm/debug.log:foo',
    ])
    expect(box.execCalls).toBe(before)
  } finally {
    await ws.close()
  }
})

it('skips a mount .gitignore when the repository is above the mount', async () => {
  const files = new FakeFiles({ '/.git/info/exclude': '' })
  const box = new ScriptedMachine('box', files.answer)
  const ws = new Workspace(
    { '/': new MachineVFS({ root: '/' }), '/workspace': new RAMVFS() },
    { mode: MountMode.WRITE, machines: { box }, env: { PATH: '/usr/bin' } },
  )
  try {
    const setup = await ws.shell(
      "printf '*.log\\n' > /workspace/.gitignore && printf 'foo\\n' > /workspace/debug.log",
    )
    expect(setup.exitCode).toBe(0)
    const before = box.execCalls
    const result = await ws.shell('rg foo', { cwd: '/workspace' })
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('debug.log:foo\n')
    expect(DEC.decode(result.stderr)).toBe('')
    expect(box.execCalls).toBe(before)
  } finally {
    await ws.close()
  }
})

const FILES: Record<string, string> = {
  '/a.txt': 'hello\nworld\n',
  '/sub/nested.txt': 'nested\ncontent\n',
  '/oc/x.txt': 'b1\nb22\n',
  '/ovc/abc.txt': 'abc\n',
  '/ovc/def.txt': 'def\n',
}
const DIRS = new Set(['/sub', '/oc', '/ovc'])

function spec(path: string): PathSpec {
  return new PathSpec({ virtual: path, directory: path, resolved: true, vfsPath: path.slice(1) })
}

// How the classifier hands a typed `-` over: resolved under the cwd,
// spelled as typed.
function stdinOperand(raw = '-'): PathSpec {
  const virtual = raw === '/dev/stdin' ? '/dev/stdin' : '/-'
  return new PathSpec({
    virtual,
    directory: '/',
    resolved: true,
    vfsPath: virtual.slice(1),
    rawPath: raw,
  })
}

const stat = (p: PathSpec): Promise<FileStat> => {
  if (DIRS.has(p.virtual)) {
    return Promise.resolve(new FileStat({ name: p.virtual.slice(1), type: FileType.DIRECTORY }))
  }
  return FILES[p.virtual] === undefined
    ? Promise.reject(new Error(`ENOENT: ${p.virtual}`))
    : Promise.resolve(new FileStat({ name: p.virtual.slice(1), type: FileType.FILE }))
}

const readdir = (p: PathSpec): Promise<string[]> =>
  DIRS.has(p.virtual)
    ? Promise.resolve(Object.keys(FILES).filter((f) => f.startsWith(`${p.virtual}/`)))
    : Promise.reject(new Error(`ENOTDIR: ${p.virtual}`))

async function* stream(p: PathSpec): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  const content = FILES[p.virtual]
  if (content === undefined) throw new Error(`ENOENT: ${p.virtual}`)
  yield ENC.encode(content)
}

async function run(
  paths: PathSpec[],
  pattern: string,
  flags: Record<string, string | boolean | number | string[]>,
  stdin: ByteSource | null,
  read: (p: PathSpec) => AsyncIterable<Uint8Array> = stream,
): Promise<[string, number]> {
  const ctx = { stdin, flags, cwd: PathSpec.fromStrPath('/') } as unknown as Context
  const [out, io] = (await rgGeneric(paths, [pattern], ctx, stat, readdir, read)) as [
    ByteSource,
    IOResult,
  ]
  const text = DEC.decode(await materialize(out))
  return [text, io.exitCode]
}

// eslint-disable-next-line @typescript-eslint/require-await
async function* pipeThatGoesOn(first: string): AsyncIterable<Uint8Array> {
  yield ENC.encode(first)
  throw new Error('read past the answer')
}

describe('rgGeneric - operand', () => {
  it('reads stdin once when named twice', async () => {
    // Both operands read one cursor: the second finds it drained.
    const paths = [stdinOperand(), stdinOperand()]
    expect(await run(paths, 'b', {}, ENC.encode('b\n'))).toEqual(['<stdin>:b\n', 0])
    expect(await run(paths, 'z', { files_without_match: true }, ENC.encode('b\n'))).toEqual([
      '<stdin>\n<stdin>\n',
      0,
    ])
  })

  it('names stdin in a listing', async () => {
    const paths = [stdinOperand()]
    expect(await run(paths, 'b', { files_with_matches: true }, ENC.encode('b\n'))).toEqual([
      '<stdin>\n',
      0,
    ])
    expect(await run(paths, 'b', { files_without_match: true }, ENC.encode('b\n'))).toEqual(['', 1])
  })

  it('reads /dev/stdin under its own name', async () => {
    // ripgrep opens /dev/stdin as the path it is, so a label names it.
    const paths = [stdinOperand('/dev/stdin'), spec('/a.txt')]
    expect(await run(paths, 'world', {}, ENC.encode('world\n'))).toEqual([
      '/dev/stdin:world\n/a.txt:world\n',
      0,
    ])
  })
})

// A listing is settled by the first selected line and -m once its last
// selected line (and that line's trailing context) is out, so a source that
// goes on is never read past the answer: `-` is a typed stdin operand. A file
// is read a whole first buffer at a time, as ripgrep reads one, so the file
// row serves one before it goes on.
it.each([
  ['stdin', [], { files_without_match: true }, '', 1],
  ['stdin', ['-'], { files_with_matches: true }, '<stdin>\n', 0],
  ['stdin', ['-'], { files_without_match: true }, '', 1],
  ['stdin', ['-'], { max_count: '1', context: '1' }, 'a\nb\nc\n', 0],
  ['stdin', ['-'], { max_count: '1', type: ['py'] }, 'b\n', 0],
  ['stdin', ['-', '/a.txt'], { max_count: '1' }, '<stdin>:b\n', 0],
  ['stdin', [], { files_with_matches: true }, '<stdin>\n', 0],
  ['stdin', [], { max_count: '1', context: '1' }, 'a\nb\nc\n', 0],
  ['stdin', [], { max_count: '1', with_filename: true }, '<stdin>:b\n', 0],
  ['file', ['/a.txt'], { max_count: '1', with_filename: true }, '/a.txt:b\n', 0],
])('stops reading %s at the answer: %j %j', async (source, paths, flags, want, code) => {
  const operands = paths.map((p) => (p === '-' ? stdinOperand() : spec(p)))
  const pipe = pipeThatGoesOn('a\nb\nc\n' + (source === 'file' ? 'd\n'.repeat(32768) : ''))
  const result =
    source === 'stdin'
      ? await run(operands, 'b', flags, pipe)
      : await run(operands, 'b', flags, null, () => pipe)
  expect(result).toEqual([want, code])
})

// ripgrep 14.1.1's -o: a selected line with no match (an inverted selection)
// and a context line print whole, and -c counts matches. GNU grep -o prints
// nothing for the first two and counts lines.
describe('rgGeneric - only matching', () => {
  const specs = (paths: readonly string[]): PathSpec[] => paths.map(spec)

  it.each([
    [[], 'b1\nb22\n', '3\n'],
    [['/oc'], null, '/oc/x.txt:3\n'],
  ] as const)('-c counts matches, not lines, from %j', async (paths, stdin, want) => {
    const input = stdin === null ? null : ENC.encode(stdin)
    expect(await run(specs(paths), '[0-9]', { only_matching: true, count: true }, input)).toEqual([
      want,
      0,
    ])
  })

  it.each([
    [[], 'abc\n', '', 1],
    [['/ovc'], null, '/ovc/def.txt:0\n', 0],
  ] as const)(
    '-v -c lists an input that selected with no match, from %j',
    async (paths, stdin, want, code) => {
      const input = stdin === null ? null : ENC.encode(stdin)
      expect(
        await run(
          specs(paths),
          'abc',
          { only_matching: true, invert_match: true, count: true },
          input,
        ),
      ).toEqual([want, code])
    },
  )
})

// ripgrep 14.1.1 names a path it could not read the way the line spelled it:
// `cd /data && rg hit sub nope` reports `nope`, as it prints `sub/ok.txt:hit`.
describe('rgGeneric - unreadable paths are named as typed', () => {
  const files: Record<string, string> = { '/d/sub/locked.txt': 'hit\n', '/d/sub/ok.txt': 'hit\n' }
  const typed = (virtual: string, raw: string): PathSpec =>
    new PathSpec({
      virtual,
      directory: virtual,
      resolved: true,
      vfsPath: virtual.slice(1),
      rawPath: raw,
    })
  const statOf = (p: PathSpec): Promise<FileStat> => {
    if (p.virtual === '/d/sub') {
      return Promise.resolve(new FileStat({ name: 'sub', type: FileType.DIRECTORY }))
    }
    return files[p.virtual] === undefined
      ? Promise.reject(enoent(p.virtual))
      : Promise.resolve(new FileStat({ name: p.virtual.slice(1), type: FileType.FILE }))
  }
  const readdirOf = (p: PathSpec): Promise<string[]> =>
    p.virtual === '/d/sub' ? Promise.resolve(Object.keys(files)) : Promise.reject(enoent(p.virtual))
  async function* streamOf(p: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    if (p.virtual === '/d/sub/locked.txt') throw eacces(p.virtual)
    const content = files[p.virtual]
    if (content === undefined) throw enoent(p.virtual)
    yield ENC.encode(content)
  }
  async function runTyped(
    paths: PathSpec[],
    flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  ): Promise<[string, string, number]> {
    const ctx = { stdin: null, flags, cwd: PathSpec.fromStrPath('/d') } as unknown as Context
    const [out, io] = (await rgGeneric(paths, ['hit'], ctx, statOf, readdirOf, streamOf)) as [
      ByteSource,
      IOResult,
    ]
    return [
      DEC.decode(await materialize(out)),
      DEC.decode(await materialize(io.stderr)),
      io.exitCode,
    ]
  }
  it('names a walked file it could not read', async () => {
    expect(await runTyped([typed('/d/sub', 'sub')], {})).toEqual([
      'sub/ok.txt:hit\n',
      'rg: sub/locked.txt: Permission denied (os error 13)\n',
      2,
    ])
  })
})

describe('rgGeneric - an operand the walk refused', () => {
  function walkRefused(virtual: string, rawPath: string, walkError: 'ENOENT' | 'ELOOP'): PathSpec {
    return new PathSpec({
      virtual,
      directory: virtual,
      resolved: true,
      vfsPath: virtual.slice(1),
      rawPath,
      walkError,
    })
  }
  async function runAll(paths: PathSpec[]): Promise<[string, string, number]> {
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/sub'),
    } as unknown as Context
    const [out, io] = (await rgGeneric(paths, ['o'], ctx, stat, readdir, stream)) as [
      ByteSource,
      IOResult,
    ]
    return [
      DEC.decode(await materialize(out)),
      DEC.decode(await materialize(io.stderr)),
      io.exitCode,
    ]
  }

  it.each([
    [
      'the empty name',
      walkRefused('/sub', '', 'ENOENT'),
      'rg: : IO error for operation on : No such file or directory (os error 2)\n',
    ],
    [
      'a link loop',
      walkRefused('/lp1', 'lp1', 'ELOOP'),
      'rg: lp1: IO error for operation on lp1: Too many levels of symbolic links (os error 40)\n',
    ],
  ] as const)('refuses %s by name', async (_, operand, message) => {
    // ripgrep 14.1.1: `rg o ''` and `rg o lp1` (a loop) refuse the operand by
    // name with exit 2. The empty name's `virtual` is the cwd it joined onto,
    // which must not be walked. Beside another operand the parallel walker
    // names it once.
    expect(await runAll([operand])).toEqual(['', message, 2])
    expect(await runAll([spec('/a.txt'), operand])).toEqual([
      '/a.txt:hello\n/a.txt:world\n',
      message.replace(/IO error for operation on [^:]*: /, ''),
      2,
    ])
  })

  it('refuses a lone operand it may not read in the searcher voice', async () => {
    // ripgrep 14.1.1 opens a lone file operand after the stat said it is one,
    // so a file it may not read is `rg: locked.txt: Permission denied (os
    // error 13)`, exit 2, not the shared handler's exit 1.
    const ctx = { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') } as unknown as Context
    const typedLocked = new PathSpec({
      virtual: '/a.txt',
      directory: '/',
      resolved: true,
      vfsPath: 'a.txt',
      rawPath: 'locked.txt',
    })
    // eslint-disable-next-line require-yield
    async function* denied(): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      throw eacces('/a.txt')
    }
    const [out, io] = (await rgGeneric([typedLocked], ['o'], ctx, stat, readdir, denied)) as [
      ByteSource,
      IOResult,
    ]
    expect(DEC.decode(await materialize(out))).toBe('')
    expect(DEC.decode(await materialize(io.stderr))).toBe(
      'rg: locked.txt: Permission denied (os error 13)\n',
    )
    expect(io.exitCode).toBe(2)
  })
})

// Run `line` in /data, where s holds f, t holds g and a.txt says hello and
// world, beside a read-only /ro holding f, as ripgrep 14.1.1 was pinned.
async function walked(line: string): Promise<[string, string, number]> {
  const ro = new RAMVFS()
  const seed = new Workspace({ '/ro/': ro }, { mode: MountMode.WRITE })
  await seed.shell("printf 'ro\\n' > /ro/f")
  const ws = new Workspace(
    { '/data/': new RAMVFS(), '/ro/': [ro, MountMode.READ] },
    { mode: MountMode.WRITE },
  )
  try {
    await ws.shell(
      "cd /data && mkdir s t && printf 'hello\\nworld\\n' > a.txt && printf o > s/f && printf o > t/g",
    )
    const io = await ws.shell(`cd /data && ${line}`)
    const dec = new TextDecoder()
    return [dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]
  } finally {
    await ws.close()
    await seed.close()
  }
}

const AL = 'ln -s ../a.txt s/al && '
const dang = (p: string): string =>
  `rg: ${p}: IO error for operation on ${p}: No such file or directory (os error 2)\n`
const loop = (p: string): string =>
  `rg: ${p}: IO error for operation on ${p}: Too many levels of symbolic links (os error 40)\n`

describe('rg -L', () => {
  // A link the walk meets is skipped unless -L (the last of it and
  // --no-follow) says to follow it; one to a directory is descended under the
  // link's own name, onto any mount, unless --one-file-system keeps the walk
  // on the operand's.
  it.each([
    [AL + 'rg --sort path o s', 's/f:o\n', '', 0],
    [AL + 'rg --no-follow -L --sort path o s', 's/al:hello\ns/al:world\ns/f:o\n', '', 0],
    ['ln -s /ro s/rol && rg -L --sort path ro s', 's/rol/f:ro\n', '', 0],
    ['ln -s /ro s/rol && rg -L --one-file-system --files --sort path s', 's/f\n', '', 0],
    ['ln -s /ro/f s/rf && rg -L --one-file-system --files --sort path s', 's/f\ns/rf\n', '', 0],
  ])('%s', async (line, stdout, stderr, code) => {
    expect(await walked(line)).toEqual([stdout, stderr, code])
  })

  // The ignore crate follows a link before a filter sees its name, so a
  // dangling, looping or ancestor link is reported even hidden or
  // glob-excluded, each named as the walker spells it: `./x` under the
  // implicit cwd, whose matches print bare (ripgrep 14.1.1).
  it.each([
    [
      "ln -s nowhere s/.dang && rg -L -g '*.txt' o s",
      '',
      'rg: s/.dang: No such file or directory (os error 2)\n',
    ],
    [
      'ln -s lp2 s/lp1 && ln -s lp1 s/lp2 && rg -L --sort path o s',
      's/f:o\n',
      loop('s/lp1') + loop('s/lp2'),
    ],
    [
      'mkdir s/sub && ln -s .. s/sub/up && cd s && rg -L --files',
      'f\n',
      'rg: File system loop found: ./sub/up points to an ancestor ./\n',
    ],
  ])('reports what it cannot follow: %s', async (line, stdout, stderr) => {
    expect(await walked(line)).toEqual([stdout, stderr, 2])
  })

  it('keeps status 0 under -q past a dangling link', async () => {
    expect(await walked('ln -s nowhere s/dang && rg -L -q --sort path o s')).toEqual([
      '',
      dang('s/dang'),
      0,
    ])
  })
})

describe('rg walks under the ignore files of each directory', () => {
  it('reads .gitignore inside a repository, .ignore and .rgignore anywhere', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const lines = [
      'mkdir -p /w/a/env /w/a/b && cd /w && touch a/env/e.py a/b/x.py a/g.py a/i.py a/r.py a/k.log && ' +
        "printf 'env/\\n*.log\\n' > a/.gitignore && printf 'i.py\\n' > a/.ignore && " +
        "printf 'r.py\\n' > a/.rgignore && rg --files a | sort | tr '\\n' ' '",
      "cd /w && mkdir .git && rg --files a | sort | tr '\\n' ' '",
      "cd /w && rg --files --no-ignore-vcs a | sort | tr '\\n' ' '",
      "cd /w && rg --files -u a | sort | tr '\\n' ' '",
      "cd /w/a && rg --files | sort | tr '\\n' ' '",
    ]
    const out: string[] = []
    try {
      for (const line of lines) out.push(new TextDecoder().decode((await ws.shell(line)).stdout))
    } finally {
      await ws.close()
    }
    expect(out).toEqual([
      'a/b/x.py a/env/e.py a/g.py a/k.log ',
      'a/b/x.py a/g.py ',
      'a/b/x.py a/env/e.py a/g.py a/k.log ',
      'a/b/x.py a/env/e.py a/g.py a/i.py a/k.log a/r.py ',
      'b/x.py g.py ',
    ])
  })

  const lines = async (...input: string[]): Promise<[string, string, number][]> => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const dec = new TextDecoder()
    const out: [string, string, number][] = []
    try {
      for (const line of input) {
        const io = await ws.shell(line)
        out.push([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode])
      }
    } finally {
      await ws.close()
    }
    return out
  }

  it('keeps the rules around a bad ignore line', async () => {
    const bad = "error parsing glob '[': unclosed character class; missing ']'"
    const out = await lines(
      'mkdir -p /w/n/d && cd /w/n && echo t > b.txt && echo t > a.log && echo t > d/c.txt && ' +
        "printf '[\\n*.log\\n' > .ignore && printf '[1\\n[2\\n' > ig",
      'cd /w/n && rg --files --sort=path',
      'cd /w/n && rg -l zzz',
      'cd /w/n/d && rg --files',
      'cd /w/n && rg --files --sort=path --ignore-file ig d',
    )
    expect(out[1]).toEqual(['b.txt\nd/c.txt\nig\n', `rg: ./.ignore: line 1: ${bad}\n`, 0])
    expect(out[2]).toEqual(['', `rg: ./.ignore: line 1: ${bad}\n`, 1])
    expect(out[3]).toEqual(['c.txt\n', `rg: /w/n/.ignore: line 1: ${bad}\n`, 2])
    expect(out[4]).toEqual([
      'd/c.txt\n',
      "rg: ig: line 1: error parsing glob '[1': unclosed character class; missing ']'\n" +
        "ig: line 2: error parsing glob '[2': unclosed character class; missing ']'\n" +
        `rg: /w/n/.ignore: line 1: ${bad}\n`,
      2,
    ])
  })

  it('silences only the ignore files under --no-ignore-messages', async () => {
    const out = await lines(
      'mkdir -p /w/m/d && cd /w/m && echo t > d/c.txt && ' +
        "printf '[z-a]\\n' > .ignore && printf '[\\n' > d/.ignore",
      'cd /w/m && rg --files --no-ignore-messages --ignore-file nosuch',
      'cd /w/m/d && rg --files --no-ignore-messages',
    )
    expect(out[1]).toEqual(['d/c.txt\n', '', 0])
    expect(out[2]).toEqual([
      'c.txt\n',
      "rg: /w/m/.ignore: line 1: error parsing glob '[z-a]': invalid range; 'z' > 'a'\n",
      2,
    ])
  })

  it('keeps a repository above without its rules', async () => {
    const out = await lines(
      'mkdir -p /w/q/.git /w/q/sub && cd /w/q && touch sub/keep sub/drop sub/top && ' +
        'echo drop > sub/.gitignore && echo top > .gitignore',
      'cd /w/q/sub && rg --files --sort=path',
      'cd /w/q/sub && rg --files --sort=path --no-ignore-parent',
    )
    expect(out[1]?.[0]).toBe('keep\n')
    expect(out[2]?.[0]).toBe('keep\ntop\n')
  })

  it('matches ignore rules on the path it walked', async () => {
    const out = await lines(
      'mkdir -p /w/L/repo /w/L/other && touch /w/L/other/a.log /w/L/other/b.txt && ' +
        "printf '*.log\\n' > /w/L/repo/.ignore && ln -s ../other /w/L/repo/link",
      'cd /w/L/repo && rg -L --files',
    )
    expect(out[1]).toEqual(['link/b.txt\n', '', 0])
  })
})

describe('rg on a closed pipe', () => {
  // ripgrep 14.1.1: one thread reaches each operand in turn and stops at the
  // write a closed pipe refuses, the file it was writing counting for
  // nothing; a file whose output the pipe took counts, and its walk goes on.
  // The parallel walker looks every operand up first.
  it('stops at the write the pipe refuses', async () => {
    const gone = 'No such file or directory (os error 2)\n'
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const dec = new TextDecoder()
    const out: [string, string, number][] = []
    try {
      for (const line of [
        'seq 200000 > /big && echo hello > /a',
        "rg -j1 '^' /big /nosuch | head -n 1; echo ${PIPESTATUS[0]}",
        "rg -j1 '^' /nosuch /big | head -n 1; echo ${PIPESTATUS[0]}",
        "rg -j1 '^' /a /big | head -n 1; echo ${PIPESTATUS[0]}",
        "rg -j1 -c '^' /big /nosuch | head -n 1; echo ${PIPESTATUS[0]}",
        "rg '^' /big /nosuch | head -n 1; echo ${PIPESTATUS[0]}",
        "rg '^' /big | head -n 1; echo ${PIPESTATUS[0]}",
        "seq 200000 | rg '^' | head -n 1; echo ${PIPESTATUS[1]}",
      ]) {
        const io = await ws.shell(line)
        out.push([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode])
      }
    } finally {
      await ws.close()
    }
    expect(out.slice(1)).toEqual([
      ['/big:1\n1\n', '', 0],
      ['/big:1\n2\n', `rg: /nosuch: IO error for operation on /nosuch: ${gone}`, 0],
      ['/a:hello\n0\n', '', 0],
      ['/big:200000\n2\n', `rg: /nosuch: IO error for operation on /nosuch: ${gone}`, 0],
      ['/big:1\n2\n', `rg: /nosuch: ${gone}`, 0],
      ['1\n1\n', '', 0],
      ['1\n1\n', '', 0],
    ])
  })
})

describe('rg feeds its stream', () => {
  it.each(['rg needle /data/f', 'cat /data/f | rg needle'])(
    'in its own blocks: %s',
    async (line) => {
      // rg cuts what it reads into its stream's 64 KiB blocks itself, a
      // yield between them, so a RAM file or a pipe reaches it in the
      // producer's chunks rather than the 16 KiB pieces a scan reads.
      // Mirrors test_rg.py.
      const fed: number[] = []
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested stream
      const feed = OpenStream.prototype.feed
      const spy = vi.spyOn(OpenStream.prototype, 'feed').mockImplementation(function (
        this: OpenStream,
        chunk: Uint8Array,
      ) {
        fed.push(chunk.byteLength)
        return feed.call(this, chunk)
      })
      const ram = new RAMVFS()
      ram.store.files.set(
        '/f',
        new TextEncoder().encode(('x'.repeat(99) + '\n').repeat(3000) + 'needle\n'),
      )
      const ws = new Workspace({ '/data/': ram }, { mode: MountMode.WRITE })
      try {
        const result = await ws.shell(line)
        expect(new TextDecoder().decode(result.stdout)).toBe('needle\n')
        expect(Math.max(...fed)).toBe(64 * 1024)
      } finally {
        spy.mockRestore()
        await ws.close()
      }
    },
  )
})

const NEWLINE_REFUSED =
  'rg: the literal "\\n" is not allowed in a regex\n\n' +
  'Consider enabling multiline mode with the --multiline flag (or -U for short).\n' +
  'When multiline mode is enabled, new line characters can be matched.\n'

// Outputs from ripgrep 14.1.1 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_rg.py.
it.each([
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg foo d",
    'd/a.txt:foo\nd/a.txt:bar foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -i foo d",
    'd/a.txt:foo\nd/a.txt:bar foo\nd/s/b.py:Foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -S Foo d",
    'd/s/b.py:Foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -c foo d",
    'd/a.txt:2\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -l foo d",
    'd/a.txt\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg --files d",
    'd/a.txt\nd/s/b.py\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -t py -i foo d",
    'd/s/b.py:Foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -T py foo d",
    'd/a.txt:foo\nd/a.txt:bar foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -g '*.txt' foo d",
    'd/a.txt:foo\nd/a.txt:bar foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg -o 'o+' d/a.txt",
    'oo\noo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -n --column foo d/a.txt",
    '1:1:foo\n2:5:bar foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg --vimgrep foo d/a.txt",
    'd/a.txt:1:1:foo\nd/a.txt:2:5:bar foo\n',
    '',
    0,
  ],
  ["mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -r X foo d/a.txt", 'X\nbar X\n', '', 0],
  ["mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -w bar d/a.txt", 'bar foo\n', '', 0],
  ["mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -x foo d/a.txt", 'foo\n', '', 0],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -v foo d/a.txt; echo rc=$?",
    'rc=1\n',
    '',
    0,
  ],
  ["mkdir -p d/s; printf 'a\\nfoo\\nb\\n' > d/a.txt; rg -C1 foo d/a.txt", 'a\nfoo\nb\n', '', 0],
  [
    "mkdir -p d/s; printf 'a\\nfoo\\nb\\n' > d/a.txt; rg -A1 -B1 --no-line-number foo d/a.txt",
    'a\nfoo\nb\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg --json foo d/a.txt | head -c 80; echo",
    '{"type":"begin","data":{"path":{"text":"d/a.txt"}}}\n{"type":"match","data":{"pat\n',
    '',
    0,
  ],
  ["mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -m1 foo d/a.txt", 'foo\n', '', 0],
  ["mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -F 'r f' d/a.txt", 'bar foo\n', '', 0],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -e foo -e bar d/a.txt",
    'foo\nbar foo\n',
    '',
    0,
  ],
  ["mkdir -p d/s; printf 'foo\\n' > d/a.txt; rg nope d/a.txt; echo rc=$?", 'rc=1\n', '', 0],
  [
    'rg foo nope; echo rc=$?',
    'rc=2\n',
    'rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\n' > d/a.txt; rg '(' d; echo rc=$?",
    'rc=2\n',
    'rg: regex parse error:\n    (?:()\n    ^\nerror: unclosed group\n',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\n' > d/a.txt; rg --bogus foo d; echo rc=$?",
    'rc=2\n',
    'rg: unrecognized flag --bogus\n',
    0,
  ],
  [
    "mkdir -p d; printf 'foo\\n' > d/.hid; rg foo d; echo rc=$?; rg --hidden foo d",
    'rc=1\nd/.hid:foo\n',
    '',
    0,
  ],
  ["mkdir -p d; printf 'foo\\0bar\\n' > d/bin; rg foo d; echo rc=$?", 'rc=1\n', '', 0],
  [
    "mkdir -p d; printf 'foo\\0bar\\n' > d/bin; rg -a foo d | od -c | head -2",
    '0000000   d   /   b   i   n   :   f   o   o  \\0   b   a   r  \\n\n0000016\n',
    '',
    0,
  ],
  [
    "mkdir -p d; printf 'foo\\n' > d/a; printf 'x\\n' > d/.ignore; printf 'foo\\n' > d/x; rg foo d",
    'd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d; printf 'foo\\n' > d/a; printf 'x\\n' > d/.ignore; printf 'foo\\n' > d/x; rg -u foo d",
    'd/a:foo\nd/x:foo\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; printf 'Foo\\n' > d/s/b.py; rg --sort path -l -i foo d",
    'd/a.txt\nd/s/b.py\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg --stats foo d/a.txt | head -4",
    'foo\nbar foo\n\n2 matches\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg --max-depth 0 foo d; echo rc=$?",
    'rc=1\n',
    '',
    0,
  ],
  ["mkdir -p d/s; printf 'foo\\n' > d/s/x; rg --max-depth 1 foo d; echo rc=$?", 'rc=1\n', '', 0],
  ["mkdir -p d; printf 'foo bar\\n' > d/a; rg -o -r '$1' '(foo) bar' d/a", 'foo\n', '', 0],
  ["mkdir -p d; printf 'foo\\n' > d/a; rg --count-matches o d/a", '2\n', '', 0],
  ["mkdir -p d; printf 'foo\\n' > d/a; rg -q foo d/a; echo rc=$?", 'rc=0\n', '', 0],
  ["mkdir -p d; printf 'foo\\n' > d/a; rg --files-without-match bar d", 'd/a\n', '', 0],
  ["mkdir -p d; printf 'foo\\nfoo\\n' > d/a; rg --passthru x d/a", 'foo\nfoo\n', '', 1],
  ["mkdir -p d; printf 'foo\\n' > d/a; rg -H foo d/a; rg -I foo d", 'd/a:foo\nfoo\n', '', 0],
  [
    "mkdir d; printf 'foo\\n' > d/.h; printf 'foo\\n' > d/a; rg --sort path --hidden --no-hidden foo d",
    'd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/.h; printf 'foo\\n' > d/a; rg --sort path --no-hidden --hidden foo d",
    'd/.h:foo\nd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; printf 'b\\n' > d/.ignore; rg --sort path --no-ignore --ignore foo d",
    'd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; printf 'b\\n' > d/.ignore; rg --sort path --ignore --no-ignore foo d",
    'd/a:foo\nd/b:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a.txt; printf 'foo\\n' > d/b.md; rg --sort path --type-add 'mine:*.md' -t mine foo d",
    'd/b.md:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a.txt; printf 'foo\\n' > d/b.md; rg --sort path --type-clear txt --type-add 'txt:*.md' -t txt foo d",
    'd/b.md:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a.txt; rg --type-clear bogus foo d; echo rc=$?",
    'd/a.txt:foo\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; printf 'b\\n' > ign; rg --sort path --ignore-file ign foo d",
    'd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; rg --sort path --ignore-file nope foo d; echo rc=$?",
    'd/a:foo\nd/b:foo\nrc=0\n',
    'rg: nope: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; printf 'b\\n' > ign; rg --sort path --ignore-file ign --no-ignore-files foo d",
    'd/a:foo\nd/b:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; printf 'b\\n' > d/.rgignore; rg --sort path foo d",
    'd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; printf 'b\\n' > d/.rgignore; rg --sort path --no-ignore-dot foo d",
    'd/a:foo\nd/b:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; printf 'foo\\n' > d/a; printf 'foo\\n' > d/c; rg --sortr path foo d",
    'd/c:foo\nd/b:foo\nd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; touch -d 2000-01-01 d/b; printf 'foo\\n' > d/a; touch -d 2001-01-01 d/a; rg --sort modified foo d",
    'd/b:foo\nd/a:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; touch -d 2000-01-01 d/b; printf 'foo\\n' > d/a; touch -d 2001-01-01 d/a; rg --sortr modified foo d",
    'd/a:foo\nd/b:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; printf 'foo\\n' > d/a; rg --sort none foo d | sort",
    'd/a:foo\nd/b:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; printf 'foo\\n' > d/a; rg --sort bogus foo d; echo rc=$?",
    'rc=2\n',
    "rg: error parsing flag --sort: choice 'bogus' is unrecognized\n",
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; printf 'foo\\n' > d/a; rg --sort accessed -l foo d | sort",
    'd/a\nd/b\n',
    '',
    0,
  ],
  ["printf 'foo\\nbar\\n' > f; gzip -k f; rg -z foo f.gz", 'foo\n', '', 0],
  ["printf 'foo\\nbar\\n' > f; gzip -k f; rg -z -c o f.gz", '1\n', '', 0],
  [
    "printf 'not gzip\\n' > g.gz; rg -z foo g.gz; echo rc=$?",
    'rc=2\n',
    'rg: g.gz: \n-------------------------------------------------------------------------------\ngzip: g.gz: not in gzip format\n-------------------------------------------------------------------------------\n',
    0,
  ],
  [
    "printf 'foo\\nbar\\n' > f; gzip -c f | head -c 10 > cut.gz; rg -z foo cut.gz; echo rc=$?",
    'rc=2\n',
    'rg: cut.gz: \n-------------------------------------------------------------------------------\ngzip: cut.gz: unexpected end of file\n-------------------------------------------------------------------------------\n',
    0,
  ],
  [
    "printf 'foo\\n' > f; printf '#!/bin/sh\\ntr a-z A-Z < \"$1\"\\n' > up; chmod +x up; rg --pre ./up FOO f",
    'FOO\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > f; rg --pre ./nope foo f; echo rc=$?",
    'rc=2\n',
    'rg: f: preprocessor command could not start: \'"./nope" "f"\': No such file or directory (os error 2)\n',
    0,
  ],
  [
    "printf 'foo\\n' > f; printf '#!/bin/sh\\necho bad >&2; exit 3\\n' > fail; chmod +x fail; rg --pre ./fail foo f; echo rc=$?",
    'rc=2\n',
    'rg: f: preprocessor command failed: \'"./fail" "f"\': \n-------------------------------------------------------------------------------\nbad\n-------------------------------------------------------------------------------\n',
    0,
  ],
  [
    "printf 'foo\\n' > f; printf '#!/bin/sh\\nexit 3\\n' > quiet; chmod +x quiet; rg --pre ./quiet foo f; echo rc=$?",
    'rc=2\n',
    'rg: f: preprocessor command failed: \'"./quiet" "f"\': <stderr is empty>\n',
    0,
  ],
  [
    "printf 'foo\\n' > f.txt; printf 'foo\\n' > g.md; printf '#!/bin/sh\\ntr a-z A-Z < \"$1\"\\n' > up; chmod +x up; rg --sort path --pre ./up --pre-glob '*.md' FOO .",
    './g.md:FOO\n',
    '',
    0,
  ],
  ["printf 'foo\\nfoo\\n' > f; rg -q foo f; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'foo\\nfoo\\n' > f; printf 'bar\\n' > g; rg -q bar f g; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'foo\\n' > f; rg foo f nope; echo rc=$?",
    'f:foo\nrc=2\n',
    'rg: nope: No such file or directory (os error 2)\n',
    0,
  ],
  ["printf 'foo\\n' > f; rg --no-messages foo nope f; echo rc=$?", 'f:foo\nrc=2\n', '', 0],
  [
    "mkdir d; printf 'foo\\n' > d/a; rg --files --sort path d nope; echo rc=$?",
    'd/a\nrc=2\n',
    'rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n',
    0,
  ],
  ["printf 'foo\\n' > f; rg -e '' -c f", '1\n', '', 0],
  ["printf 'foo\\n' > f; rg --regexp=foo --regexp=bar f", 'foo\n', '', 0],
  [
    "printf 'abab\\nab b\\na b\\n' > f; for o in -oU -oUP -oUF -oUw; do rg $o $'b\\na' f; echo; done; rg -oU -e $'b\\na' -e 'ab b' f",
    'b\na\nb\na\n\n'.repeat(3) + 'b\na\n\nb\na\nb\na\n',
    '',
    0,
  ],
  [
    "printf 'ab\\n' > f; rg $'a\\nb' f; echo rc=$?; rg -F -e b -e $'a\\nb' f; echo rc=$?; rg -P $'a\\nb' f; echo rc=$?; rg -FP $'a\\nb' f; echo rc=$?; rg $'(?x)a\\nb' f; rg -P $'(?x)a # note\\nb' f",
    'rc=2\nrc=2\nrc=1\nrc=1\nab\nab\n',
    NEWLINE_REFUSED.repeat(2),
    0,
  ],
  [
    "printf 'foo\\n' > f; rg; echo rc=$?",
    'rc=2\n',
    'rg: ripgrep requires at least one pattern to execute a search\n',
    0,
  ],
  ["printf 'foo\\n' > f; printf 'foo\\n' > pats; rg -f pats -f pats f", 'foo\n', '', 0],
  [
    "printf 'abab\\nab b\\n' > f; printf 'ab\\n' > p; rg -o -f p -e abab f; echo; rg -o -e abab -f p f; rg -f p -f p -e '(' f",
    'ab\nab\nab\n\nabab\nab\n',
    'rg: regex parse error:\n    (?:ab)|(?:()\n           ^\nerror: unclosed group\n',
    2,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\r\\nb\\r\\n' > p; rg -f p f; grep -c -f p f",
    'a\nb\n0\n',
    '',
    1,
  ],
  [
    "printf 'a\\n' > f; : > p; for o in '' -v --files-without-match --stats '-c --include-zero'; do rg $o -f p f nope; echo rc=$?; done; rg -v -f p -t nosuch f; echo rc=$?; rg -v -f p -e b f; rg --files -f nope f",
    'rc=1\nrc=1\nrc=1\nrc=1\nrc=1\nrc=2\na\nf\n',
    'rg: unrecognized file type: nosuch\n',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; rg --sort path --heading -n foo d",
    'd/a\n1:foo\n\nd/b\n1:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; rg --sort path --no-heading -n foo d",
    'd/a:1:foo\nd/b:1:foo\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; rg --sort path -c foo d",
    'd/a:1\nd/b:1\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; rg --sort path --stats foo d | grep -v second",
    'd/a:foo\nd/b:foo\n\n2 matches\n2 matched lines\n2 files contained matches\n2 files searched\n16 bytes printed\n8 bytes searched\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/a; printf 'foo\\n' > d/b; rg --sort path --json foo d | grep -o '\"type\":\"[a-z]*\"' | sort | uniq -c",
    '      2 "type":"begin"\n      2 "type":"end"\n      2 "type":"match"\n      1 "type":"summary"\n',
    '',
    0,
  ],
  [
    'printf \'foo\\n\' > f; rg --json --stats foo f | grep -o \'"type":"[a-z]*"\'',
    '"type":"begin"\n"type":"match"\n"type":"end"\n"type":"summary"\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > f; rg --line-buffered foo f", 'foo\n', '', 0],
  ["printf 'foo\\n' > f; rg --block-buffered foo f", 'foo\n', '', 0],
  ["printf 'foo\\n' > f; rg -j2 foo f", 'foo\n', '', 0],
  [
    "mkdir -p d/e; printf 'foo\\n' > d/e/a; rg --sort path --max-depth=1 foo d; echo rc=$?",
    'rc=1\n',
    '',
    0,
  ],
  ["mkdir -p d/e; printf 'foo\\n' > d/e/a; rg --sort path -d 2 foo d", 'd/e/a:foo\n', '', 0],
  ["printf 'foo\\n' > f; ln -s f l; rg foo l", 'foo\n', '', 0],
  ["mkdir d; printf 'foo\\n' > d/a; ln -s a d/l; rg --sort path foo d", 'd/a:foo\n', '', 0],
  [
    "mkdir d; printf 'foo\\n' > d/a; ln -s a d/l; rg --sort path -L foo d",
    'd/a:foo\nd/l:foo\n',
    '',
    0,
  ],
  [
    'mkdir d; ln -s nope d/l; rg -L foo d; echo rc=$?',
    'rc=2\n',
    'rg: d/l: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "printf 'a\\n' > .h; printf 'a\\n' > v; rg --hidden --no-hidden a --sort path; echo rc=$?",
    'v:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > .h; printf 'a\\n' > v; rg --no-hidden --hidden a --sort path; echo rc=$?",
    '.h:a\nv:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > v; printf 'a\\n' > w; printf 'w\\n' > .ignore; rg --no-ignore --ignore a --sort path; echo rc=$?",
    'v:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > v; printf 'a\\n' > w; printf 'w\\n' > .ignore; rg --ignore --no-ignore a --sort path; echo rc=$?",
    'v:a\nw:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x.py; printf 'a\\n' > y.rs; rg --type-not py a --sort path; echo rc=$?",
    'y.rs:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x.foo; printf 'a\\n' > y.rs; rg --type-add 'foo:*.foo' -tfoo a; echo rc=$?",
    'x.foo:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x.py; rg --type-clear py --type-add 'py:*.zz' -tpy a; echo rc=$?",
    'rc=2\n',
    "rg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\nRunning with --debug will show why files are being skipped.\n",
    0,
  ],
  ["printf 'a\\r\\n' > f; rg --crlf 'a$' f; echo rc=$?", 'a\r\nrc=0\n', '', 0],
  ["printf 'a\\r\\n' > f; rg --crlf --no-crlf 'a$' f; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'a\\0b\\0' > f; rg --null-data --crlf a f | tr '\\0' '@'; echo rc=$?",
    'binary file matches (found "\\0" byte around offset 1)\nrc=0\n',
    '',
    0,
  ],
  ["mkdir d; printf 'a\\n' > d/f; rg --path-separator '|' a; echo rc=$?", 'd|f:a\nrc=0\n', '', 0],
  ["mkdir d; printf 'a\\n' > d/f; rg --path-separator '' a; echo rc=$?", 'd/f:a\nrc=0\n', '', 0],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; touch -d 2001-01-01 q; rg --sort modified -l a; echo rc=$?",
    'q\np\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; touch -d 2001-01-01 q; rg --sortr modified -l a; echo rc=$?",
    'p\nq\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; touch -a -d 2001-01-01 q; rg --sort accessed -l a; echo rc=$?",
    'q\np\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\n' > p; printf 'a\\n' > q; rg --sortr path -l a; echo rc=$?", 'q\np\nrc=0\n', '', 0],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; rg --sort none -l a | sort; echo rc=$?",
    'p\nq\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; rg -q --stats a p | grep -c 'matched lines'; echo rc=$?",
    '1\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'b\\n' > q; rg --files-without-match -q a --sort path; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'b\\n' > q; rg --files-without-match a --sort path; echo rc=$?",
    'q\nrc=0\n',
    '',
    0,
  ],
  [
    'rg a; echo rc=$?',
    'rc=2\n',
    "rg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\nRunning with --debug will show why files are being skipped.\n",
    0,
  ],
  [
    'mkdir e; cd e; rg a; echo rc=$?',
    'rc=2\n',
    "rg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\nRunning with --debug will show why files are being skipped.\n",
    0,
  ],
  [
    'mkdir e; cd e; rg -q a; echo rc=$?',
    'rc=2\n',
    "rg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\nRunning with --debug will show why files are being skipped.\n",
    0,
  ],
  ['mkdir e; cd e; rg --no-messages a; echo rc=$?', 'rc=2\n', '', 0],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; rg -0 -l a --sort path | tr '\\0' '@'; echo rc=$?",
    'p@q@rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; rg -0 -c a --sort path | tr '\\0' '@'; echo rc=$?",
    'p@1\nq@1\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\n' > p; rg --pre cat a p; echo rc=$?", 'a\nrc=0\n', '', 0],
  [
    "printf 'a\\n' > p; printf 'b\\n' > x.gz; rg --pre cat --pre-glob '*.gz' a --sort path; echo rc=$?",
    'p:a\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; rg --heading a --sort path; echo rc=$?",
    'p\na\n\nq\na\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > p; printf 'a\\n' > q; rg --no-heading a --sort path; echo rc=$?",
    'p:a\nq:a\nrc=0\n',
    '',
    0,
  ],
  ["printf 'aaaa\\n' > p; rg -P '(a+)+$' p; echo rc=$?", 'aaaa\nrc=0\n', '', 0],
  [
    "printf 'a\\n' > p; rg -P 'a(?=' p; echo rc=$?",
    'rc=2\n',
    'rg: PCRE2: error compiling pattern at offset 8: missing closing parenthesis\n',
    0,
  ],
  [
    "printf 'ab\\r\\nb b\\n\\r\\na\\rb\\n' > f; (rg -nP --crlf 'b\\n' f; rg -nP --crlf -x '' f; rg -onP --crlf 'b$' f; rg -cUP --crlf '\\sb' f; rg -cUP --crlf '\\nb' f) | tr '\\r' '^'",
    '2:b b\n4:a^b\n3:^\n1:b^\n2:b^\n4:b^\n2^\n1^\n',
    '',
    0,
  ],
  [
    "printf 'ab\\0b\\0' > f; rg -aUP --null-data -o '' f; echo rc=$?; rg -aUP --null-data -c '' f | tr '\\0' '@'; rg -aP --null-data -o 'b' f | tr '\\0' '@'",
    'rc=0\n5@b@b@',
    '',
    0,
  ],
  [
    "printf 'a\\316\\261 1\\n' > f; rg -oP '\\p{Greek}|\\p{Nd}' f; rg -cP '\\p{Cs}' f; echo rc=$?; rg -oP '\\p{ ^Alphabetic }' f; rg -P '\\p{Letter}' f; rg -P '[\\p{Foo}]' f; rg '(?=a)' f; rg --engine auto '(?=a' f; echo rc=$?",
    'α\n1\nrc=1\n \n1\nrc=2\n',
    'rg: PCRE2: error compiling pattern at offset 13: unknown property after \\P or \\p\nrg: PCRE2: error compiling pattern at offset 11: unknown property after \\P or \\p\nrg: regex parse error:\n    (?:(?=a))\n       ^^^\nerror: look-around, including look-ahead and look-behind, is not supported\n\nConsider enabling PCRE2 with the --pcre2 flag, which can handle backreferences\nand look-around.\nrg: regex could not be compiled with either the default regex engine or with PCRE2.\n\ndefault regex engine error:\n~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\nregex parse error:\n    (?:(?=a)\n       ^^^\nerror: look-around, including look-ahead and look-behind, is not supported\n~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\n\nPCRE2 regex engine error:\nPCRE2: error compiling pattern at offset 8: missing closing parenthesis\n',
    0,
  ],
  ["printf 'a\\n' > p; rg -e '' p; echo rc=$?", 'a\nrc=0\n', '', 0],
  ["printf 'a\\n' > p; rg -f /dev/null p; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'a\\0b\\0' > f; rg --crlf --null-data a f | tr '\\0' '@'; echo rc=$?",
    'a@rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\0b\\0' > f; rg --null-data --crlf a f | tr '\\0' '@'; echo rc=$?",
    'binary file matches (found "\\0" byte around offset 1)\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\0b\\0' > f; rg --null-data --crlf --no-crlf a f | tr '\\0' '@'; echo rc=$?",
    'binary file matches (found "\\0" byte around offset 1)\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\0b\\0' > f; rg --null-data a f | tr '\\0' '@'; echo rc=$?", 'a@rc=0\n', '', 0],
  [
    "printf 'a\\r\\nb\\r\\n' > f; rg --null-data --crlf 'a$' f | od -c | head -2; echo rc=$?",
    '0000000   a  \\r  \\n\n0000003\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\r\\nb\\r\\n' > f; rg --crlf --null-data 'b' f | od -c | head -2; echo rc=$?",
    '0000000   a  \\r  \\n   b  \\r  \\n  \\0\n0000007\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; rg -v foo v; echo rc=$?; rg -v foo < v; echo rc=$?",
    'rc=1\nbinary file matches (found "\\0" byte around offset 2)\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; rg -vc bar v; rg -vc bar < v; rg -vc bar - < v; cat v | rg -vc bar",
    '1\n2\n2\n2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; rg -vc --no-mmap bar v; rg -vc --no-mmap --mmap bar v; rg -vc --mmap --no-mmap bar v; rg -vc --mmap bar < v",
    '2\n1\n2\n2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; ln -s v l; rg -vc bar l; rg -vc -E none bar v; rg -vc -E utf-8 bar v",
    '1\n1\n2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; gzip -c v > v.gz; rg -z -vc bar v; rg -z -vc bar v.gz; rg --pre cat -vc bar v",
    '1\n2\n2\n',
    '',
    0,
  ],
  ["printf '\\357\\273\\277a \\0 foo\\n' > v; rg -vc bar v", '2\n', '', 0],
  [
    "printf 'a \\0 foo\\n' > v; mkdir d; rg -j1 -vc bar v v; rg -j1 -vc bar v d; rg -j1 -vc --mmap bar v d",
    'v:1\nv:1\nv:2\nv:1\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; rg -j1 -vc bar v nope; echo rc=$?",
    'v:2\nrc=2\n',
    'rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n',
    0,
  ],
  ["printf 'a \\0 foo\\n' > v; rg -j1 -vc bar v - < v", 'v:2\n<stdin>:2\n', '', 0],
  [
    "printf 'a \\0 foo\\n' > v; rg -j1 -vc bar v v v v v v v v v v | uniq -c | tr -s ' '; rg -j1 -vc bar v v v v v v v v v v v | uniq -c | tr -s ' '",
    ' 10 v:1\n 11 v:2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; rg -vc bar v v; rg --sort path -vc bar v v; rg --stats -vc bar v v | head -2",
    'v:1\nv:1\nv:1\nv:1\nv:1\nv:1\n',
    '',
    0,
  ],
  [
    'printf \'a \\0 foo\\n\' > v; rg -j1 --json -v foo v v | grep -c \'"type":"match"\'; rg -j1 --json --no-mmap -v foo v v | grep -c \'"type":"match"\'',
    '0\n2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; mkdir d; cp v d; rg -vc bar d; echo rc=$?; rg --binary -vc bar d; rg --binary --mmap -vc bar d",
    'rc=1\nd/v:2\nd/v:1\n',
    '',
    0,
  ],
  [
    "mkdir d; { echo foo; yes ................................................................ | head -1200; printf 'foo \\0\\n'; } > d/f; rg foo d; rg -l foo d; rg -c foo d; echo rc=$?; rg --mmap -c foo d; echo rc=$?; rg --stats -c foo d | sed -n '2,5p'",
    'd/f:foo\nd/f: WARNING: stopped searching binary file after match (found "\\0" byte around offset 78008)\nd/f\nrc=1\nrc=1\n1 matches\n1 matched lines\n1 files contained matches\n1 files searched\n',
    '',
    0,
  ],
  [
    "printf 'one\\nfoo \\0\\n' > f; for o in -B1 -C1 --passthru -A1; do rg $o foo f; echo rc=$?; rg $o foo < f; echo rc=$?; done",
    'rc=1\nrc=1\nrc=1\nrc=1\nrc=1\nrc=1\nbinary file matches (found "\\0" byte around offset 8)\nrc=0\nbinary file matches (found "\\0" byte around offset 8)\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'x\\0 foo\\n' > f; rg -B1 foo f; echo rc=$?; rg -B1 foo < f; echo rc=$?",
    'binary file matches (found "\\0" byte around offset 1)\nrc=0\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'one\\nfoo \\0\\n' > f; rg -c -B1 foo f; rg -l -B1 foo f; rg -B1 -o foo f; echo rc=$?; rg -U -B1 'foo.*\\n' f; echo rc=$?",
    '1\nf\nrc=1\nrc=1\n',
    '',
    0,
  ],
  [
    "{ echo foo; yes ................................................................ | head -1200; printf 'bar\\0\\nfoo\\n'; } > f; rg foo f; rg foo < f; rg -A1 foo < f | cut -c1-9",
    'foo\nfoo\nfoo\nbinary file matches (found "\\0" byte around offset 78007)\nfoo\n.........\n--\nbinary fi\n',
    '',
    0,
  ],
  [
    'echo foo > a; echo foo > b; rg -j1 foo a nope b; echo rc=$?',
    'a:foo\nb:foo\nrc=2\n',
    'rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; rg foo a nope 2>&1; echo rc=$?; rg foo nope a nope2 2>&1; rg -c foo a nope 2>&1; rg -q foo a nope; echo rc=$?",
    'rg: nope: No such file or directory (os error 2)\na:foo\nrc=2\nrg: nope: No such file or directory (os error 2)\nrg: nope2: No such file or directory (os error 2)\na:foo\nrg: nope: No such file or directory (os error 2)\na:1\nrc=0\n',
    'rg: nope: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "mkdir d; printf 'foo\\n' > d/b; rg foo d nope 2>&1; rg --files d nope 2>&1; echo rc=$?",
    'rg: nope: No such file or directory (os error 2)\nd/b:foo\nrg: nope: No such file or directory (os error 2)\nd/b\nrc=2\n',
    '',
    0,
  ],
  [
    "printf '[z\\n' > bad; printf 'foo\\n' > a; rg --ignore-file bad foo a 2>&1; rg --ignore-file bad foo a nope 2>&1; rg --ignore-file bad --no-ignore-messages foo a 2>&1",
    "rg: bad: line 1: error parsing glob '[z': unclosed character class; missing ']'\nfoo\nrg: bad: line 1: error parsing glob '[z': unclosed character class; missing ']'\nrg: nope: No such file or directory (os error 2)\na:foo\nfoo\n",
    '',
    0,
  ],
  [
    "mkdir -p d/z e; printf 'foo\\n' > d/a; printf '[z\\n' > d/z/.ignore; rg --stats zzz d 2>&1 | grep 'rg:\\|matches'; rg --json zzz d 2>&1 | cut -c1-26; cd e; rg --stats foo 2>&1 | grep 'rg:\\|matches'",
    "rg: d/z/.ignore: line 1: error parsing glob '[z': unclosed character class; missing ']'\n0 matches\n0 files contained matches\nrg: d/z/.ignore: line 1: e\n{\"data\":{\"elapsed_total\":{\nrg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\n0 matches\n0 files contained matches\n",
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -l --type-add 'foo:f' -t foo NEEDLE; rg -l -t all --type-clear txt NEEDLE; echo $?; rg -l --type-clear py -t all NEEDLE; echo $?",
    'f\n2\n2\n',
    "rg: unrecognized file type: txt\nrg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\nRunning with --debug will show why files are being skipped.\n",
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -c --count-matches NEEDLE f; rg --count-matches -l NEEDLE f; rg -l -c NEEDLE f; rg --files -c NEEDLE; rg -c --files; rg --type-list -l NEEDLE",
    '3\nf\n2\nf:2\nf\nf\n',
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg --json -c NEEDLE f; rg -c --json -q NEEDLE f | grep -c summary",
    '2\n1\n',
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -m 0 NEEDLE f; echo $?; rg -m 0 '(' f; echo $?; rg -m 0 --files; rg -m 0 -t nosuch x f; echo $?",
    '1\n1\nf\n2\n',
    'rg: unrecognized file type: nosuch\n',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg --stats -m 1 -A 2 NEEDLE f | grep -v seconds; rg --stats -M 5 NEEDLE f | head -n 2",
    'a NEEDLE b NEEDLE\nfoo\nbar NEEDLE\n\n3 matches\n2 matched lines\n1 files contained matches\n1 files searched\n33 bytes printed\n33 bytes searched\n[Omitted long line with 2 matches]\n[Omitted long line with 1 matches]\n',
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg --column -v -C1 NEEDLE f; rg -b -o --column -v -C1 NEEDLE f; rg --vimgrep -v -C1 NEEDLE f",
    '1-3-a NEEDLE b NEEDLE\n2:foo\n3-5-bar NEEDLE\n4:baz\n1-3-2-NEEDLE\n1-12-11-NEEDLE\n2:18:foo\n3-5-26-NEEDLE\n4:33:baz\nf-1-3-a NEEDLE b NEEDLE\nf-1-12-a NEEDLE b NEEDLE\nf:2:foo\nf-3-5-bar NEEDLE\nf:4:baz\n',
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; gzip f; rg -c --pre head -z NEEDLE f.gz; rg -c -z --pre cat NEEDLE f.gz; echo $?; rg -c -z --pre cat --no-pre NEEDLE f.gz; echo $?; rg -c -z --pre cat --pre '' NEEDLE f.gz; echo $?; rg -c --pre cat -z --pre '' NEEDLE f.gz; rg -c -z --pre cat --pre '' -z NEEDLE f.gz; rg -c -z --pre '' NEEDLE f.gz",
    '2\n1\n1\n1\n2\n2\n2\n',
    '',
    0,
  ],
  [
    'printf \'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n\' > f; rg --json --path-separator : baz ./f | grep -o \'"text":"./f"\'; rg --path-separator : -l baz ./f',
    '"text":"./f"\n"text":"./f"\n"text":"./f"\n.:f\n',
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg --null-data --no-crlf -c NEEDLE f | tr '\\0' @; echo; rg --null-data --crlf -c NEEDLE f | od -An -c; rg --null-data --crlf --no-crlf -c NEEDLE f",
    '1@\n   2  \\r  \\n\n2\n',
    '',
    0,
  ],
  [
    "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -v --stop-on-nonmatch -P NEEDLE f; echo --; rg -c --stop-on-nonmatch NEEDLE f; rg -P -o '.*?E' f | head -n 2",
    'foo\n--\n1\na NE\nE\n',
    '',
    0,
  ],
  [
    "mkdir -p a/b; echo 'x' > a/b/f; echo b > a/.ignore; rg -l x a; echo $?; rg -l --no-ignore-dot x a; rg -l -u --ignore-dot x a; echo $?; rg -l --no-ignore --ignore x a; echo $?",
    '1\na/b/f\n1\n1\n',
    '',
    0,
  ],
])('answers %s as ripgrep does', async (line, stdout, stderr, status) => {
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

// Outputs from ripgrep 14.1.1 (debian:stable-slim), each line in a fresh
// directory holding a directory m, which mirage mounts on its own, as a
// second device would be. Mirrors test_rg.py.
it.each([
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg --sort path foo .",
    './a:foo\n./m/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > a; printf 'a\\n' > m/b; : > p; rg -v --stats -f p a m nope; echo rc=$?; rg -v -f p -t nosuch a m; echo rc=$?",
    'rc=1\nrc=2\n',
    'rg: unrecognized file type: nosuch\n',
    0,
  ],
  [
    "printf 'foo\\nbar\\n' > a; printf 'bar\\nfoo\\n' > m/b; rg -j1 -nU $'foo\\nbar' a m; rg $'foo\\nbar' a m; echo rc=$?",
    'a:1:foo\na:2:bar\nrc=2\n',
    NEWLINE_REFUSED,
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 foo a m/b", 'a:foo\nm/b:foo\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg --sort path -c foo .",
    './a:1\n./m/b:1\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg --sort path -l foo .",
    './a\n./m/b\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg --sort path --files .",
    './a\n./m/b\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -q foo .; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -q nope .; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -q foo a m/b; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --stats foo a m/b | grep -v second",
    'a:foo\nm/b:foo\n\n2 matches\n2 matched lines\n2 files contained matches\n2 files searched\n14 bytes printed\n12 bytes searched\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --stats -q foo a m/b | grep -v second",
    '\n2 matches\n2 matched lines\n2 files contained matches\n2 files searched\n0 bytes printed\n12 bytes searched\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg --sort path --stats foo . | grep -v second",
    './a:foo\n./m/b:foo\n\n2 matches\n2 matched lines\n2 files contained matches\n2 files searched\n18 bytes printed\n12 bytes searched\n',
    '',
    0,
  ],
  [
    "printf 'a\\nfoo\\nb\\n' > a; printf 'c\\nfoo\\nd\\n' > m/b; rg -j1 -C1 foo a m/b",
    'a-a\na:foo\na-b\n--\nm/b-c\nm/b:foo\nm/b-d\n',
    '',
    0,
  ],
  [
    "printf 'a\\nfoo\\nb\\n' > a; printf 'c\\nfoo\\nd\\n' > m/b; rg --sort path -C1 foo .",
    './a-a\n./a:foo\n./a-b\n--\n./m/b-c\n./m/b:foo\n./m/b-d\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > m/b; rg foo nope m/b; echo rc=$?",
    'm/b:foo\nrc=2\n',
    'rg: nope: No such file or directory (os error 2)\n',
    0,
  ],
  ["printf 'foo\\n' > m/b; rg --no-messages foo nope m/b; echo rc=$?", 'm/b:foo\nrc=2\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg --type-list | head -2",
    'ada: *.adb, *.ads\nagda: *.agda, *.lagda\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a.txt; printf 'foo\\n' > m/b.txt; printf 'foo\\n' > m/c.py; rg --sort path -g '*.txt' foo .",
    './a.txt:foo\n./m/b.txt:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a.txt; printf 'foo\\n' > m/b.txt; printf 'foo\\n' > m/c.py; rg --sort path -t py foo .",
    './m/c.py:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir m/s; printf 'foo\\n' > m/s/b; rg --sort path --max-depth 2 foo .",
    './a:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nfoo\\n' > m/b; rg --sort path -m1 foo .",
    './a:foo\n./m/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo foo\\n' > m/b; rg --sort path --count-matches foo .",
    './a:1\n./m/b:2\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'bar\\n' > m/b; rg --sort path --files-without-match foo .",
    './m/b\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > m/b; printf 'foo\\n' > m/.h; rg --sort path foo m", 'm/b:foo\n', '', 0],
  [
    "printf 'foo\\n' > m/b; printf 'foo\\n' > m/.h; rg --sort path --hidden foo .",
    './m/.h:foo\n./m/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; printf 'm/b\\n' > .ignore; rg --sort path foo .",
    './a:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; printf 'b\\n' > m/.ignore; rg --sort path foo .",
    './a:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; printf 'b\\n' > .ignore; rg --sort path -u foo .",
    './a:foo\n./m/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 -n foo a m/b",
    'a:1:foo\nm/b:1:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --vimgrep foo a m/b",
    'a:1:1:foo\nm/b:1:1:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --json foo a m/b | grep -o '\"type\":\"[a-z]*\"'",
    '"type":"begin"\n"type":"match"\n"type":"end"\n"type":"begin"\n"type":"match"\n"type":"end"\n"type":"summary"\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 -o oo a m/b", 'a:oo\nm/b:oo\n', '', 0],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 -v foo a m/b", 'm/b:bar\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --null -l foo a m/b | od -c | head -2",
    '0000000   a  \\0   m   /   b  \\0\n0000006\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 -H foo a m/b; rg -j1 -I foo a m/b",
    'a:foo\nm/b:foo\nfoo\nfoo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --heading foo a m/b",
    'a\nfoo\n\nm/b\nfoo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --no-heading foo a m/b",
    'a:foo\nm/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 --passthru foo a m/b",
    'a:foo\nm/b:foo\nm/b-bar\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; rg -j1 foo - m/b < a",
    '<stdin>:foo\nm/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; rg --sort path --one-file-system foo .",
    './a:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; rg --sort path --one-file-system foo m",
    'm/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; cp v m/v; rg -j1 -vc bar v m/v; rg -j1 --no-mmap -vc bar v m/v",
    'v:1\nm/v:1\nv:2\nm/v:2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; cp v m/v; mkdir d; rg -j1 -vc bar v m/v d; rg -j1 --mmap -vc bar v m/v d",
    'v:2\nm/v:2\nv:1\nm/v:1\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; cp v m/v; rg -j1 -vc bar v m/v nope; echo rc=$?",
    'v:2\nm/v:2\nrc=2\n',
    'rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; cp v m/v; rg --sort path -vc bar v m/v; rg --sort path --no-mmap -vc bar v m/v",
    'v:1\nm/v:1\nv:2\nm/v:2\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; cp v m/v; mkdir d; rg -qv foo v m/v; echo rc=$?; rg -qv --no-mmap foo v m/v; echo rc=$?; rg -qv foo v m/v d; echo rc=$?; rg -qx ' foo' v m/v; echo rc=$?; rg -qx ' foo' v - m/v < v; echo rc=$?",
    'rc=1\nrc=0\nrc=0\nrc=1\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a \\0 foo\\n' > v; cp v m/v; rg -j1 -vc bar v - m/v < v",
    'v:2\n<stdin>:2\nm/v:2\n',
    '',
    0,
  ],
  ["printf 'one\\nfoo \\0\\n' > f; cp f m/f; rg -j1 -B1 foo f m/f; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'foo \\0\\n' > n; printf 'foo\\nx \\0\\n' > p; printf 'foo\\n' > t; cp n p t m; rg --sort path foo .; rg --sort path -c foo; rg --sort path -l foo .",
    './m/t:foo\n./t:foo\nm/t:1\nt:1\n./m/t\n./t\n',
    '',
    0,
  ],
  [
    "printf 'foo \\0\\n' > n; printf 'foo\\nx \\0\\n' > p; printf 'foo\\n' > t; cp n p t m; rg foo . | sort; rg -c foo | sort; rg -l foo . | sort",
    './m/t:foo\n./t:foo\nm/t:1\nt:1\n./m/t\n./t\n',
    '',
    0,
  ],
  [
    "printf 'foo \\0\\n' > n; printf 'foo\\nx \\0\\n' > p; printf 'foo\\n' > t; cp n p t m; rg --sort path --files-without-match foo; echo rc=$?; rg --sort path -c --include-zero zzz; echo rc=$?; rg -v -g n zzz; echo rc=$?",
    'rc=0\nm/t:0\nt:0\nrc=1\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'foo \\0\\n' > n; printf 'foo\\nx \\0\\n' > p; printf 'foo\\n' > t; cp n p t m; rg --sort path foo n . m/n; rg --sort path --binary -c foo .",
    'n: binary file matches (found "\\0" byte around offset 4)\n./m/t:foo\n./t:foo\nm/n: binary file matches (found "\\0" byte around offset 4)\n./m/n:1\n./m/p:1\n./m/t:1\n./n:1\n./p:1\n./t:1\n',
    '',
    0,
  ],
  [
    "printf 'foo \\0\\n' > n; printf 'foo\\nx \\0\\n' > p; printf 'foo\\n' > t; cp n p t m; rg -j1 --stats foo . | grep 'match\\|searched$'",
    '2 matches\n2 matched lines\n2 files contained matches\n6 files searched\n8 bytes searched\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'bar\\n' > m/b; rg foo a m/nope m/b 2>&1; echo rc=$?; rg foo nope m a 2>&1; rg --files m/b nope 2>&1",
    'rg: m/nope: No such file or directory (os error 2)\na:foo\nrc=2\nrg: nope: No such file or directory (os error 2)\na:foo\nrg: nope: No such file or directory (os error 2)\nm/b\n',
    '',
    2,
  ],
  [
    "printf 'foo\\n' > a; rg foo a m/nope | head -n 1; echo ${PIPESTATUS[0]}",
    'a:foo\n2\n',
    'rg: m/nope: No such file or directory (os error 2)\n',
    0,
  ],
  [
    "printf '[z\\n' > bad; printf 'foo\\n' > a; rg --ignore-file bad foo a m/nope 2>&1",
    "rg: bad: line 1: error parsing glob '[z': unclosed character class; missing ']'\nrg: m/nope: No such file or directory (os error 2)\na:foo\n",
    '',
    2,
  ],
  [
    "mkdir d m/y; printf 'foo\\n' > d/a; printf 'foo\\n' > m/t; printf '[x\\n' > m/y/.ignore; rg --stats zzz d m 2>&1 | grep 'rg:\\|matches'; rg --json zzz m d 2>&1 | cut -c1-26",
    'rg: m/y/.ignore: line 1: error parsing glob \'[x\': unclosed character class; missing \']\'\n0 matches\n0 files contained matches\nrg: m/y/.ignore: line 1: e\n{"data":{"elapsed_total":{\n',
    '',
    0,
  ],
])('answers %s across mounts as ripgrep does', async (line, stdout, stderr, status) => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/data/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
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

// Outputs from ripgrep 14.1.1 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_rg.py.
it.each([
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; rg . d; echo rc=$?',
    'd/g:b\nrc=2\n',
    'rg: d/f: Permission denied (os error 13)\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; rg -l . d; echo rc=$?',
    'd/g\nrc=2\n',
    'rg: d/f: Permission denied (os error 13)\n',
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

// Twin of test_follow_judges_a_link_against_exclude_by_its_walked_name: a
// mount's exclude matches the name the walk finds, as grep's --exclude does.
it('judges a followed link against exclude by its walked name', async () => {
  const ws = new Workspace(
    {
      '/data': [new RAMVFS(), MountMode.WRITE, { '@all': new Limit({ exclude: ['*.gguf'] }) }],
    },
    { mode: MountMode.WRITE },
  )
  try {
    const seeded = await ws.shell(
      "cd /data && printf 'needle\\n' > weights.gguf && printf 'needle\\n' > notes.txt && ln -s weights.gguf link.txt && ln -s notes.txt link.gguf",
    )
    expect([seeded.stderrText, seeded.exitCode]).toEqual(['', 0])
    const found = await ws.shell('rg -L --sort path needle /data')
    expect(found.stdoutText).toBe('/data/link.txt:needle\n/data/notes.txt:needle\n')
  } finally {
    await ws.close()
  }
})

// Twin of test_an_excluded_ignore_file_still_gives_rg_its_rules: ripgrep
// 14.1.1 reads a .ignore its own -g '!.ignore' leaves out for its rules.
it('takes the rules of an ignore file the mount excludes', async () => {
  const ws = new Workspace(
    {
      '/data': [new RAMVFS(), MountMode.WRITE, { '@all': new Limit({ exclude: ['.ignore'] }) }],
    },
    { mode: MountMode.WRITE },
  )
  try {
    const seeded = await ws.shell(
      "printf 'needle\\n' > /data/a.txt && printf 'needle\\n' > /data/b.txt && printf 'a.txt\\n' > /data/.ignore",
    )
    expect([seeded.stderrText, seeded.exitCode]).toEqual(['', 0])
    const found = await ws.shell('rg --sort path needle /data')
    expect(found.stdoutText).toBe('/data/b.txt:needle\n')
  } finally {
    await ws.close()
  }
})

// Twin of test_a_refused_folder_is_not_listed_to_word_the_empty_search. A
// search of the cwd that found no file walks the whole listing, to say
// whether there was one, and leaves out a folder already refused.
it('does not list a refused folder to word the empty search', async () => {
  const refused = { kind: 'refused', message: 'index went away' } as const
  const listed: string[] = []
  const list = (path: PathSpec): Promise<string[]> => {
    listed.push(path.virtual)
    return readdir(path)
  }
  const cwd = new PathSpec({ virtual: '/sub', directory: '/sub', vfsPath: 'sub', rawPath: '' })
  const ctx = { stdin: null, flags: {}, cwd } as unknown as Context
  const [out, io] = (await rgGeneric([cwd], ['nested'], ctx, stat, list, stream, {
    lookup: 'none',
    inputs: () =>
      Promise.resolve({
        read: stream,
        readdir: list,
        stat,
        enter: () => Promise.resolve(refused),
        settled: () => refused,
        unpruned: [list, stat],
      }),
  })) as [ByteSource, IOResult]
  expect(DEC.decode(await materialize(out))).toBe('')
  expect(DEC.decode(await materialize(io.stderr))).toContain('index went away')
  expect([io.exitCode, listed]).toEqual([2, []])
})

describe('a name that is not UTF-8', () => {
  it.each([
    ["rg -H a $'g\\xff'", 0, 'g\xff:a\n', ''],
    [
      "rg a $'no\\xff'",
      2,
      '',
      'rg: no\xef\xbf\xbd: IO error for operation on no\xef\xbf\xbd: No such file or directory (os error 2)\n',
    ],
  ])('is raw in a row and replaced in words: %s', async (line, code, out, err) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
    const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1')
    try {
      await ws.shell("cd /data; printf 'b\\na\\n' > f; printf 'a\\nb\\n' > $'g\\xff'")
      const io = await ws.shell(line)
      expect([io.exitCode, text(io.stdout), text(io.stderr)]).toEqual([code, out, err])
    } finally {
      await ws.close()
    }
  })
})
