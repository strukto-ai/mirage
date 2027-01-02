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
  type ComputeEntries,
  type ComputeSize,
  type DuFlags,
  du,
  duGeneric,
  excluded,
  excludedStart,
  inodeCount,
  newestUnder,
  parseFlags,
  readFlags,
  rollup,
  toVirtual,
} from './du.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { yieldBytes } from '../../../io/stream.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { enoent } from '../../../errors/fs.ts'
import type { Context } from '../../types.ts'
import type { MountView } from '../../../view/types.ts'
import { rstripSlash } from '../../../stdlib/str.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { FaultRAM } from '../../../test-utils.ts'
import { specOf } from '../../spec/builtins.ts'
import {
  loopOptionError,
  parseFlags as parseLineFlags,
} from '../../../workspace/executor/command/flags.ts'

const DEC = new TextDecoder()

function spec(virtual: string, vfsPath: string, rawPath?: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual,
    vfsPath,
    ...(rawPath === undefined ? {} : { rawPath }),
  })
}

function ctx(flags: Record<string, string | boolean> = {}): Context {
  return {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
  } as unknown as Context
}

// The fake backends below report each file's bytes, so a directory counts
// nothing of its own, as under --apparent-size.
function flags(over: Partial<DuFlags> = {}): DuFlags {
  return {
    s: false,
    a: false,
    h: false,
    blockSize: null,
    apparent: true,
    c: false,
    S: false,
    maxDepth: null,
    ...over,
  }
}

/** Build (computeSize, computeEntries) over a mount-relative in-memory tree. */
function backend(tree: Record<string, number>): [ComputeSize, ComputeEntries] {
  const under = (p: PathSpec): [string, number][] => {
    const base = p.mountPath.replace(/\/$/, '')
    return Object.entries(tree)
      .filter(([path]) => path === base || path.startsWith(base + '/'))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  }
  return [
    (p) => Promise.resolve(under(p).reduce((acc, [, size]) => acc + size, 0)),
    (p) => {
      const found = under(p)
      return Promise.resolve([found, found.reduce((acc, [, size]) => acc + size, 0)])
    },
  ]
}

