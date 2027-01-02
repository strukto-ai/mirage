import { expect, it } from 'vitest'
import { grepGeneric } from './grep.ts'
import { eacces, eisdir } from '../../../errors/fs.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { materialize } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../test-utils.ts'

const enc = new TextEncoder()
const dec = new TextDecoder()
const tree: Record<string, string[]> = {
  '/d': ['/d/a', '/d/later'],
  '/d/a': ['/d/a/first', '/d/a/later'],
}
const stat = (p: PathSpec): Promise<FileStat> =>
  Promise.resolve(
    new FileStat({
      name: p.virtual,
      type: tree[p.virtual] ? FileType.DIRECTORY : FileType.FILE,
    }),
  )
const readdir = (p: PathSpec): Promise<string[]> => Promise.resolve(tree[p.virtual] ?? [])

it.each([false, true])(
  'recursive grep stops reading and closes its stream (quiet=%s)',
  async (quiet) => {
    const opened: string[] = []
    const closed: string[] = []
    async function* stream(p: PathSpec): AsyncIterable<Uint8Array> {
      opened.push(p.virtual)
      try {
        yield await Promise.resolve(enc.encode('hit\n'))
        throw new Error('read beyond the first match')
      } finally {
        closed.push(p.virtual)
      }
    }
    const result = await grepGeneric(
      'grep',
      ['/d', '/later'].map((p) => PathSpec.fromStrPath(p)),
      ['hit'],
      { flags: { recursive: true, quiet: quiet }, stdin: null, cwd: PathSpec.fromStrPath('/') },
      stat,
      readdir,
      stream,
    )
    if (result === null) throw new Error('missing grep result')
    const [output, io] = result
    expect(opened).toEqual([])
    if (output === null || output instanceof Uint8Array) throw new Error('expected a stream')
    if (quiet) {
      expect(await materialize(output)).toEqual(new Uint8Array())
      expect(io.exitCode).toBe(0)
    } else {
      for await (const chunk of output) {
        expect(dec.decode(chunk)).toBe('/d/a/first:hit\n')
        break
      }
    }
    expect(opened).toEqual(['/d/a/first'])
    expect(closed).toEqual(opened)
  },
)

it('recursive quiet grep visits every file when no match exists', async () => {
  const opened: string[] = []
  async function* stream(p: PathSpec): AsyncIterable<Uint8Array> {
    opened.push(p.virtual)
    yield await Promise.resolve(enc.encode('no\n'))
  }
  const result = await grepGeneric(
    'grep',
    [PathSpec.fromStrPath('/d')],
    ['hit'],
    { flags: { recursive: true, quiet: true }, stdin: null, cwd: PathSpec.fromStrPath('/') },
    stat,
    readdir,
    stream,
  )
  if (result === null) throw new Error('missing grep result')
  const [output, io] = result
  expect(await materialize(output)).toEqual(new Uint8Array())
  expect(io.exitCode).toBe(1)
  expect(opened).toEqual(['/d/a/first', '/d/a/later', '/d/later'])
})

it('false flags turn nothing on', async () => {
  const body = enc.encode('Hit\n')
  async function* stream(): AsyncIterable<Uint8Array> {
    yield await Promise.resolve(body)
  }
  const result = await grepGeneric(
    'grep',
    [PathSpec.fromStrPath('/d/a/first'), PathSpec.fromStrPath('/d')],
    ['hit'],
    {
      flags: { ignore_case: false, recursive: false },
      stdin: null,
      cwd: PathSpec.fromStrPath('/'),
    },
    stat,
    readdir,
    stream,
  )
  if (result === null) throw new Error('missing grep result')
  const [output, io] = result
  expect(await materialize(output)).toEqual(new Uint8Array())
  expect(dec.decode(await materialize(io.stderr))).toBe('grep: /d: Is a directory\n')
})

it('opens a folder only where that may fail', async () => {
  const modes: Record<string, number | null> = {
    '/plain': null,
    '/open': 0o755,
    '/mine': 0o700,
    '/shut': 0o044,
  }
  const opened: string[] = []
  const result = await grepGeneric(
    'grep',
    Object.keys(modes).map((p) => PathSpec.fromStrPath(p)),
    ['foo'],
    { flags: { count: true }, stdin: null, cwd: PathSpec.fromStrPath('/') },
    (p) =>
      Promise.resolve(
        new FileStat({
          name: p.virtual.slice(1),
          type: FileType.DIRECTORY,
          mode: modes[p.virtual] ?? null,
        }),
      ),
    readdir,
    (p) => {
      opened.push(p.virtual)
      throw p.virtual === '/shut' ? eacces(p.virtual) : eisdir(p.virtual)
    },
  )
  if (result === null) throw new Error('missing grep result')
  const [output, io] = result
  expect(dec.decode(await materialize(output))).toBe('/plain:0\n/open:0\n/mine:0\n')
  expect(dec.decode(await materialize(io.stderr))).toBe(
    [
      'grep: /plain: Is a directory\n',
      'grep: /open: Is a directory\n',
      'grep: /mine: Is a directory\n',
      'grep: /shut: Permission denied\n',
    ].join(''),
  )
  expect(io.exitCode).toBe(2)
  expect(opened).toEqual(['/mine', '/shut'])
})

