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
import { enoent } from '../../../errors/fs.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import type { Policy } from '../../../policy/base.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import type { Action, VfsContext } from '../../../policy/types.ts'
import { openStreamSync } from '../../../rs/stream.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import {
  CapacityState,
  ContentType,
  DEVICE_NUMBERS_KEY,
  FileStat,
  FileType,
  LINK_TARGET_KEY,
  MountMode,
  PathSpec,
} from '../../../types.ts'
import { DIR_SIZE } from '../../../utils/stat_view.ts'
import { VFS } from '../../../vfs/base.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Files } from '../../../workspace/files.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { type Context } from '../../config.ts'
import { statGeneric } from './stat.ts'
import { FaultRAM } from '../../../test-utils.ts'

const MTIME = '2026-01-02T15:30:45Z'
const MTIME_SHOWN = '2026-01-02 15:30:45.000000000 +0000'
const MTIME_EPOCH = '1767367845'
const DEC = new TextDecoder()

function fs(
  overrides: Partial<NonNullable<ConstructorParameters<typeof FileStat>[0]>> = {},
): FileStat {
  // A content shape rides only on a regular file; an override that picks
  // another kind drops it, the way a backend never reports one for a
  // directory or link.
  const type = overrides.type ?? FileType.FILE
  return new FileStat({
    name: 'f.txt',
    size: 6,
    modified: MTIME,
    type,
    ...(type === FileType.FILE ? { content: ContentType.TEXT } : {}),
    ...overrides,
  })
}

function ctx(fmt: string): Context {
  return {
    stdin: null,
    flags: { format: fmt },
    cwd: PathSpec.fromStrPath('/'),
  }
}

async function render(fmt: string, s: FileStat): Promise<string> {
  const [out, io] = await statGeneric([PathSpec.fromStrPath('/data/f.txt')], ctx(fmt), () =>
    Promise.resolve(s),
  )
  expect(io.exitCode).toBe(0)
  return DEC.decode(await materialize(out)).replace(/\n$/, '')
}

// Like render, but for a custom operand path and keeping the trailing newline
// (used to assert %N quoting byte-for-byte).
async function renderNamed(fmt: string, name: string): Promise<string> {
  const [out] = await statGeneric([PathSpec.fromStrPath(name)], ctx(fmt), () =>
    Promise.resolve(fs()),
  )
  return DEC.decode(await materialize(out))
}

function linkFs(target: string): FileStat {
  return fs({ type: FileType.SYMLINK, extra: { [LINK_TARGET_KEY]: target } })
}

// Pinned against GNU coreutils 9.7 on debian:stable-slim under LC_ALL=C.
// Single quotes are the rule; a name whose only awkward character is an
// apostrophe reads better in double quotes and GNU renders that one case that
// way, but any other shell character (or an unprintable one, a byte past
// ASCII included) sends it back to single quotes. Mirrors test_stat.py.
const GNU_QUOTED: [string, string][] = [
  ["a'b", '"a\'b"'],
  ["a'b$c", "'a'\\''b$c'"],
  ['a\tb', "'a'$'\\t''b'"],
  // A leading escape keeps the empty quotes; a trailing one does not.
  ['\ta', "''$'\\t''a'"],
  ['café', "'caf'$'\\303\\251'"],
  ["a'béc", "'a'\\''b'$'\\303\\251''c'"],
]

class OverlayRAMVFS extends RAMVFS {
  static {
    // No setattr of its own, as an API backend with no attribute slot:
    // attrs land in the namespace overlay.
    Object.defineProperty(
      this.prototype,
      'setattr',
      Object.getOwnPropertyDescriptor(VFS.prototype, 'setattr') ?? {},
    )
  }
}

async function run(ws: Workspace, cmd: string): Promise<[number, string, string]> {
  const r = await ws.shell(cmd)
  return [r.exitCode, r.stdoutText, r.stderrText]
}