describe('du', () => {
  it('reads a driver error on the content probe as missing', async () => {
    const boom = () => {
      throw new Error('Graph API error 404 (itemNotFound)')
    }
    const parsed = parseFlags(ctx({ total: true }))
    if (parsed instanceof IOResult) throw new Error('refused')
    const [out, io] = await duGeneric(
      parsed,
      [spec('/data/nosuch', 'nosuch')],
      ctx({ total: true }),
      (targets) => Promise.resolve(targets),
      (p) => Promise.reject(enoent(p.virtual)),
      boom as unknown as ComputeSize,
      boom as unknown as ComputeEntries,
    )
    expect(DEC.decode(await materialize(out))).toBe('0\ttotal\n')
    expect(DEC.decode(await io.materializeStderr())).toBe(
      "du: cannot access '/data/nosuch': No such file or directory\n",
    )
    expect(io.exitCode).toBe(1)
  })

  it.each([
    [
      ['/dir: stopped after 1 files (walk_limit); narrow the path'],
      1,
      'du: /dir: stopped after 1 files (walk_limit); narrow the path\n',
    ],
    [[], 0, ''],
  ])('says where a walk was cut short and exits 1 (%j)', async (stopped, code, err) => {
    const [size, entries] = backend({ '/dir/a.txt': 2 })
    const out = await du([spec('/dir', 'dir')], flags(), size, entries, [], () => stopped)
    expect(DEC.decode(out.stdout)).toBe('2\t/dir\n')
    expect(out.exitCode).toBe(code)
    expect(DEC.decode(out.stderr)).toBe(err)
  })

  it('reports what it measured unless it only summed', async () => {
    const [size, entries] = backend({ '/dir/a.txt': 2, '/dir/s/b': 3 })
    const paths = [spec('/m/dir', 'dir')]
    const out = await du(paths, flags(), size, entries, [], undefined, null, undefined, () => [
      '/m/dir/e',
    ])
    expect(out.records?.map((r) => [r.path.virtual, r.run, r.size ?? null])).toEqual([
      ['/m/dir', 0, null],
      ['/m/dir/a.txt', 0, 2],
      ['/m/dir/s/b', 0, 3],
      ['/m/dir/e', 0, null],
    ])
    expect((await du(paths, flags({ s: true }), size, entries)).records).toBeNull()
  })

  it('rolls up under a root mount', () => {
    const entries: [string, number][] = [
      ['/a.txt', 2],
      ['/sub/b.txt', 3],
    ]
    expect(rollup(entries, '/', { all: false, maxDepth: null })).toEqual([['/sub', 3]])
    expect(toVirtual([['/dir/a.txt', 1]], spec('/dir', 'dir'))).toEqual([['/dir/a.txt', 1]])
  })

  // An --exclude pattern matches the path as du prints it, or the
  // part after any slash, with `*` crossing slashes and case kept (pinned on
  // debian:stable-slim). Mirrors test_du.py.
  it('excludes a path a pattern matches whole or after a slash', () => {
    expect(excluded(['b'], 'd/x/b')).toBe(true)
    expect(excluded(['x/b'], 'd/x/b')).toBe(true)
    expect(excluded(['d*b'], 'd/x/b')).toBe(true)
    expect(excluded(['x'], 'd/x/b')).toBe(false)
    expect(excluded(['B'], 'd/x/b')).toBe(false)
    expect(excluded([], 'd')).toBe(false)
  })

  it('starts no mount under an excluded directory', () => {
    const operand = spec('/a', 'a')
    expect(excludedStart(['skip'], operand, spec('/a/skip/inner', ''))).toBe(true)
    expect(excludedStart(['inner'], operand, spec('/a/skip/inner', ''))).toBe(true)
    expect(excludedStart(['skip'], operand, spec('/a/keep/in', ''))).toBe(false)
    expect(excludedStart(['a'], operand, spec('/a/keep/in', ''))).toBe(false)
    expect(excludedStart([], operand, spec('/a/skip/inner', ''))).toBe(false)
    expect(excludedStart(['./sub'], spec('/data', 'data', '.'), spec('/data/sub/m', ''))).toBe(true)
    expect(excludedStart(['sub'], spec('/', ''), spec('/sub/m', ''))).toBe(true)
  })

  it('keeps the stamp nanoseconds in a time format', async () => {
    const [size, entries] = backend({ '/dir/f': 1 })
    const parsed = parseFlags({
      ...ctx({ time: true, apparent_size: true }),
      env: { TIME_STYLE: '+%s.%N' },
    })
    if (parsed instanceof IOResult) throw new Error('du refused --time')
    const out = await du(
      [spec('/dir', 'dir')],
      parsed,
      size,
      entries,
      [],
      undefined,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      () => new Map([['/dir/f', '1970-01-01T00:00:01.123456789+00:00']]),
    )
    expect(DEC.decode(out.stdout)).toBe('1\t1.123456789\t/dir\n')
  })

  it('compares a threshold past 2^53 exactly', async () => {
    const [size, entries] = backend({ '/dir/f': 9007199254740992 })
    const parsed = parseFlags(ctx({ threshold: '9007199254740993', apparent_size: true }))
    if (parsed instanceof IOResult) throw new Error('du refused the threshold')
    const out = await du([spec('/dir', 'dir')], parsed, size, entries)
    expect(DEC.decode(out.stdout)).toBe('')
  })

  it('counts a block for each directory beside the blocks its files hold', async () => {
    const [size, entries] = backend({ '/dir/a': 4096, '/dir/s/b': 8192 })
    const directories = (): readonly string[] => ['/dir', '/dir/s']
    const blocks = flags({
      apparent: false,
      blockSize: { divisor: 1024n, suffix: '', humanBase: null },
    })
    const run = (over: Partial<DuFlags>) =>
      du(
        [spec('/dir', 'dir')],
        { ...blocks, ...over },
        size,
        entries,
        [],
        undefined,
        null,
        undefined,
        directories,
      )
    expect(DEC.decode((await run({})).stdout)).toBe('12\t/dir/s\n20\t/dir\n')
    expect(DEC.decode((await run({ S: true })).stdout)).toBe('12\t/dir/s\n8\t/dir\n')
    expect(DEC.decode((await run({ s: true })).stdout)).toBe('20\t/dir\n')
    expect(DEC.decode((await run({ apparent: true })).stdout)).toBe('8\t/dir/s\n12\t/dir\n')
  })

  it('counts each directory under --inodes, and under -S its own files', () => {
    const leaves: [string, number][] = [
      ['/d/a', 1],
      ['/d/x/b', 1],
      ['/d/x/bb', 1],
    ]
    const dirs = ['/d/x/z']
    expect(rollup(leaves, '/d', { all: false, maxDepth: null, dirs, inodes: true })).toEqual([
      ['/d/x/z', 1],
      ['/d/x', 4],
    ])
    expect(
      rollup(leaves, '/d', { all: false, maxDepth: null, dirs, separateDirs: true, inodes: true }),
    ).toEqual([
      ['/d/x/z', 1],
      ['/d/x', 3],
    ])
    expect(inodeCount(leaves, '/d', dirs)).toBe(6)
  })

  it('shows a directory the newest time in its tree', () => {
    const late = '2024-03-04T05:06:07.5'
    const newest = newestUnder(
      new Map([
        ['/d', '2023-01-01T00:00:00'],
        ['/d/x/b', late],
        ['/d/a', '2024-01-02T03:04:05'],
        ['/e/f', '2030-01-01T00:00:00'],
      ]),
      '/d',
    )
    expect([newest.get('/d')?.[1], newest.get('/d/x')?.[1]]).toEqual([late, late])
    expect(newest.has('/e/f')).toBe(false)
  })
})

