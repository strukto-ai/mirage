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
import { currentCaller, bindCaller } from '../../../context/session_context.ts'
import type { FindArgs } from '../../../core/generic/types.ts'
import { modifiedTs, walkFind } from '../../../core/generic/find.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { BatchedRAM, FaultRAM } from '../../../test-utils.ts'
import { ContentType, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Files } from '../../../workspace/files.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../config.ts'
import { findGeneric as streamFind } from './find.ts'

async function findGeneric(...args: Parameters<typeof streamFind>) {
  const result = await streamFind(...args)
  if (result === null) return null
  return [result[0] === null ? null : await materialize(result[0]), result[1]] as const
}

const DEC = new TextDecoder()

function makeOpts(): Context {
  return { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') } as unknown as Context
}

function enoent(p: string): Error {
  const e = new Error(`ENOENT: ${p}`) as Error & { code: string }
  e.code = 'ENOENT'
  return e
}

function spec(p: string): PathSpec {
  return new PathSpec({ vfsPath: stripSlash(p), virtual: p, directory: p, resolved: false })
}

// eslint-disable-next-line @typescript-eslint/require-await -- a walk that fails before its first row
async function* fakeFind(root: PathSpec, _options: FindArgs): AsyncGenerator<string[]> {
  if (root.virtual === '/missing') throw enoent(root.virtual)
  if (root.virtual === '/limited') throw new Error('rate limited')
  yield ['/found.txt']
}

// eslint-disable-next-line @typescript-eslint/require-await -- rows a walk would yield
async function* walked(...rows: string[]): AsyncGenerator<string[]> {
  yield rows
}

// The real walk over a listing that must not be read.
function unlisted(stat: FileStat) {
  return (root: PathSpec, options: FindArgs) =>
    walkFind(
      root,
      {
        readdir: () => Promise.reject(new Error('must not fetch descendants')),
        stat: () => Promise.resolve(stat),
      },
      options,
    )
}

function optsWith(stat: FileStat | null, flags: Record<string, unknown> = {}): Context {
  const dispatch: DispatchFn = (op, path) =>
    op === 'stat' && stat !== null
      ? Promise.resolve([stat, new IOResult()])
      : Promise.reject(enoent(path.virtual))
  return {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
    vfs: new Files(dispatch, null, null, { logOps: false }),
  } as unknown as Context
}

describe('generic command find', () => {
  it('does not probe cached bytes for a directory start point', async () => {
    const ws = new Workspace({ '/mnt': new BatchedRAM() })
    try {
      const get = vi.spyOn(ws.cache, 'get')
      const row = new FileStat({ name: 'logs', type: FileType.DIRECTORY })
      const result = await bindCaller(
        { ...currentCaller(), cache: { manager: ws.mount('/mnt').cacheManager } },
        () => findGeneric([spec('/mnt/logs')], [], optsWith(row), () => walked('/mnt/logs')),
      )
      expect(result?.[1].exitCode).toBe(0)
      expect(DEC.decode(result?.[0] ?? undefined)).toBe('/mnt/logs\n')
      expect(get.mock.calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('skips roots whose find raises ENOENT', async () => {
    const result = await findGeneric([spec('/missing'), spec('/')], [], makeOpts(), fakeFind)
    expect(result).not.toBeNull()
    expect(DEC.decode(result?.[0] ?? undefined)).toBe('/found.txt\n')
  })

  // GNU findutils 4.10.0, pinned on debian:stable-slim:
  //   find <file>             -> <file>   find <file> -type d -> (empty)
  //   find <file> -type f     -> <file>   find <file> -type l -> (empty)
  //   find <file> -maxdepth 0 -> <file>   find <file> -mindepth 1 -> (empty)
  //   find <missing>          -> exit 1, find: '<path>': No such file or directory
  describe('start point that is not a directory', () => {
    const fileStat = {
      name: 'a.txt',
      size: 6,
      type: FileType.FILE,
      content: ContentType.TEXT,
    } as FileStat

    function unreachedFind(): AsyncIterable<string[]> {
      throw new Error('find op must not be called for a file start point')
    }

    it.each([null, 0, 1])('-empty requires known zero size (%s)', async (size) => {
      const result = await findGeneric(
        [spec('/mnt/a.txt')],
        [],
        optsWith(new FileStat({ name: 'a.txt', type: FileType.FILE, size }), { empty: true }),
        unreachedFind,
      )
      expect(DEC.decode(result?.[0] ?? undefined)).toBe(size === 0 ? '/mnt/a.txt\n' : '')
    })

    // The flag form passes the value through, so `-type l` (a namespace
    // symlink, which no backend entry ever is) filters instead of reading as
    // "no filter" and printing everything.
    it.each([
      [[], {}, '/mnt/a.txt\n'],
      [['-type', 'f'], {}, '/mnt/a.txt\n'],
      [['-type', 'd'], {}, ''],
      [['-type', 'l'], {}, ''],
      [[], { maxdepth: '0' }, '/mnt/a.txt\n'],
      [[], { mindepth: '1' }, ''],
      [[], { size: '+1c' }, '/mnt/a.txt\n'],
      [[], { size: '+99c' }, ''],
      [[], { name: 'a.txt' }, '/mnt/a.txt\n'],
      [[], { name: 'nope' }, ''],
      [[], { type: 'f' }, '/mnt/a.txt\n'],
      [[], { type: 'd' }, ''],
      [[], { type: 'l' }, ''],
    ])('tests %j %o without asking the backend to walk it', async (texts, flags, expected) => {
      const result = await findGeneric(
        [spec('/mnt/a.txt')],
        texts,
        optsWith(fileStat, flags),
        unreachedFind,
      )
      expect(result?.[1].exitCode).toBe(0)
      expect(DEC.decode(result?.[0] ?? undefined)).toBe(expected)
    })

    it('prints the operand as typed, not the path it resolved to', async () => {
      const linked = new PathSpec({
        vfsPath: 'a.txt',
        virtual: '/mnt/a.txt',
        directory: '/mnt/',
        resolved: true,
        rawPath: '/other/link.txt',
      })
      const result = await findGeneric([linked], [], optsWith(fileStat), unreachedFind)
      expect(DEC.decode(result?.[0] ?? undefined)).toBe('/other/link.txt\n')
    })

    // The probe answers on both channels a backend can offer, so null
    // means nothing is there rather than "this backend's stat could not
    // see it". GNU findutils 4.10.0: exit 1 and the diagnostic below.
    it('names a start point that is not there and exits 1', async () => {
      const root = new PathSpec({
        vfsPath: 'nope',
        virtual: '/mnt/nope',
        directory: '/mnt/',
        resolved: false,
        rawPath: '/mnt/nope',
      })
      const result = await findGeneric([root], [], optsWith(null), unreachedFind)
      expect(result?.[1].exitCode).toBe(1)
      expect(DEC.decode(result?.[0] ?? undefined)).toBe('')
      expect(DEC.decode(result?.[1].stderr as Uint8Array)).toBe(
        "find: '/mnt/nope': No such file or directory\n",
      )
    })

    // A directory that exists only as its children resolves through the
    // probe's readdir channel, so it arrives here as a DIRECTORY and is
    // walked; reporting it as a non-directory row would print the
    // directory and nothing under it on every prefix store.
    it('walks an implicit directory start point', async () => {
      const dirStat = { name: 'logs', type: FileType.DIRECTORY } as FileStat
      const root = new PathSpec({
        vfsPath: 'logs',
        virtual: '/mnt/logs',
        directory: '/mnt/',
        resolved: false,
      })
      const result = await findGeneric([root], [], optsWith(dirStat), () =>
        walked('/mnt/logs', '/mnt/logs/child.txt'),
      )
      expect(result?.[1].exitCode).toBe(0)
      expect(DEC.decode(result?.[0] ?? undefined)).toBe('/mnt/logs\n/mnt/logs/child.txt\n')
    })

    it('still walks a directory start point', async () => {
      const dirStat = { name: 'mnt', type: FileType.DIRECTORY } as FileStat
      const root = new PathSpec({
        vfsPath: '',
        virtual: '/mnt',
        directory: '/',
        resolved: false,
      })
      const result = await findGeneric([root], [], optsWith(dirStat), () =>
        walked('/mnt', '/mnt/a.txt'),
      )
      expect(DEC.decode(result?.[0] ?? undefined)).toBe('/mnt\n/mnt/a.txt\n')
    })
  })

  it('propagates non-ENOENT errors', async () => {
    await expect(findGeneric([spec('/limited')], [], makeOpts(), fakeFind)).rejects.toThrow(
      'rate limited',
    )
  })

  describe('-mtime reads timestamps through modifiedTs', () => {
    // Date.parse('nonsense') is NaN, and every NaN comparison is false, so
    // both window checks passed and a malformed entry survived where Python
    // drops it; modifiedTs returns null for it, and a date-only stamp reads
    // as midnight UTC rather than NaN.
    it.each([
      ['not-a-date', null],
      ['2025-06-01T12:00:00Z', Date.parse('2025-06-01T12:00:00Z') / 1000],
      ['2025-06-01', Date.parse('2025-06-01T00:00:00Z') / 1000],
    ])('reads %s', (modified, expected) => {
      expect(modifiedTs(modified)).toBe(expected)
    })
  })
})

it('streams the start point before listing it', async () => {
  const remote = { name: 'remote', type: FileType.DIRECTORY } as FileStat
  const result = await streamFind([spec('/remote')], [], optsWith(remote), unlisted(remote))
  if (result === null) throw new Error('find returned no result')
  const out = result[0] as AsyncGenerator<Uint8Array, void>
  const first = await out.next()
  if (first.done) throw new Error('find returned no start point')
  expect(DEC.decode(first.value)).toBe('/remote\n')
  await out.return(undefined)
})

it('streams a start point whose mtime is known before listing it', async () => {
  const remote = {
    name: 'remote',
    type: FileType.DIRECTORY,
    modified: new Date().toISOString(),
  } as FileStat
  const result = await streamFind(
    [spec('/remote')],
    ['-mtime', '+0', '-o', '-mtime', '-1'],
    optsWith(remote),
    unlisted(remote),
  )
  if (result === null) throw new Error('find returned no result')
  const out = result[0] as AsyncGenerator<Uint8Array, void>
  const first = await out.next()
  if (first.done) throw new Error('find returned no start point')
  expect(DEC.decode(first.value)).toBe('/remote\n')
  await out.return(undefined)
})

describe('a link onto a directory a rule refuses to list', () => {
  const SEALED_DOC = SessionProfile({
    commands: {
      '*': { decision: 'deny', reason: 'sealed', paths: ['/s/d/hdir', '/s/d/hdir/*', '/v/ax/hl'] },
    },
  })
  const SEALED_SEED =
    'mkdir -p /s/d/hdir /v/ax/empty && echo i > /s/d/hdir/inner && ' +
    'echo o > /s/d/ok && echo k > /v/ax/empty/k && echo p > /v/ax/p && ' +
    'echo h > /v/ax/hl && ln -s /s/d/ok /s/d/hdir/il && ' +
    'ln -s /s/d/hdir /v/ax/dl'

  // -L opens what a link leads to, so a link onto a directory a rule refuses
  // to list is named as that directory would be, keeps its row, and the walk
  // goes on with the rest (exit 1). The rule on /v/ax/hl makes the dispatcher
  // decline /v/ax's subtree read, so each directory is opened on its own and
  // dl is reached through the link rather than from an answer that covers
  // it. Mirrors test_find.py.
  it('find -L names it and walks on', async () => {
    const ws = new Workspace(
      { '/s': new RAMVFS(), '/v': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: { sealed: SEALED_DOC },
      },
    )
    try {
      ws.createSession('g', { profile: 'sealed' })
      await ws.shell(SEALED_SEED)
      const r = await ws.shell('find -L /v/ax', { sessionId: 'g' })
      expect([r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]).toEqual([
        1,
        '/v/ax\n/v/ax/dl\n/v/ax/empty\n/v/ax/empty/k\n/v/ax/hl\n/v/ax/p\n',
        "find: '/v/ax/dl': Permission denied\n",
      ])
    } finally {
      await ws.close()
    }
  })
})

describe('find tests that read the entry', () => {
  const setup =
    "mkdir -p /w/d/sub; printf 'a\\n' > /w/d/a.txt; printf 'bb\\n' > /w/d/b.txt; " +
    'printf x > /w/d/sub/c.txt; cd /w'
  it.each([
    ["find d -regex '.*/[ab]\\.txt'", 'd/a.txt\nd/b.txt\n'],
    ["find d -iregex '.*/A\\.TXT'", 'd/a.txt\n'],
    ["find d -regextype posix-extended -regex 'd/(a|sub)(/.*)?'", 'd/sub\nd/sub/c.txt\n'],
    ["find d -iwholename 'D/SUB*'", 'd/sub\nd/sub/c.txt\n'],
    ["find d -ipath 'D/S*' -type d", 'd/sub\n'],
    ['find d -type f -perm 644', 'd/a.txt\nd/b.txt\nd/sub/c.txt\n'],
    ['chmod 755 d/b.txt; find d -type f -perm -u=x', 'd/b.txt\n'],
    ['chmod 755 d/b.txt; find d -type f -perm /o=x', 'd/b.txt\n'],
    ['find d -mmin -5 -name a.txt', 'd/a.txt\n'],
    ['find d -mmin +5 -name a.txt', ''],
    ['find d -amin -5 -name a.txt', 'd/a.txt\n'],
    ['find d -ctime -1 -name a.txt', 'd/a.txt\n'],
    ['find d -daystart -mtime 0 -name a.txt', 'd/a.txt\n'],
    ['ln -s a.txt d/l; find d -xtype f -name l', 'd/l\n'],
    ["ln -s a.txt d/l; find d -lname 'A*'", ''],
    ["ln -s a.txt d/l; find d -ilname 'A*'", 'd/l\n'],
    ['ln -s gone d/l; find d -xtype l; find -L d -xtype l', 'd/l\nd/l\n'],
    ['find d -links 1 -name a.txt; find d -links +1', 'd/a.txt\nd\nd/sub\n'],
    ['find d -name a.txt -readable -writable ! -executable', 'd/a.txt\n'],
    ['find d -true -name a.txt; find d -false', 'd/a.txt\n'],
    ['chown 7 d/a.txt; find d -nouser; find d -uid 7', 'd/a.txt\nd/a.txt\n'],
    [
      'chown 7 d/a.txt; find d -user 007; find d -uid +6; find d -uid 0 -name b.txt',
      'd/a.txt\nd/a.txt\nd/b.txt\n',
    ],
    [
      'chown nobody d/a.txt; find d -user nobody; find d -nouser; find d -user root -name b.txt',
      'd/a.txt\nd/b.txt\n',
    ],
    ['find d -name a.txt -follow -type f', 'd/a.txt\n'],
  ])('%s', async (line, stdout) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    ws.createSession('s')
    try {
      await ws.shell(setup, { sessionId: 's' })
      const r = await ws.shell(line, { sessionId: 's' })
      expect([r.stdoutText, r.stderrText]).toEqual([stdout, ''])
    } finally {
      await ws.close()
    }
  })
})

it.each([
  ['touch /d/a; find /d/a -used -1', '/d/a\n'],
  ['touch /d/a; find /d/a -used 0', ''],
  ['touch /d/a; find /d/a -used +0', ''],
  ['touch /d/a; find /d/a -fstype ram', '/d/a\n'],
  ['touch /d/a; find /d/a -fstype ext4', ''],
  ['touch /d/a; find /d/a -inum 1', ''],
  ['touch -d 2020-01-01 /d/r; touch /d/a; find /d/a -anewer /d/r', '/d/a\n'],
  ['touch -d 2020-01-01 /d/r; touch /d/a; find /d/a -cnewer /d/r', '/d/a\n'],
  ['touch /d/r; touch -d 2020-01-01 /d/a; find /d/a -anewer /d/r', ''],
  [
    "touch -d '2024-03-05 06:07:08' /d/a; find /d/a -fls /d/o; cat /d/o",
    '        ?      0 -rw-r--r--   1 root     root            0 Mar  5  2024 /d/a\n',
  ],
])('%s', async (line, stdout) => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  const io = await ws.shell(line)
  await ws.close()
  expect([io.stdoutText, io.stderrText]).toEqual([stdout, ''])
})

const REGEX_TYPES = [
  'findutils-default',
  'ed',
  'emacs',
  'gnu-awk',
  'grep',
  'posix-awk',
  'awk',
  'posix-basic',
  'posix-egrep',
  'egrep',
  'posix-extended',
  'posix-minimal-basic',
  'sed',
]

function quotedTypes(open: string, close: string): string {
  return REGEX_TYPES.map((name) => `${open}${name}${close}`).join(', ')
}

// Pinned on debian:stable-slim findutils under LANG=C and LANG=C.UTF-8: a
// word gnulib's quote() names goes between curly quotes under UTF-8, while a
// quote the message itself spells (`-name', '-not') stays ASCII.
describe('find quotes a word as the locale does', () => {
  it.each([
    [
      'find nosuch',
      "find: 'nosuch': No such file or directory",
      'find: ‘nosuch’: No such file or directory',
    ],
    [
      'find "it\'s"',
      "find: 'it\\'s': No such file or directory",
      "find: ‘it's’: No such file or directory",
    ],
    [
      "find 'a\\b'",
      "find: 'a\\\\b': No such file or directory",
      'find: ‘a\\\\b’: No such file or directory',
    ],
    [
      'find é',
      "find: '\\303\\251': No such file or directory",
      'find: ‘é’: No such file or directory',
    ],
    [
      'find . -maxdepth x',
      "find: Expected a positive decimal integer argument to -maxdepth, but got 'x'",
      'find: Expected a positive decimal integer argument to -maxdepth, but got ‘x’',
    ],
    ['find . -perm zz', "find: invalid mode 'zz'", 'find: invalid mode ‘zz’'],
    [
      'find . -links x',
      "find: non-numeric argument to -links: 'x'",
      'find: non-numeric argument to -links: ‘x’',
    ],
    [
      'find . -regextype bogus',
      `find: Unknown regular expression type 'bogus'; valid types are ${quotedTypes("'", "'")}.`,
      `find: Unknown regular expression type ‘bogus’; valid types are ${quotedTypes('‘', '’')}.`,
    ],
    [
      'find . -newer nosuch',
      "find: 'nosuch': No such file or directory",
      'find: ‘nosuch’: No such file or directory',
    ],
    [
      'find . -newermt bogusdate',
      "find: I cannot figure out how to interpret 'bogusdate' as a date or time",
      'find: I cannot figure out how to interpret ‘bogusdate’ as a date or time',
    ],
    [
      'find . -maxdepth 0 -exec nosuchcmd \\;',
      "find: 'nosuchcmd': No such file or directory",
      'find: ‘nosuchcmd’: No such file or directory',
    ],
    [
      'find -files0-from nosuch',
      "find: cannot open 'nosuch' for reading: No such file or directory",
      'find: cannot open ‘nosuch’ for reading: No such file or directory',
    ],
    [
      'find . -fprint /nonexist/x',
      "find: '/nonexist/x': No such file or directory",
      'find: ‘/nonexist/x’: No such file or directory',
    ],
    ['find . -name', "find: missing argument to `-name'", "find: missing argument to `-name'"],
    [
      'find -not',
      "find: expected an expression after '-not'",
      "find: expected an expression after '-not'",
    ],
  ])('%s', async (line, c, utf8) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      for (const [prefix, said] of [
        ['', c],
        ['export LANG=C.UTF-8; ', utf8],
        ['LANG=C.UTF-8 ', utf8],
        ['export LANG=C.UTF-8; LC_ALL=C ', c],
      ] as const) {
        const r = await ws.shell(prefix + line)
        const code = line.includes('-exec') ? 0 : 1
        expect([r.stderrText, r.exitCode], prefix).toEqual([`${said}\n`, code])
      }
    } finally {
      await ws.close()
    }
  })
})

// Outputs from GNU findutils 4.10.0 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_find.py.
it.each([
  ["mkdir -p d/e; printf a > d/f; find d -name '*' -prune -o -print", '', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -maxdepth 0', 'd\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -mindepth 1 -maxdepth 1 | sort', 'd/e\nd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -type d', 'd\nd/e\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -iname F', 'd/f\n', '', 0],
  ["mkdir -p d/e; printf a > d/f; find d -regex '.*/f'", 'd/f\n', '', 0],
  ["mkdir -p d/e; printf a > d/f; find d -path 'd/e*'", 'd/e\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -size 1c', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -size +0 -type f', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -empty', 'd/e\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -not -type d', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d ! -name f -type d | sort', 'd\nd/e\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d \\( -name f -o -name e \\) | sort', 'd/e\nd/f\n', '', 0],
  ["mkdir -p d/e; printf a > d/f; find d -type f -printf '%f %s %y\\n'", 'f 1 f\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/f; find d -type f -print0 | od -c | head -1',
    '0000000   d   /   f  \\0\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf a > d/f; find d -type f -exec echo X {} \\;', 'X d/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -type f -exec echo X {} +', 'X d/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -name f -delete; ls d', 'e\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/f; find nope; echo rc=$?',
    'rc=1\n',
    "find: 'nope': No such file or directory\n",
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/f; find d -bogus; echo rc=$?',
    'rc=1\n',
    "find: unknown predicate `-bogus'\n",
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/f; find d -name; echo rc=$?',
    'rc=1\n',
    "find: missing argument to `-name'\n",
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/f; find d -type x; echo rc=$?',
    'rc=1\n',
    'find: Unknown argument to -type: x\n',
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/f; find d -maxdepth x; echo rc=$?',
    'rc=1\n',
    "find: Expected a positive decimal integer argument to -maxdepth, but got 'x'\n",
    0,
  ],
  ['mkdir -p d/e; printf a > d/f; ln -s f d/l; find d -type l', 'd/l\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; ln -s f d/l; find -L d -type f | sort', 'd/f\nd/l\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; ln -s nope d/l; find -L d -type l', 'd/l\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -perm -u+r -type f', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; chmod 640 d/f; find d -perm 640', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -quit; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -name f -print -quit', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -true -false; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; cd d; find . -name f', './f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d/ -name f', 'd/f\n', '', 0],
  [
    "mkdir -p d/e; printf a > d/f; find d -name f -ls | awk '{print $3, $NF}'",
    '-rw-r--r-- d/f\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf a > d/f; find d -links 1 -type f', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -user root -type f', 'd/f\n', '', 0],
  ["mkdir -p d/e; printf a > d/f; find d -wholename 'd/f'", 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -lname x; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -readable -type f', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -executable -type d | sort', 'd\nd/e\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/f; find d -newer nope; echo rc=$?',
    'rc=1\n',
    "find: 'nope': No such file or directory\n",
    0,
  ],
  ['mkdir -p d/e; printf a > d/f; find d -mtime -1 -type f', 'd/f\n', '', 0],
  ['mkdir -p d/e; printf a > d/f; find d -mmin +5; echo rc=$?', 'rc=0\n', '', 0],
  ['printf abc > f; find -L /dev/stdin -type f < f', '/dev/stdin\n', '', 0],
  ['printf abc > f; exec < f; find -L /dev/stdin', '/dev/stdin\n', '', 0],
  ['printf abc > f; find -H /dev/stdin -type f < f', '/dev/stdin\n', '', 0],
  ['find -L /dev/stdin -type c < /dev/null', '/dev/stdin\n', '', 0],
])('answers %s as GNU findutils does', async (line, stdout, stderr, status) => {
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
// refusals; here the mount refuses the same calls instead. Mirrors test_find.py.
it.each([
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; find . ; echo rc=$?',
    '.\n./d\nrc=1\n',
    "find: './d': Permission denied\n",
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; find d -type f -exec cat {} \\;; echo rc=$?',
    'brc=0\n',
    'cat: d/f: Permission denied\n',
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; find d; echo rc=$?',
    'd\nrc=1\n',
    "find: 'd': Permission denied\n",
    0,
  ],
  [
    [['unlink', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; find d -name f -delete; echo rc=$?',
    'rc=1\n',
    "find: cannot delete 'd/f': Permission denied\n",
    0,
  ],
  [
    [['unlink', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; find d -type f -exec rm {} \\;; echo rc=$?',
    'rc=0\n',
    "rm: cannot remove 'd/f': Permission denied\n",
    0,
  ],
  [
    [['unlink', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; find d -type f -exec rm {} +; echo rc=$?',
    'rc=1\n',
    "rm: cannot remove 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; find d/e; echo rc=$?',
    'rc=1\n',
    "find: 'd/e': Permission denied\n",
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
  ['find /dev/stdin -maxdepth 0 -type l; echo rc=$?', '/dev/stdin\nrc=0\n', '', 0],
  ['find /dev/fd/0 -maxdepth 0 -type l < /dev/null; echo rc=$?', '/dev/fd/0\nrc=0\n', '', 0],
] as [string, string, string, number][])(
  'find sees the stdin names in %s as Linux links',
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