describe('stat -c directive formatting', () => {
  // A directory is DIR_SIZE whatever the backend put in size: null for a
  // synthetic one, a subtree total for a Graph folder. A file keeps its own
  // size, None when unknown.
  it('sizes a directory in the default record as %s does', async () => {
    const plain = { ...ctx(''), flags: {} }
    const cases: [FileStat, string][] = [
      [fs({ type: FileType.DIRECTORY, size: null }), `  Size: ${String(DIR_SIZE)} `],
      [fs({ type: FileType.DIRECTORY, size: 123456 }), `  Size: ${String(DIR_SIZE)} `],
      [fs({ size: null }), '  Size: - '],
      [fs({ type: FileType.FIFO, size: null }), '  Size: 0 '],
    ]
    for (const [s, want] of cases) {
      const [out, io] = await statGeneric([PathSpec.fromStrPath('/data/f.txt')], plain, () =>
        Promise.resolve(s),
      )
      expect(io.exitCode).toBe(0)
      expect(DEC.decode(await materialize(out))).toContain(want)
    }
  })

  // No mode is GNU's 0644 file default, as ls -l falls back to; a special bit
  // keeps the high octal digit and renders as s/S/t/T. A FIFO carries its own
  // type bits, rw------- by default (GNU: `stat -L -c '%a %A %f' <(true)`).
  // Mirrors test_stat.py.
  it.each([
    [fs({ mode: null }), '644 -rw-r--r-- 81a4'],
    [fs({ mode: 0o4644 }), '4644 -rwSr--r-- 89a4'],
    [fs({ type: FileType.DIRECTORY, size: null, mode: null }), '755 drwxr-xr-x 41ed'],
    [fs({ type: FileType.FIFO, size: null, mode: null }), '600 prw------- 1180'],
    [fs({ type: FileType.FIFO, size: null, mode: 0o4755 }), '4755 prwsr-xr-x 19ed'],
  ])('renders the mode directives of %j', async (stat, want) => {
    expect(await render('%a %A %f', stat)).toBe(want)
  })

  it('parses printf flags/width/precision, not as the directive', async () => {
    expect(await render('%04a', fs({ mode: 0o644 }))).toBe('0644')
    expect(await render('%#a', fs({ mode: 0o4755 }))).toBe('04755')
    expect(await render('%-8a|', fs({ mode: 0o4755 }))).toBe('4755    |')
    expect(await render('%6s', fs({ size: 1 }))).toBe('     1')
    expect(await render('%-6s|', fs({ size: 1 }))).toBe('1     |')
    expect(await render('%5i', fs())).toBe('    ?')
    expect(await render('%.3F', fs())).toBe('reg')
  })

  it('pads an id to its precision and cuts a name to it', async () => {
    const root = fs({ uid: 0, gid: 0 })
    expect(await render('[%.5u] [%.5g] [%.2U:%.2G]', root)).toBe('[00000] [00000] [ro:ro]')
    expect(await render('[%.0u] [%08u] [%08.3u]', root)).toBe('[] [00000000] [     000]')
    expect(await render('[%.2U] [%.5u]', fs({ uid: 1000 }))).toBe('[UN] [01000]')
  })

  it('counts bytes for a precision and a width', async () => {
    expect(await renderNamed('[%.2n] [%.3n] [%-8n]', 'équipe')).toBe('[é] [éq] [équipe ]\n')
    const [out] = await statGeneric([PathSpec.fromStrPath('équipe')], ctx('[%.1n]'), () =>
      Promise.resolve(fs()),
    )
    expect([...(await materialize(out))]).toEqual([0x5b, 0xc3, 0x5d, 0x0a])
  })

  it('prints nothing for a field past INT_MAX', async () => {
    expect(await render('a%.2147483648ub', fs())).toBe('ab')
    expect(await render('[%4294967296n] [%.2147483648U]', fs())).toBe('[] []')
    expect(await render(`a%.${'0'.repeat(5000)}5ub`, fs({ uid: 0 }))).toBe('a00000b')
  })

  it.each(GNU_QUOTED)('shell-quotes %N safely: %j', async (name, quoted) => {
    expect(await renderNamed('%N', name)).toBe(quoted + '\n')
  })

  it('quotes a link target by the same rule', async () => {
    expect(await render('%N', linkFs("a'b$c"))).toBe("'/data/f.txt' -> 'a'\\''b$c'")
    expect(await render('%N', linkFs("a'b"))).toBe("'/data/f.txt' -> \"a'b\"")
    expect(await render('%N', linkFs('a\tb'))).toBe("'/data/f.txt' -> 'a'$'\\t''b'")
  })

  it('renders owner directives, the session root outside a workspace', async () => {
    const owned = fs({ uid: 1000, gid: 65534 })
    expect(await render('%u %U %g %G', owned)).toBe('1000 UNKNOWN 65534 nogroup')
    expect(await render('%u %U %g %G', fs({ uid: null, gid: null }))).toBe('0 root 0 root')
  })

  it('renders time directives and epochs', async () => {
    const s = fs({ modified: MTIME, ctime: MTIME, atime: '2026-03-04T05:06:07Z' })
    expect(await render('%y', s)).toBe(MTIME_SHOWN)
    expect(await render('%Y', s)).toBe(MTIME_EPOCH)
    expect(await render('%z', s)).toBe(MTIME_SHOWN)
    expect(await render('%Z', s)).toBe(MTIME_EPOCH)
    expect(await render('%x', s)).toBe('2026-03-04 05:06:07.000000000 +0000')
    expect(await render('%X', s)).toBe('1772600767')
  })

  it('falls back atime to mtime when absent', async () => {
    const s = fs({ modified: MTIME, ctime: MTIME, atime: null })
    expect(await render('%x', s)).toBe(MTIME_SHOWN)
    expect(await render('%X', s)).toBe(MTIME_EPOCH)
  })

  it('renders structural constants', async () => {
    expect(await render('%B', fs())).toBe('512')
    expect(await render('%r %R %t %T', fs())).toBe('0 0 0 0')
  })

  it('renders character-device number directives', async () => {
    const device = fs({
      type: FileType.CHAR_DEVICE,
      extra: { [DEVICE_NUMBERS_KEY]: [1, 3] },
    })
    expect(await render('%r %R %t %T %Hr %Lr', device)).toBe('259 103 1 3 1 3')
  })

  it('splits the mount device as glibc major(3) and minor(3) do', async () => {
    // High bits in both halves, past the 32 a bitwise operator keeps.
    const onMount = fs({ dev: 0x123456789abc })
    expect(await render('%d %D %Hd %Ld %08Ld', onMount)).toBe(
      '20015998343868 123456789abc 6298 591751100 591751100',
    )
    expect((await defaultLines(onMount))[2]).toBe(
      'Device: 6298,591751100\tInode: ?           Links: 1',
    )
  })

  it('renders "?" for unbacked and unknown directives', async () => {
    for (const spec of ['%i', '%d', '%D', '%m', '%C', '%q']) {
      expect(await render(spec, fs())).toBe('?')
    }
  })

  it('counts links and blocks as ext4 allocates them', async () => {
    expect(await render('%h %b %B %o', fs({ size: 6 }))).toBe('1 8 512 4096')
    expect(await render('%h %b', fs({ size: 0 }))).toBe('1 0')
    expect(await render('%h %b', fs({ size: 6, nlink: 3, blocks: 24 }))).toBe('3 24')
    expect(await render('%h %b', fs({ type: FileType.SYMLINK, size: 1 }))).toBe('1 0')
    expect(await render('%b', fs({ type: FileType.SYMLINK, size: 60 }))).toBe('8')
    expect(await render('%s %b', fs({ size: null }))).toBe('- ?')
  })

  it('handles long incomplete directives in linear time', async () => {
    const fmt = `%${'0'.repeat(10_000)}!`
    expect(await render(fmt, fs())).toBe('?')
  })

  it('counts a quota in 1K blocks under -f', async () => {
    const capacity = {
      state: CapacityState.QUOTA,
      total: 40960,
      used: 16384,
      available: 12288,
      inodes: 100,
      inodesUsed: 40,
      inodesFree: 50,
    }
    const dispatch: DispatchFn = () => Promise.resolve([['disk', capacity], new IOResult()])
    const quota = {
      ...ctx('%T %S %b %f %a %c %d %i %5l|'),
      flags: { format: '%T %S %b %f %a %c %d %i %5l|', file_system: true },
      vfs: new Files(dispatch, null, null, { logOps: false }),
    }
    const [out, io] = await statGeneric([PathSpec.fromStrPath('/data/f.txt')], quota, () =>
      Promise.resolve(fs()),
    )
    expect(io.exitCode).toBe(0)
    expect(DEC.decode(await materialize(out))).toBe('disk 1024 40 24 12 100 60 ?     ?|\n')
  })

  it('knows no file system under -f without a workspace', async () => {
    const bare = {
      ...ctx(''),
      flags: { format: '%n %T %b %05c', file_system: true },
    }
    const [out] = await statGeneric([PathSpec.fromStrPath('/data/f.txt')], bare, () =>
      Promise.resolve(fs()),
    )
    expect(DEC.decode(await materialize(out))).toBe('/data/f.txt - -     -\n')
  })

  it('reports missing operand', async () => {
    await expect(statGeneric([], ctx('%n'), () => Promise.resolve(fs()))).rejects.toThrow(
      "stat: missing operand\nTry 'stat --help' for more information.",
    )
  })

  // The first operand's answer comes last; the report still follows the
  // operands, the missing one's line in its place.
  it.each([
    ['stat', {}, "cannot statx '/data/gone'"],
    ['file_system', { file_system: true }, "cannot read file system information for '/data/gone'"],
  ] as const)('asks for its operands together (%s)', async (_case, flags, refusal) => {
    const names = ['/data/a', '/data/gone', '/data/c']
    const flight = { now: 0, peak: 0 }
    const slowStat = async (p: PathSpec): Promise<FileStat> => {
      flight.now += 1
      flight.peak = Math.max(flight.peak, flight.now)
      for (let turn = names.indexOf(p.virtual); turn < names.length; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      flight.now -= 1
      if (p.virtual === '/data/gone') throw enoent(p)
      return fs({ name: p.virtual.split('/').pop() ?? '' })
    }
    const [out, io] = await statGeneric(
      names.map((name) => PathSpec.fromStrPath(name)),
      { ...ctx('%n'), flags: { format: '%n', ...flags } },
      slowStat,
    )
    expect(DEC.decode(await materialize(out))).toBe('/data/a\n/data/c\n')
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([
      1,
      `stat: ${refusal}: No such file or directory\n`,
    ])
    expect(flight.peak).toBe(names.length)
  })
})

describe('stat -c workspace integration', () => {
  it('reflects overlay chmod/chown on a setattr-less backend', async () => {
    const vfs = new OverlayRAMVFS()
    vfs.store.files.set('/f.txt', new TextEncoder().encode('hello'))
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    await run(ws, 'chmod 600 /data/f.txt')
    await run(ws, 'chown 501:nogroup /data/f.txt')
    const [code, out] = await run(ws, 'stat -c "%a %u %g %G" /data/f.txt')
    expect(code).toBe(0)
    expect(out).toBe('600 501 65534 nogroup\n')
  })

  it('defaults owner to the profile', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/f.txt', new TextEncoder().encode('hello'))
    const ws = new Workspace(
      { '/data': vfs },
      {
        mode: MountMode.WRITE,
        profiles: { agent7: SessionProfile({}) },
        profile: 'agent7',
      },
    )
    const [code, out] = await run(ws, 'stat -c "%U:%G" /data/f.txt')
    expect(code).toBe(0)
    // The session's profile is both its user and its group.
    expect(out).toBe('agent7:agent7\n')
  })

  it('is root without a profile', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/f.txt', new TextEncoder().encode('hello'))
    const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
    const [code, out] = await run(ws, 'stat -c "%U:%G" /data/f.txt')
    expect(code).toBe(0)
    expect(out).toBe('root:root\n')
  })
})