function mountsView(descendants: string[]): MountView {
  const visible = descendants.filter((d) => !d.endsWith('/hidden'))
  return {
    descendants: (p: string) => descendants.filter((d) => d.startsWith(rstripSlash(p) + '/')),
    visibleDescendants: (p: string) => visible.filter((d) => d.startsWith(rstripSlash(p) + '/')),
    isRoot: () => false,
    rootOf: () => '/',
    answers: () => false,
    searchable: () => null,
  }
}

// Pinned against GNU coreutils 9.7 on debian:stable-slim (du
// --apparent-size -B1 over a tmpfs mounted inside the operand): a file
// shadowed by a mount appears nowhere and counts nowhere. The parent
// mount's own rows are GNU's `du -x` report; the descendant mount's
// block is appended by the executor fan-out.
describe('du descendant mounts', () => {
  const TREE = { '/top.txt': 10, '/inner/leftover.txt': 1000 }

  it.each<[Record<string, number>, Partial<DuFlags>, string]>([
    [TREE, {}, '10\t/base\n'],
    [TREE, { a: true }, '10\t/base/top.txt\n10\t/base\n'],
    [TREE, { s: true }, '10\t/base\n'],
    [{ '/inner/leftover.txt': 1000 }, {}, '0\t/base\n'],
  ])('excludes the shadowed rows and bytes of %j under %j', async (tree, over, expected) => {
    const [size, entries] = backend(tree)
    const out = await du(
      [spec('/base', '')],
      flags(over),
      size,
      entries,
      [],
      undefined,
      mountsView(['/base/inner']),
    )
    expect(DEC.decode(out.stdout)).toBe(expected)
  })

  it('still counts shadowed keys without a mount view', async () => {
    // The opt-in is the mechanism: a caller that offers no view cannot
    // know where the boundaries are, so the backend's keys all count.
    const [size, entries] = backend(TREE)
    const out = await du([spec('/base', '')], flags(), size, entries)
    expect(DEC.decode(out.stdout)).toBe('1000\t/base/inner\n1010\t/base\n')
  })
})

// mirage-rs reads --max-depth as strtoimax at base 0 and checks it against -s
// and -a before any operand, each refusal du's usage error, exit 1. Mirrors
// test_du.py.
describe('du parseFlags', () => {
  const read = (flags: Record<string, string | boolean>) =>
    parseFlags({ stdin: null, flags, cwd: PathSpec.fromStrPath('/') } as Context)
  const hint = "\nTry 'du --help' for more information.\n"

  it.each([
    [{ max_depth: '0x10' }, 16],
    [{ max_depth: '010' }, 8],
    [{ max_depth: '-1' }, -1],
  ])('reads %j as depth %s', (flags, depth) => {
    const parsed = read(flags)
    if (parsed instanceof IOResult) throw new Error('du refused a depth')
    expect(parsed.maxDepth).toBe(depth)
  })

  it('warns that -s is --max-depth=0', () => {
    const parsed = read({ summarize: true, max_depth: '0' })
    if (parsed instanceof IOResult) throw new Error('du refused -s -d 0')
    expect(parsed.warning).toBe('du: warning: summarizing is the same as using --max-depth=0')
  })

  it.each([
    [{ max_depth: '09' }, "du: invalid maximum depth '09'"],
    [{ max_depth: ' 1' }, "du: invalid maximum depth ' 1'"],
    [{ summarize: true, all: true }, 'du: cannot both summarize and show all entries'],
    [{ summarize: true, max_depth: '2' }, 'du: warning: summarizing conflicts with --max-depth=2'],
  ])('refuses %j', (flags, line) => {
    const parsed = read(flags)
    if (!(parsed instanceof IOResult)) throw new Error('du read a refused line')
    expect([parsed.exitCode, new TextDecoder().decode(parsed.stderr as Uint8Array)]).toEqual([
      1,
      line + hint,
    ])
  })
})