// Outputs from GNU grep 3.11 (debian:stable-slim), each line in a fresh
// directory. Mirrors test_grep.py.
it.each([
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; grep -c foo d; echo rc=$?",
    '0\nrc=2\n',
    'grep: d: Is a directory\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; grep -c foo a d 2>&1; echo rc=$?",
    'a:1\ngrep: d: Is a directory\nd:0\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; grep -c -s foo d a; echo rc=$?",
    'd:0\na:1\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; for o in -v -H -h -Z --label=X; do grep -cs $o foo d; grep -cs $o foo d a; done | tr '\\0' @",
    '0\nd:0\na:0\nd:0\nd:0\na:1\n0\n0\n1\n0\nd@0\na@1\n0\nd:0\na:1\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; for o in -l -L -q; do grep -c $o foo d a 2>&1; echo rc=$?; done",
    'grep: d: Is a directory\na\nrc=2\ngrep: d: Is a directory\nd\nrc=2\ngrep: d: Is a directory\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; grep -c -m 0 foo d a; echo rc=$?; grep -u -m 0 '\\(' nope d; echo rc=$?; grep -c -m 0 -L foo d a; echo rc=$?",
    'rc=1\nrc=1\nd\na\nrc=2\n',
    'grep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: d: Is a directory\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; grep -c -d skip foo d a; echo rc=$?; grep -c --include='*.c' foo d a; echo rc=$?",
    'a:1\nrc=0\nd:0\nrc=2\n',
    'grep: d: Is a directory\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d; cp a d/b; grep foo d a 2>&1; echo rc=$?; grep -LZ foo d | tr '\\0' @",
    'grep: d: Is a directory\na:foo\nrc=2\nd@',
    'grep: d: Is a directory\n',
    0,
  ],
  [
    "printf '[\\n' > $'p\\xff'; for o in -f$'p\\xff' -A$'1\\xff'; do grep $o x p 2>&1 | od -An -tx1 | head -n 1; done",
    ' 67 72 65 70 3a 20 70 ff 3a 31 3a 20 49 6e 76 61\n 67 72 65 70 3a 20 31 ff 3a 20 69 6e 76 61 6c 69\n',
    '',
    0,
  ],
  [
    "for o in '-m x -u' '-u -m x -u' '-m x -A y' '-A y -m x' '-m x -E -P' '-E -P -m x' '-m x --binary-files=y'; do echo x | grep $o x 2>&1; done",
    'grep: invalid max count\ngrep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: invalid max count\ngrep: invalid max count\ngrep: y: invalid context length argument\ngrep: invalid max count\ngrep: conflicting matchers specified\ngrep: invalid max count\n',
    '',
    2,
  ],
  [
    'echo x | grep -u -u x; echo x | grep -E -P -u x; echo $?; echo x | grep -E -u -P x; echo $?',
    'x\n2\n2\n',
    'grep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: conflicting matchers specified\ngrep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: conflicting matchers specified\n',
    0,
  ],
  [
    "mkdir s; echo x > s/a; echo x > b; grep --exclude-dir s x s; echo $?; grep --exclude 's/a' x s/a b; grep --exclude '*' x - < b; grep -r --exclude-dir '*' x .; echo $?",
    '1\nb:x\nx\n1\n',
    '',
    0,
  ],
  [
    'mkdir s; echo x > b; grep -q -L -m 0 x s b; echo $?; grep -L -m 0 x b; echo $?; grep -q -L y s b; echo $?',
    '1\nb\n1\n2\n',
    'grep: s: Is a directory\n',
    0,
  ],
])('answers %s as GNU grep does', async (line, stdout, stderr, status) => {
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

// Outputs from GNU grep 3.11 (debian:stable-slim), each line in a fresh
// directory holding a directory m, which mirage mounts on its own, as a
// second device would be. Mirrors test_grep.py.
it.each([
  [
    "printf 'ab\\n' > a; printf 'ab\\n' > m/b; printf 'ok\\n(\\n[a\\n' > p; : > none; grep -E -e '[' -f p a m; echo rc=$?; grep -c -f none a m nope; echo rc=$?; grep -vc '' a m nope; echo rc=$?; grep -vcx '' a m/b; grep -P -e ab -e ab a m/b",
    'rc=2\nrc=1\nrc=1\na:1\nm/b:1\na:ab\nm/b:ab\n',
    'grep: Invalid regular expression\ngrep: p:2: Unmatched ( or \\(\ngrep: p:3: Unmatched [, [^, [:, [., or [=\n',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep foo a m/b", 'a:foo\nm/b:foo\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -r foo . | sort",
    './a:foo\n./m/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -rl foo . | sort",
    './a\n./m/b\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -rc foo . | sort",
    './a:1\n./m/b:1\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -rq foo .; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -rq nope .; echo rc=$?",
    'rc=1\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a.txt; printf 'foo\\n' > m/b.txt; printf 'foo\\n' > m/c.py; grep -r --include='*.txt' foo . | sort",
    './a.txt:foo\n./m/b.txt:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a.txt; printf 'foo\\n' > m/b.txt; printf 'foo\\n' > m/c.py; grep -r --exclude='*.txt' foo . | sort",
    './m/c.py:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep -r --exclude-dir=m foo . | sort",
    './a:foo\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -rh foo . | sort", 'foo\nfoo\n', '', 0],
  [
    "printf 'foo\\n' > m/b; grep foo nope m/b; echo rc=$?",
    'm/b:foo\nrc=2\n',
    'grep: nope: No such file or directory\n',
    0,
  ],
  ["printf 'foo\\n' > m/b; grep -s foo nope m/b; echo rc=$?", 'm/b:foo\nrc=2\n', '', 0],
  ["printf 'foo\\n' > a; printf 'bar\\n' > m/b; grep -L foo a m/b", 'm/b\n', '', 0],
  [
    "printf 'a\\nfoo\\nb\\n' > a; printf 'c\\nfoo\\nd\\n' > m/b; grep -A1 foo a m/b",
    'a:foo\na-b\n--\nm/b:foo\nm/b-d\n',
    '',
    0,
  ],
  [
    "printf 'a\\nfoo\\nb\\n' > a; printf 'c\\nfoo\\nd\\n' > m/b; grep -C1 foo a m/b",
    'a-a\na:foo\na-b\n--\nm/b-c\nm/b:foo\nm/b-d\n',
    '',
    0,
  ],
  [
    "printf 'foo\\nfoo\\n' > a; printf 'foo\\nfoo\\n' > m/b; grep -m1 foo a m/b",
    'a:foo\nm/b:foo\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -c foo a m/b", 'a:1\nm/b:1\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -n foo a m/b",
    'a:1:foo\nm/b:1:foo\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -o oo a m/b", 'a:oo\nm/b:oo\n', '', 0],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -v foo a m/b", 'm/b:bar\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -q foo a m/b; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -l foo a m/b", 'a\nm/b\n', '', 0],
  [
    "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -Zl foo a m/b | od -c | head -2",
    '0000000   a  \\0   m   /   b  \\0\n0000006\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep foo - m/b < a",
    '(standard input):foo\nm/b:foo\n',
    '',
    0,
  ],
  ["printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep -r foo a m | sort", 'a:foo\nm/b:foo\n', '', 0],
  [
    "printf 'foo\\n' > a; mkdir m/d; printf 'foo\\n' > m/d/b; grep -r foo m/d nope; echo rc=$?",
    'm/d/b:foo\nrc=2\n',
    'grep: nope: No such file or directory\n',
    0,
  ],
  [
    "printf 'foo\\0x\\n' > a; printf 'foo\\n' > m/b; grep foo a m/b",
    'm/b:foo\n',
    'grep: a: binary file matches\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep -e foo -e bar a m/b",
    'a:foo\nm/b:foo\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'foo\\n' > m/b; printf 'foo\\n' > pats; grep -f pats a m/b",
    'a:foo\nm/b:foo\n',
    '',
    0,
  ],
  [
    "export LC_ALL=C.UTF-8; printf 'caf\\351 foo\\nfoo\\n' > f; printf 'foo\\n' > t; cp f t m; grep foo f m/t nope t m/f 2>&1; echo rc=$?",
    'f:foo\ngrep: f: binary file matches\nm/t:foo\ngrep: nope: No such file or directory\nt:foo\nm/f:foo\ngrep: m/f: binary file matches\nrc=2\n',
    '',
    0,
  ],
  [
    "export LC_ALL=C.UTF-8; printf 'caf\\351 foo\\nfoo\\n' > f; printf 'foo\\n' > t; mkdir m/d; cp f m/d; grep -r foo t m/d nope t 2>&1; echo rc=$?",
    't:foo\nm/d/f:foo\ngrep: m/d/f: binary file matches\ngrep: nope: No such file or directory\nt:foo\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; cp a m/b; grep foo a m nope m/b 2>&1; echo rc=$?",
    'a:foo\ngrep: m: Is a directory\ngrep: nope: No such file or directory\nm/b:foo\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; printf 'bar\\n' > m/b; grep -E '*foo' m/b a; echo rc=$?; grep -u foo m/b a; echo rc=$?; grep -E '*foo' m/b b; echo rc=$?",
    'a:foo\nrc=0\na:foo\nrc=0\nrc=2\n',
    'grep: warning: * at start of expression\ngrep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: warning: * at start of expression\ngrep: b: No such file or directory\n',
    0,
  ],
  [
    "mkdir d; printf 'bar\\n' > d/b; ln -s ../d d/up; printf 'foo\\n' > m/a; grep -R foo d m/a; echo rc=$?; grep -R zzz d m/a; echo rc=$?",
    'm/a:foo\nrc=0\nrc=1\n',
    'grep: d/up: warning: recursive directory loop\ngrep: d/up: warning: recursive directory loop\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir d m/e; cp a d/b; cp a m/e/c; grep -c foo m a m/e d 2>&1; echo rc=$?",
    'grep: m: Is a directory\nm:0\na:1\ngrep: m/e: Is a directory\nm/e:0\ngrep: d: Is a directory\nd:0\nrc=2\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir m/e; cp a m/e/c; for o in -s -v -h -Z --label=X; do grep -c $o foo a m/e 2> /dev/null; done | tr '\\0' @",
    'a:1\nm/e:0\na:0\nm/e:0\n1\n0\na@1\nm/e@0\na:1\nm/e:0\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir m/e; cp a m/e/c; for o in -l -L -q '-m 0'; do grep -c $o foo m/e a 2>&1; echo rc=$?; done",
    'grep: m/e: Is a directory\na\nrc=2\ngrep: m/e: Is a directory\nm/e\nrc=2\ngrep: m/e: Is a directory\nrc=0\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'foo\\n' > a; cp a m/b; grep -c foo m; grep -cH foo m; grep -c -d skip foo m a m/b; echo rc=$?",
    '0\nm:0\na:1\nm/b:1\nrc=0\n',
    'grep: m: Is a directory\ngrep: m: Is a directory\n',
    0,
  ],
  [
    "printf 'foo\\n' > a; mkdir m/e; cp a m/e/c; grep -r -m 0 foo nope m/e a; echo rc=$?; grep -u -m 0 '\\(' '' a m/e; echo rc=$?; grep -r -m 0 -L foo nope a m/e; echo rc=$?",
    'rc=1\nrc=1\na\nm/e/c\nrc=2\n',
    'grep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: nope: No such file or directory\n',
    0,
  ],
])('answers %s across mounts as GNU grep does', async (line, stdout, stderr, status) => {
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

// Outputs from GNU grep 3.11 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_grep.py.
it.each([
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; grep -r a .; echo rc=$?',
    'rc=2\n',
    'grep: ./d: Permission denied\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; grep -r . d; echo rc=$?',
    'd/g:b\nrc=2\n',
    'grep: d/f: Permission denied\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; grep -rl . d; echo rc=$?',
    'd/g\nrc=2\n',
    'grep: d/f: Permission denied\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; grep -rs . d; echo rc=$?',
    'd/g:b\nrc=2\n',
    '',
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

it.each(
  ['', ' /r/f'].flatMap((other) => [
    ['--exclude-dir=d', 'd', true, other] as const,
    ['-r --exclude-dir=d', 'd', true, other] as const,
    ['-d skip', 'd', true, other] as const,
    ['--exclude=f', 'f', true, other] as const,
    // One that anyone may read costs no look.
    ['--exclude-dir=open', 'open', false, other] as const,
  ]),
)('opens what its options pass over: %s %s (%s)%s', async (options, name, said, other) => {
  const shut = (['read', 'readdir'] as const).flatMap((op) =>
    ['/d', '/f', '/open'].map((path) => [op, path, 'EACCES'] as const),
  )
  const ws = new Workspace(
    { '/w': new FaultRAM(shut), '/r': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  await ws.shell(
    'mkdir /w/d /w/open; echo x > /w/f; echo x > /r/f; chmod 311 /w/d; chmod 0 /w/f; chmod 755 /w/open',
  )
  const io = await ws.shell(`grep ${options} x /w/${name}${other}`)
  await ws.close()
  const found = other !== '' && options !== '--exclude=f' ? '/r/f:x\n' : ''
  expect([io.stdoutText, io.stderrText]).toEqual([
    found,
    said ? `grep: /w/${name}: Permission denied\n` : '',
  ])
  expect(io.exitCode).toBe(said ? 2 : found === '' ? 1 : 0)
})