it('renders GNU default layout with explicit unknown metadata', async () => {
  const info = fs({ size: null, modified: null, ctime: null })
  const [out] = await statGeneric(
    [PathSpec.fromStrPath('/data/f.txt')],
    { ...ctx(''), flags: {} },
    () => Promise.resolve(info),
  )
  expect(DEC.decode(await materialize(out))).toBe(
    '  File: /data/f.txt\n' +
      '  Size: -         \tBlocks: ?          IO Block: 4096   regular file\n' +
      'Device: ?\tInode: ?           Links: 1\n' +
      'Access: (0644/-rw-r--r--)  Uid: (    0/    root)   Gid: (    0/    root)\n' +
      'Access: -\nModify: -\nChange: -\n Birth: -\n',
  )
  expect(await render('%z %Z %w %W', info)).toBe('- 0 - 0')
  expect(await render('%z %Z %w %W', fs({ ctime: '2026-03-04T05:06:07Z', birthtime: MTIME }))).toBe(
    `2026-03-04 05:06:07.000000000 +0000 1772600767 ${MTIME_SHOWN} ${MTIME_EPOCH}`,
  )
})

async function defaultLines(s: FileStat): Promise<string[]> {
  const [out] = await statGeneric(
    [PathSpec.fromStrPath('/data/f.txt')],
    { ...ctx(''), flags: {} },
    () => Promise.resolve(s),
  )
  return DEC.decode(await materialize(out))
    .trimEnd()
    .split('\n')
}