it.each([
  ['', '4'],
  ['-b', '6'],
  ['--bytes', '6'],
  ['--apparent-size', '1'],
  ['-k', '4'],
  ['-m', '1'],
  ['-B1', '4096'],
  ['--block-size=K', '4K'],
  ['-BKB', '5kB'],
  ['-BKiB', '4KiB'],
  ['-b -k', '1'],
  ['-k -b', '6'],
  ['-k -b -k', '1'],
  ['-bkb', '6'],
  ['-B1 -h -B1024', '4'],
  ['-k --human-readable', '4.0K'],
  ['--summarize --bytes', '6'],
  ['--dereference --no-dereference --bytes', '6'],
])('du GNU units and long aliases %s', async (options, expected) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('printf abcdef > /data/f')
    const result = await ws.shell(`du ${options} /data/f`)
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stderr)).toBe('')
    expect(DEC.decode(result.stdout)).toBe(`${expected}\t/data/f\n`)
  } finally {
    await ws.close()
  }
})

it('du rounds rows after summing', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('mkdir /data/d; printf a > /data/d/a; printf b > /data/d/b')
    const result = await ws.shell('du --all --total -B4 --apparent-size /data/d')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('1\t/data/d/a\n1\t/data/d/b\n1\t/data/d\n1\ttotal\n')
    const blocks = await ws.shell('du --all --total -B4 /data/d')
    expect(DEC.decode(blocks.stdout)).toBe(
      '1024\t/data/d/a\n1024\t/data/d/b\n3072\t/data/d\n3072\ttotal\n',
    )
    for (const [size, count] of [
      [0, 0],
      [1024, 1],
      [1025, 2],
    ] satisfies [number, number][]) {
      await ws.shell(size ? `printf '%${String(size)}s' x > /data/f` : ': > /data/f')
      const row = await ws.shell('du -k --apparent-size /data/f')
      expect(DEC.decode(row.stdout)).toBe(`${String(count)}\t/data/f\n`)
    }
  } finally {
    await ws.close()
  }
})

it('du orders human units and validates each block size', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("printf '%1025s' x > /data/f")
    for (const [options, expected] of [
      ['-k -h', '1.1K'],
      ['-h -k', '2'],
      ['-B0x10', '65'],
      ['-B010', '129'],
    ] satisfies [string, string][]) {
      const result = await ws.shell(`du --apparent-size ${options} /data/f`)
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toBe(`${expected}\t/data/f\n`)
    }
    const refused = await ws.shell('du -B0 -b /data/f')
    expect(refused.exitCode).toBe(1)
    expect(DEC.decode(refused.stderr)).toBe("du: invalid -B argument '0'\n")
  } finally {
    await ws.close()
  }
})

it('du long link aliases keep last option order', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('printf abcdef > /data/target; ln -s /data/target /data/link')
    for (const [options, expected] of [
      ['--no-dereference --dereference', '6'],
      ['--dereference --no-dereference', '12'],
      ['-L --no-dereference --dereference', '6'],
    ] satisfies [string, string][]) {
      const result = await ws.shell(`du --bytes ${options} /data/link`)
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toBe(`${expected}\t/data/link\n`)
    }
  } finally {
    await ws.close()
  }
})

it.each([
  ['3', '6004799503160662'],
  ['18014398509481983', '2'],
])('du large byte totals keep exact units %s', async (unit, expected) => {
  const total = 18014398509481984
  const [size, entries] = backend({ '/dir/f': total })
  const parsed = parseFlags(ctx({ block_size: unit, all: true, total: true, apparent_size: true }))
  if (parsed instanceof IOResult) throw new Error('du refused a block size')
  const out = await du([spec('/dir', 'dir')], parsed, size, entries)
  expect(DEC.decode(out.stdout)).toBe(
    `${expected}\t/dir/f\n${expected}\t/dir\n${expected}\ttotal\n`,
  )
  expect(DEC.decode(out.stderr)).toBe('')
  expect(out.exitCode).toBe(0)
  expect(out.records?.map((record) => record.size ?? null)).toEqual([null, total])
})

it('du leaves no time of an earlier operand in a later one', async () => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell(
      "printf x > /d/skip; touch -d '2030-01-01' /d/skip; printf y > /d/keep; touch -d '2020-01-01' /d/keep",
    )
    const result = await ws.shell('cd /; du --time --time-style=+%Y --exclude=/d/skip d/skip /d')
    const rows = DEC.decode(result.stdout).trimEnd().split('\n')
    expect(rows[0]?.split('\t').slice(1)).toEqual(['2030', 'd/skip'])
    expect(rows.at(-1)?.endsWith('\t/d')).toBe(true)
    expect(rows.at(-1)).not.toContain('2030')
  } finally {
    await ws.close()
  }
})