it("renders the directives' times in GNU layout, identically across hosts", async () => {
  // The Access line is %x, which falls back to the mtime; a naive stamp is
  // UTC and an offset one is moved to UTC; the fraction is the digits the
  // stamp carries, so both hosts print the same line.
  const lines = await defaultLines(
    fs({
      modified: '2026-03-04T05:06:07.123456789',
      ctime: '2026-03-04T07:06:07.5+02:00',
      birthtime: '2026-03-04T05:06:07Z',
    }),
  )
  expect(lines.slice(4)).toEqual([
    'Access: 2026-03-04 05:06:07.123456789 +0000',
    'Modify: 2026-03-04 05:06:07.123456789 +0000',
    'Change: 2026-03-04 05:06:07.500000000 +0000',
    ' Birth: 2026-03-04 05:06:07.000000000 +0000',
  ])
  expect((await defaultLines(fs({ modified: 'not a time' })))[5]).toBe('Modify: -')
})

it('names a device type in the default layout', async () => {
  const lines = await defaultLines(
    fs({ type: FileType.CHAR_DEVICE, size: null, extra: { [DEVICE_NUMBERS_KEY]: [1, 3] } }),
  )
  expect(lines[1]?.endsWith('character special file')).toBe(true)
  expect(lines[2]).toBe('Device: ?\tInode: ?           Links: 1     Device type: 1,3')
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_stat.py.
it.each([
  [
    "printf a > f; mkdir d; stat -c '%n %s %F %a' f d",
    'f 1 regular file 644\nd 4096 directory 755\n',
    '',
    0,
  ],
  ["printf a > f; ln -s f l; stat -c '%N' l", "'l' -> 'f'\n", '', 0],
  ["printf a > f; ln -s f l; stat -L -c '%n %F' l", 'l regular file\n', '', 0],
  ['stat nope; echo rc=$?', 'rc=1\n', "stat: cannot statx 'nope': No such file or directory\n", 0],
  ["printf abc > f; stat --printf='%n:%s\\n' f", 'f:3\n', '', 0],
  ["printf a > f; chmod 640 f; stat -c '%A %a' f", '-rw-r----- 640\n', '', 0],
  ["printf 'abc' > f; stat -c '%s %n' f", '3 f\n', '', 0],
  ["printf 'abc' > f; stat -c '%F' f; mkdir d; stat -c '%F' d", 'regular file\ndirectory\n', '', 0],
  [
    ": > e; stat -c '%F %s' e; stat -c %F - < e; stat e | sed -n 2p; printf x > e; stat -c %F e",
    'regular empty file 0\nregular empty file\n  Size: 0         \tBlocks: 0          IO Block: 4096   regular empty file\nregular file\n',
    '',
    0,
  ],
  ["printf 'abc' > f; chmod 640 f; stat -c '%a %A' f", '640 -rw-r-----\n', '', 0],
  ["printf 'abc' > f; stat -c '%U %G %u %g' f", 'root root 0 0\n', '', 0],
  [
    "printf 'abc' > f; touch -d '2000-01-02 03:04:05' f; TZ=UTC stat -c '%y' f",
    '2000-01-02 03:04:05.000000000 +0000\n',
    '',
    0,
  ],
  [
    "printf 'abc' > f; touch -d '2000-01-02 03:04:05' f; stat -c '%Y %X' f | cut -d' ' -f1",
    '946782245\n',
    '',
    0,
  ],
  ["printf 'abc' > f; stat --printf='%s\\n' f", '3\n', '', 0],
  ["printf 'abc' > f; stat --printf='%s\\t%n\\\\n' f", '3\tf\\n', '', 0],
  ["printf 'abc' > f; stat -c '%%' f", '%\n', '', 0],
  ["printf 'abc' > f; stat -c '%q' f", '?\n', '', 0],
  ["printf 'abc' > f; ln -s f l; stat -c '%N' l", "'l' -> 'f'\n", '', 0],
  ["printf 'abc' > f; ln -s f l; stat -L -c '%F' l", 'regular file\n', '', 0],
  ["printf 'abc' > f; ln -s f l; stat -c '%F' l", 'symbolic link\n', '', 0],
  ['stat nope; echo rc=$?', 'rc=1\n', "stat: cannot statx 'nope': No such file or directory\n", 0],
  [
    "printf 'abc' > f; stat -c '%s' f nope; echo rc=$?",
    '3\nrc=1\n',
    "stat: cannot statx 'nope': No such file or directory\n",
    0,
  ],
  ["printf 'abc' > f; stat -t f | cut -d' ' -f1,2", 'f 3\n', '', 0],
  ["printf 'abc' > f; stat -c '%b %B' f", '8 512\n', '', 0],
  ["printf 'abc' > f; stat -c '%h' f", '1\n', '', 0],
  ["printf 'abc' > f; stat -c '%n' --terse f; echo rc=$?", 'f\nrc=0\n', '', 0],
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
// refusals; here the mount refuses the same calls instead. Mirrors test_stat.py.
it.each([
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; stat -c %n d/f; echo rc=$?',
    'rc=1\n',
    "stat: cannot statx 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; stat -c %n d/e; echo rc=$?',
    'rc=1\n',
    "stat: cannot statx 'd/e': Permission denied\n",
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: /dev/stdin is root's link to /proc/self/fd/0, and /dev/fd/0 the
// owner's link to what the descriptor has open, gone with none open.
it.each([
  [
    "stat -c '%N %F' /dev/stdin; echo rc=$?",
    "'/dev/stdin' -> '/proc/self/fd/0' symbolic link\nrc=0\n",
    '',
    0,
  ],
  [
    "stat -c '%N %F' /dev/fd/0 < /dev/null; echo rc=$?",
    "'/dev/fd/0' -> '/dev/null' symbolic link\nrc=0\n",
    '',
    0,
  ],
  [
    "echo hi > f; stat -c '%N %F' /dev/fd/0 < f; echo rc=$?",
    "'/dev/fd/0' -> '/data/f' symbolic link\nrc=0\n",
    '',
    0,
  ],
  [
    "stat -c '%N %F' /dev/fd/0 <&-; echo rc=$?",
    'rc=1\n',
    "stat: cannot statx '/dev/fd/0': No such file or directory\n",
    0,
  ],
] as [string, string, string, number][])(
  'stat sees the stdin names in %s as Linux links',
  async (line, stdout, stderr, status) => {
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
  },
)

describe('stat parity, escapes, memory limits, and dispatcher requests', () => {
  it('covers --printf vs -c, option orders, -t, escapes, NUL, and merged 2>&1 order', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const enc = new TextEncoder()
    try {
      await ws.shell('cd /data')
      await ws.shell('head -c 42 /dev/zero > a && printf hi > b')

      let io = await ws.shell("stat --printf='%n %s\\n' a")
      expect([io.stdout, io.stderr, io.exitCode]).toEqual([
        enc.encode('a 42\n'),
        new Uint8Array(),
        0,
      ])

      io = await ws.shell("stat -c '%n %s\\n' a")
      expect([io.stdout, io.stderr, io.exitCode]).toEqual([
        enc.encode('a 42\\n\n'),
        new Uint8Array(),
        0,
      ])

      io = await ws.shell("stat -t -c '%n' --printf='%s' a a")
      expect([DEC.decode(io.stdout), io.exitCode]).toEqual(['4242', 0])

      io = await ws.shell("stat --printf='%s' -c '%n' -t a a")
      expect([DEC.decode(io.stdout), io.exitCode]).toEqual(['a\na\n', 0])

      io = await ws.shell("stat --printf='\\x00\\0\\101\\377\\400\\xb\\45n%\\n' a")
      expect([[...io.stdout], io.stderr.byteLength, io.exitCode]).toEqual([
        [0, 0, 65, 255, 0, 11, 37, 110, 63, 110],
        0,
        0,
      ])

      io = await ws.shell("stat --printf='a\\xz\\' a")
      expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual([
        'axz\\',
        "stat: warning: unrecognized escape '\\x'\nstat: warning: backslash at end of format\n",
        0,
      ])

      io = await ws.shell("stat --printf='é%n\\q' a missing b")
      expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual([
        'éaqébq',
        "stat: warning: unrecognized escape '\\q'\n" +
          "stat: cannot statx 'missing': No such file or directory\n" +
          "stat: warning: unrecognized escape '\\q'\n",
        1,
      ])

      io = await ws.shell("stat --printf='é%n\\q' a missing b 2>&1")
      expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual([
        "éastat: warning: unrecognized escape '\\q'\nq" +
          "stat: cannot statx 'missing': No such file or directory\n" +
          "ébstat: warning: unrecognized escape '\\q'\nq",
        '',
        1,
      ])

      io = await ws.shell("stat --printf='' a missing")
      expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual([
        '',
        "stat: cannot statx 'missing': No such file or directory\n",
        1,
      ])
    } finally {
      await ws.close()
    }
  })

  it('handles edge directives, types, quoting, year-9999 times, non-ASCII owners, split feeds, and huge -f counts', async () => {
    expect(await renderNamed('[%.n] [%05.1n] [%05', '-abc')).toBe('[] [0000-] [%05\n')
    expect(await render('[%😀]', fs())).toBe('[?]')
    const [warnOut, warnIo] = await statGeneric(
      [PathSpec.fromStrPath('/data/a')],
      { stdin: null, flags: { printf: '\\😀' }, cwd: PathSpec.fromStrPath('/') },
      () => Promise.resolve(fs()),
    )
    expect([
      DEC.decode(await materialize(warnOut)),
      DEC.decode(await materialize(warnIo.stderr)),
      warnIo.exitCode,
    ]).toEqual(['😀', "stat: warning: unrecognized escape '\\😀'\n", 0])

    expect(await renderNamed('%N', "a\x01'b")).toBe("'a'$'\\001'\\''b'\n")
    expect(await renderNamed('%N', '')).toBe("''\n")
    expect(await render('%-4N', linkFs('t'))).toBe('/data/f.txt -> t   ')

    for (const kind of [FileType.BLOCK_DEVICE, FileType.SOCKET]) {
      expect(await render('%F', fs({ type: kind, size: 10 }))).toBe('regular file')
      expect(await render('%F', fs({ type: kind, size: 0 }))).toBe('regular empty file')
    }

    expect(await render('%Y', fs({ modified: '9999-12-31T23:59:59.999999Z' }))).toBe('253402300799')
    const y9999 = fs({ modified: '9999-12-31T23:59:59-05:00' })
    expect(await render('%y', y9999)).toBe('10000-01-01 04:59:59.000000000 +0000')
    expect((await defaultLines(y9999))[5]).toBe('Modify: 10000-01-01 04:59:59.000000000 +0000')

    // Default layout pads owner/group by bytes.
    const nonAscii = fs({ uid: 'é', gid: 'é' })
    expect((await defaultLines(nonAscii))[3]).toContain(
      'Uid: (    ?/      é)   Gid: (    ?/      é)',
    )

    // Split-feed past 96 KiB WASM input window.
    const hugeName = 'x'.repeat(100_000)
    expect(await renderNamed('%n', hugeName)).toBe(`${hugeName}\n`)

    // Large -f counts (2^76, 2^64, used > total, %#a, past_field_max).
    const capacity = {
      state: CapacityState.QUOTA,
      total: 2 ** 76,
      used: 2 ** 76 + 1024,
      available: 2 ** 64,
      inodes: 2 ** 64,
      inodesUsed: 0,
    }
    const dispatch: DispatchFn = () => Promise.resolve([['gdrive', capacity], new IOResult()])
    const quotaCtx: Context = {
      stdin: null,
      flags: {
        printf: '%b|%f|%a|%c|%d|%#a|[%2147483648n]|[%.2147483648b]',
        file_system: true,
      },
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    }
    const [fsOut, fsIo] = await statGeneric([PathSpec.fromStrPath('/data/f')], quotaCtx, () =>
      Promise.resolve(fs()),
    )
    expect([DEC.decode(await materialize(fsOut)), fsIo.exitCode]).toEqual([
      '73786976294838206464|0|18014398509481984|18446744073709551616|18446744073709551616|18014398509481984|[]|[]',
      0,
    ])

    // Explicit used > total for normal-scale counts.
    const overUsed = {
      state: CapacityState.QUOTA,
      total: 1024,
      used: 2049,
      available: 0,
      inodes: 10,
      inodesUsed: 15,
    }
    const overDispatch: DispatchFn = () => Promise.resolve([['gdrive', overUsed], new IOResult()])
    const [overOut] = await statGeneric(
      [PathSpec.fromStrPath('/data/f')],
      {
        stdin: null,
        flags: { printf: '%f|%d', file_system: true },
        cwd: PathSpec.fromStrPath('/'),
        vfs: new Files(overDispatch, null, null, { logOps: false }),
      },
      () => Promise.resolve(fs()),
    )
    expect(DEC.decode(await materialize(overOut))).toBe('-1|-5')
  })

  it('refuses oversized records without trapping the shared WASM instance', async () => {
    const peer = openStreamSync('quote', { style: 'shell_always' })
    try {
      peer.feed(new TextEncoder().encode("it's"))

      await expect(
        statGeneric([PathSpec.fromStrPath('/data/a')], ctx('%536870889n'), () =>
          Promise.resolve(fs()),
        ),
      ).rejects.toThrow(MemoryExhausted)

      await expect(
        runWithMemory(new MemoryBudget(4096, () => 0), () =>
          statGeneric([PathSpec.fromStrPath('/data/a')], ctx('%3000n%3000n'), () =>
            Promise.resolve(fs()),
          ),
        ),
      ).rejects.toThrow(MemoryExhausted)

      await expect(
        runWithMemory(new MemoryBudget(0, () => 0), () =>
          statGeneric([PathSpec.fromStrPath('/data/a')], { ...ctx(''), flags: {} }, () =>
            Promise.resolve(fs()),
          ),
        ),
      ).rejects.toThrow(MemoryExhausted)

      expect(DEC.decode(peer.finish())).toBe('"it\'s"')
    } finally {
      peer.close()
    }
  })

  it('adds no extra dispatcher requests for directive-heavy, default, or -f formats', async () => {
    const ops: [string, string][] = []
    const recordAndDeny: Policy = {
      preVfs: (vfsCtx: VfsContext): Action | null => {
        ops.push([vfsCtx.call.name, vfsCtx.path.virtual])
        if (vfsCtx.path.virtual === '/data/denied') return { kind: 'deny', reason: 'blocked' }
        return null
      },
    }
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [recordAndDeny],
      },
    )
    try {
      await ws.shell('cd /data && printf hello > a && ln -s a l')

      ops.length = 0
      expect((await ws.shell("stat --printf='%n %s\\n' a")).exitCode).toBe(0)
      const shortOps = [...ops]

      ops.length = 0
      expect(
        (
          await ws.shell(
            "stat -c '%n %N %s %b %B %o %F %a %A %f %u %U %g %G %h %d %D %Hd %Ld %r %R %t %T %Hr %Lr %x %X %y %Y %z %Z %w %W %i %%' a",
          )
        ).exitCode,
      ).toBe(0)
      const heavyOps = [...ops]

      ops.length = 0
      expect((await ws.shell('stat a')).exitCode).toBe(0)
      const defaultOps = [...ops]

      expect(heavyOps).toEqual(shortOps)
      expect(defaultOps).toEqual(shortOps)

      ops.length = 0
      expect((await ws.shell("stat -f --printf='%n %T %b %f %a %c %d\\n' a")).exitCode).toBe(0)
      expect(ops.filter(([op]) => op === 'stat')).toHaveLength(1)
      expect(ops.filter(([op]) => op === 'statfs')).toHaveLength(1)

      ops.length = 0
      const refused = await ws.shell("stat --printf='%n %s\\n' /data/denied")
      expect(refused.exitCode).toBe(1)
      expect(DEC.decode(refused.stderr)).toBe(
        "stat: cannot statx '/data/denied': Permission denied\n",
      )
      expect(ops).toEqual([['stat', '/data/denied']])
    } finally {
      await ws.close()
    }
  })

  it('orders batched warnings across flushes and interleaved failures', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('cd /data && printf x > a && printf yy > bb')
      const merged = await ws.shell("stat --printf='é%n\\q' a bb missing a bb 2>&1")
      expect(merged.exitCode).toBe(1)
      const warn = "stat: warning: unrecognized escape '\\q'\n"
      const missing = "stat: cannot statx 'missing': No such file or directory\n"
      expect(DEC.decode(merged.stdout)).toBe(`éa${warn}qébb${warn}q${missing}éa${warn}qébb${warn}q`)

      // 300 operands (~17,400 chars) cross the 16,384-char batch threshold so
      // multiple flushes preserve exact warning offsets for every record.
      const names = Array.from({ length: 300 }, () => 'bb').join(' ')
      const many = await ws.shell(`stat --printf='é%n\\q\\n' ${names} 2>&1`)
      expect(many.exitCode).toBe(0)
      expect(DEC.decode(many.stdout)).toBe(`ébb${warn}q\n`.repeat(300))
    } finally {
      await ws.close()
    }
  })
})