it('du keeps a listed name a profile hides and denies missing', async () => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("printf x > /d/s; printf '/d/s\\0' > /d/l")
    ws.createSession('agent', {
      profile: SessionProfile({
        paths: { hide: ['/d/s'] },
        commands: { '*': { decision: 'deny', reason: 'no', paths: ['/d/s'] } },
      }),
    })
    const io = await ws.shell('du --files0-from=/d/l', { sessionId: 'agent' })
    expect(io.exitCode).toBe(1)
    expect(io.stderrText).toBe("du: cannot access '/d/s': No such file or directory\n")
  } finally {
    await ws.close()
  }
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_du.py.
it.each([
  ['printf 12345 > f; du -b f', '5\tf\n', '', 0],
  ['printf 12345 > f; du --apparent-size --block-size=1 f', '5\tf\n', '', 0],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -ab d/e/f', '5\td/e/f\n', '', 0],
  ['printf 12345 > f; printf 123 > g; du -cb f g', '5\tf\n3\tg\n8\ttotal\n', '', 0],
  ['du nope; echo rc=$?', 'rc=1\n', "du: cannot access 'nope': No such file or directory\n", 0],
  ['printf 12345 > f; du -bh f', '5\tf\n', '', 0],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -b --max-depth=0 d/e/f', '5\td/e/f\n', '', 0],
  ['printf 12345 > f; ln -s f l; du -bL l', '5\tl\n', '', 0],
  ['printf 12345 > f; du -sb f', '5\tf\n', '', 0],
  ['printf 12345 > f; du -b --exclude=f f; echo rc=$?', 'rc=0\n', '', 0],
  ['printf 12345 > f; du -b0 f | od -c | head -1', '0000000   5  \\t   f  \\0\n', '', 0],
  [
    'printf 12345 > f; du --bogus f; echo rc=$?',
    'rc=1\n',
    "du: unrecognized option '--bogus'\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'printf 12345 > f; du -b --max-depth=x f; echo rc=$?',
    'rc=1\n',
    "du: invalid maximum depth 'x'\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -ab d | sort -k2',
    '6\td\n5\td/e\n5\td/e/f\n1\td/g\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -b d | sort -k2',
    '6\td\n5\td/e\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -sb d', '6\td\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -b --max-depth=1 d | sort -k2',
    '6\td\n5\td/e\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -bd 0 d', '6\td\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -ab --exclude=g d | sort -k2',
    '5\td\n5\td/e\n5\td/e/f\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; printf 'g\\n' > ex; du -ab --exclude-from=ex d | sort -k2",
    '5\td\n5\td/e\n5\td/e/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -ab -X nope d; echo rc=$?',
    'rc=1\n',
    "du: nope: No such file or directory\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -Sb d | sort -k2',
    '1\td\n5\td/e\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -ab --threshold=2 d | sort -k2',
    '6\td\n5\td/e\n5\td/e/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -ab --threshold=-2 d | sort -k2',
    '1\td/g\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -ab -t x d; echo rc=$?',
    'rc=1\n',
    "du: invalid -t argument 'x'\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du --inodes d | sort -k2',
    '4\td\n2\td/e\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du --inodes -a d | sort -k2',
    '4\td\n2\td/e\n1\td/e/f\n1\td/g\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du --inodes -s d', '4\td\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -cb d/g d/e/f',
    '1\td/g\n5\td/e/f\n6\ttotal\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -bc d d | sort -k2',
    '6\td\n5\td/e\n6\ttotal\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -bl d d | sort -k2',
    '6\td\n6\td\n5\td/e\n5\td/e\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -b d d/e | sort -k2',
    '6\td\n5\td/e\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; printf 'd/g\\0d/e/f\\0' > list; du -b --files0-from=list",
    '1\td/g\n5\td/e/f\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; printf 'd/g\\0\\0' > list; du -b --files0-from=list; echo rc=$?",
    '1\td/g\nrc=1\n',
    'du: list:2: invalid zero-length file name\n',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; printf -- '-\\0' | du -b --files0-from=-; echo rc=$?",
    'rc=1\n',
    "du: when reading file names from stdin, no file name of '-' allowed\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -b --files0-from=nope; echo rc=$?',
    'rc=1\n',
    "du: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; printf 'd/g\\0' > list; du -b --files0-from=list d; echo rc=$?",
    'rc=1\n',
    "du: extra operand 'd'\nfile operands cannot be combined with --files0-from\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -b --files0-from=d; echo rc=$?',
    'rc=1\n',
    'du: d: read error: Is a directory\n',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -bs --max-depth=1 d; echo rc=$?',
    'rc=1\n',
    "du: warning: summarizing conflicts with --max-depth=1\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -b nope d/g; echo rc=$?',
    '1\td/g\nrc=1\n',
    "du: cannot access 'nope': No such file or directory\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -B1 -a d | sort -k2',
    '16384\td\n8192\td/e\n4096\td/e/f\n4096\td/g\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -B K -s --apparent-size d',
    '1K\td\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -B x d; echo rc=$?',
    'rc=1\n',
    "du: invalid -B argument 'x'\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -k --apparent-size -s d',
    '1\td\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -m --apparent-size -s d',
    '1\td\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du --si --apparent-size -s d',
    '6\td\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -h --apparent-size -s d',
    '6\td\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; touch -d '2000-01-02 03:04' d/e/f d/e d/g d; du -ab --time d | sort -k3",
    '5\t2000-01-02 03:04\td\n5\t2000-01-02 03:04\td/e\n5\t2000-01-02 03:04\td/e/f\n0\t2000-01-02 03:04\td/g\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; touch -d '2000-01-02 03:04' d/e/f d/e d/g d; du -sb --time --time-style=+%Y d",
    '5\t2000\td\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; touch -d '2000-01-02 03:04' d/e/f d/e d/g d; du -sb --time --time-style=full-iso d",
    '5\t2000-01-02 03:04:00.000000000 +0000\td\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; touch -d '2000-01-02 03:04' d/e/f d/e d/g d; du -sb --time --time-style=iso d",
    '5\t2000-01-02\td\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf 12345 > d/e/f; touch -d '2000-01-02 03:04' d/e/f d/e d/g d; du -sb --time --time-style=long-iso d",
    '5\t2000-01-02 03:04\td\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -sb --time=atime d | cut -f1', '5\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du -sb --time=bogus d; echo rc=$?',
    'rc=1\n',
    "du: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du -sb --time-style=bogus --time d; echo rc=$?',
    'rc=1\n',
    "du: invalid argument 'bogus' for 'time style'\nValid arguments are:\n  - 'full-iso'\n  - 'long-iso'\n  - 'iso'\nTry 'du --help' for more information.\n",
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -b -x d | sort -k2', '5\td\n5\td/e\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; ln -s e d/l; du -abP d | sort -k2',
    '6\td\n5\td/e\n5\td/e/f\n1\td/l\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; ln -s d l; du -bH l', '5\tl/e\n5\tl\n', '', 0],
  ['mkdir -p d/e; printf 12345 > d/e/f; ln -s d l; du -bD l', '5\tl/e\n5\tl\n', '', 0],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -b d/e/f d/e/f', '5\td/e/f\n', '', 0],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -bl d/e/f d/e/f', '5\td/e/f\n5\td/e/f\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du -s -a d; echo rc=$?',
    'rc=1\n',
    "du: cannot both summarize and show all entries\nTry 'du --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du -ab --null d | od -c | tail -2 | head -1',
    '0000020   d  \\0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; cd d; du -ab | sort -k2',
    '5\t.\n5\t./e\n5\t./e/f\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf 12345 > d/e/f; du -ab d/ | sort -k2', '5\td/\n5\td/e\n5\td/e/f\n', '', 0],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du -ab ./d | sort -k2',
    '5\t./d\n5\t./d/e\n5\t./d/e/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du -b --summarize --total d d/e',
    '5\td\n5\ttotal\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf 12345 > d/e/f; du --apparent-size --inodes -s d',
    '3\td\n',
    'du: warning: options --apparent-size and -b are ineffective with --inodes\n',
    0,
  ],
  ['printf abc > f; du -bL /dev/stdin < f; echo rc=$?', '3\t/dev/stdin\nrc=0\n', '', 0],
  ['printf abc > f; du -bD /dev/stdin < f; echo rc=$?', '3\t/dev/stdin\nrc=0\n', '', 0],
  // du's option loop goes on past each word getopt refuses: each is
  // reported in turn with a bad depth, a bad -t, -B or --time ends the
  // loop, and the hint follows.
  [
    'du --all=x --nope',
    '',
    "du: option '--all' doesn't allow an argument\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --ex --nope',
    '',
    "du: option '--ex' is ambiguous; possibilities: '--exclude' '--exclude-from'\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --exclude',
    '',
    "du: option '--exclude' requires an argument\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --max-depth=1 --nope',
    '',
    "du: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --max-depth=x --nope',
    '',
    "du: invalid maximum depth 'x'\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --nope --bogus',
    '',
    "du: unrecognized option '--nope'\ndu: unrecognized option '--bogus'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --nope --exclude',
    '',
    "du: unrecognized option '--nope'\ndu: option '--exclude' requires an argument\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --nope --time=bogus',
    '',
    "du: unrecognized option '--nope'\ndu: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\nTry 'du --help' for more information.\n",
    1,
  ],
  ['du --nope -B x', '', "du: unrecognized option '--nope'\ndu: invalid -B argument 'x'\n", 1],
  [
    'du --nope -d',
    '',
    "du: unrecognized option '--nope'\ndu: option requires an argument -- 'd'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --nope -d x',
    '',
    "du: unrecognized option '--nope'\ndu: invalid maximum depth 'x'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --nope -s -a',
    '',
    "du: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --time-style=bogus --nope',
    '',
    "du: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --time-style=bogus --time --nope',
    '',
    "du: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --time=atime --nope',
    '',
    "du: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --time=bogus --nope',
    '',
    "du: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --time=bogus -d',
    '',
    "du: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\nTry 'du --help' for more information.\n",
    1,
  ],
  ['du -B x --nope', '', "du: invalid -B argument 'x'\n", 1],
  [
    'du -d',
    '',
    "du: option requires an argument -- 'd'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -d x --exclude',
    '',
    "du: invalid maximum depth 'x'\ndu: option '--exclude' requires an argument\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -d x --nope',
    '',
    "du: invalid maximum depth 'x'\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -d x --nope --time=bogus',
    '',
    "du: invalid maximum depth 'x'\ndu: unrecognized option '--nope'\ndu: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -d x --nope a',
    '',
    "du: invalid maximum depth 'x'\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -d x --time=bogus',
    '',
    "du: invalid maximum depth 'x'\ndu: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -d x -d y --nope',
    '',
    "du: invalid maximum depth 'x'\ndu: invalid maximum depth 'y'\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  ['du -d x -t y --nope', '', "du: invalid maximum depth 'x'\ndu: invalid -t argument 'y'\n", 1],
  [
    'du -d x -y',
    '',
    "du: invalid maximum depth 'x'\ndu: invalid option -- 'y'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -s -a --nope',
    '',
    "du: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  ['du -t x --nope', '', "du: invalid -t argument 'x'\n", 1],
  ['du -y', '', "du: invalid option -- 'y'\nTry 'du --help' for more information.\n", 1],
  [
    'du -X missing --nope',
    '',
    "du: missing: No such file or directory\ndu: unrecognized option '--nope'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du --nope -X missing',
    '',
    "du: unrecognized option '--nope'\ndu: missing: No such file or directory\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -X missing -d x',
    '',
    "du: missing: No such file or directory\ndu: invalid maximum depth 'x'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    "printf 'x\\n' > p; du --nope -X missing -X p --bogus -X m2",
    '',
    "du: unrecognized option '--nope'\ndu: missing: No such file or directory\ndu: unrecognized option '--bogus'\ndu: m2: No such file or directory\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -X missing -t y',
    '',
    "du: missing: No such file or directory\ndu: invalid -t argument 'y'\n",
    1,
  ],
  [
    'du -ydx',
    '',
    "du: invalid option -- 'y'\ndu: invalid maximum depth 'x'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -yz',
    '',
    "du: invalid option -- 'y'\ndu: invalid option -- 'z'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -yd',
    '',
    "du: invalid option -- 'y'\ndu: option requires an argument -- 'd'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -ydxz',
    '',
    "du: invalid option -- 'y'\ndu: invalid maximum depth 'xz'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -y- --bogus',
    '',
    "du: invalid option -- 'y'\ndu: invalid option -- '-'\ndu: unrecognized option '--bogus'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -y-d x',
    '',
    "du: invalid option -- 'y'\ndu: invalid option -- '-'\ndu: invalid maximum depth 'x'\nTry 'du --help' for more information.\n",
    1,
  ],
  [
    'du -y-',
    '',
    "du: invalid option -- 'y'\ndu: invalid option -- '-'\nTry 'du --help' for more information.\n",
    1,
  ],
  ["printf 'x\\n' | du -B bogus -X -", '', "du: invalid -B argument 'bogus'\n", 1],
  [
    'mkdir dd; du -X - -X missing < dd',
    '',
    "du: -: Is a directory\ndu: missing: No such file or directory\nTry 'du --help' for more information.\n",
    1,
  ],
  ["printf 'x\\n' | du -X - -B bogus", '', "du: invalid -B argument 'bogus'\n", 1],
  [
    'du -X missing -B bogus -X m2',
    '',
    "du: missing: No such file or directory\ndu: invalid -B argument 'bogus'\n",
    1,
  ],
  [
    'du -X missing -d x -X m2 -t y -X m3',
    '',
    "du: missing: No such file or directory\ndu: invalid maximum depth 'x'\ndu: m2: No such file or directory\ndu: invalid -t argument 'y'\n",
    1,
  ],
  [
    "mkdir -p d/s; printf '%0100d' 1 > d/f; printf '%0100d' 1 > d/s/g; du -b --apparent-size -a d/s d; du --inodes -s d/s d; du -s -b d d/s",
    '100\td/s/g\n100\td/s\n100\td/f\n100\td\n2\td/s\n2\td\n200\td\n',
    '',
    0,
  ],
  [
    'mkdir d; touch d/f; du --inodes --apparent-size -a d; du -d 0 --inodes -h d',
    '1\td/f\n2\td\n2\td\n',
    'du: warning: options --apparent-size and -b are ineffective with --inodes\n',
    0,
  ],
])('answers %s as GNU coreutils does', async (line, stdout, stderr, status) => {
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_du.py.
it.each([
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; du -a | sort; echo rc=$?',
    '4\t./d\n8\t.\nrc=0\n',
    "du: cannot read directory './d': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; du d; echo rc=$?',
    '4\td\nrc=1\n',
    "du: cannot read directory 'd': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; du -s d; echo rc=$?',
    '4\td\nrc=1\n',
    "du: cannot read directory 'd': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; du d/e; echo rc=$?',
    'rc=1\n',
    "du: cannot access 'd/e': Permission denied\n",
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

// A caller's flags may hold a depth as an integer, which du's scan reads as the
// digits a line would have typed. Mirrors test_du.py.
it('reads an integer depth as its digits', () => {
  const parsed = parseFlags({
    stdin: null,
    flags: { max_depth: 1 },
    cwd: PathSpec.fromStrPath('/'),
  })
  if (parsed instanceof IOResult) throw new Error('du refused its flags')
  expect(parsed.maxDepth).toBe(1)
})

// GNU du sets the clock at each --time, one with no word to the modification
// time (coreutils 9.7: `du --time=atime --time f` shows f's mtime), and still
// checks the word before it. Mirrors test_du.py.
it('reads a bare --time after a word as the modification time', () => {
  const read = (argv: string[]) =>
    parseFlags({
      stdin: null,
      flags: parseLineFlags(argv, specOf('du'), 'du', '/').flagKwargs,
      cwd: PathSpec.fromStrPath('/'),
    })
  const parsed = read(['--time=atime', '--time'])
  if (parsed instanceof IOResult) throw new Error('du refused its flags')
  expect(parsed.time).toBe('mtime')
  const refused = read(['--time=bogus', '--time'])
  expect(refused instanceof IOResult ? refused.exitCode : null).toBe(1)
})

// GNU du's loop stops at a bad -B before it comes to a later `-X -`, so an open
// pipe never holds up the refusal (coreutils 9.7). Mirrors test_du.py.
it('refuses a bad block size before it reads stdin', async () => {
  const refused = await readFlags(
    {
      stdin: null,
      flags: parseLineFlags(['-B', 'bogus', '-X', '-'], specOf('du'), 'du', '/').flagKwargs,
      cwd: PathSpec.fromStrPath('/'),
    },
    (path) => {
      throw new Error(`read ${path.rawPath}`)
    },
  )
  if (!(refused instanceof IOResult)) throw new Error('du took a bad block size')
  expect([new TextDecoder().decode(refused.stderr as Uint8Array), refused.exitCode]).toEqual([
    "du: invalid -B argument 'bogus'\n",
    1,
  ])
})

// GNU du's loop reads each -X file where it was typed and ends at a bad -B, so
// a file typed after it is never opened (a FIFO there would hold up the
// refusal) and one typed before it is (coreutils 9.7). Mirrors test_du.py.
const BLOCK_SIZE_ORDERS: [string[], string[]][] = [
  [['-B', 'bogus', '-X', 'p'], []],
  [['-X', 'p', '-B', 'bogus'], ['p']],
]

it.each(BLOCK_SIZE_ORDERS)('ends the -X reads after a bad block size: %j', async (argv, opened) => {
  const read: string[] = []
  const refused = await readFlags(
    {
      stdin: null,
      flags: parseLineFlags(argv, specOf('du'), 'du', '/').flagKwargs,
      cwd: PathSpec.fromStrPath('/'),
    },
    (path: PathSpec) => {
      read.push(path.rawPath)
      return yieldBytes(new TextEncoder().encode('x\n'))
    },
  )
  if (!(refused instanceof IOResult)) throw new Error('du took a bad block size')
  expect([new TextDecoder().decode(refused.stderr as Uint8Array), refused.exitCode, read]).toEqual([
    "du: invalid -B argument 'bogus'\n",
    1,
    opened,
  ])
})

it.each(BLOCK_SIZE_ORDERS)(
  'ends the -X reads after a bad block size before a refused word: %j',
  async (argv, opened) => {
    const read: string[] = []
    const refused = await loopOptionError(
      'du',
      parseLineFlags([...argv, '--nope'], specOf('du'), 'du', '/'),
      {
        stdin: null,
        flags: {},
        cwd: PathSpec.fromStrPath('/'),
        vfs: {
          read: (path: PathSpec) => {
            read.push(path.rawPath)
            return Promise.resolve(new TextEncoder().encode('x\n'))
          },
        } as never,
      },
      (path) => Promise.reject(new Error(`expanded ${path.rawPath}`)),
    )
    expect([
      refused === null ? null : new TextDecoder().decode(refused[0]),
      refused?.[1],
      read,
    ]).toEqual(["du: invalid -B argument 'bogus'\n", 1, opened])
  },
)
