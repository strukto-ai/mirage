import { describe, expect, it } from 'vitest'
import { yieldBytes } from '../../../io/stream.ts'
import { materialize, type ByteSource } from '../../../io/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { eisdir, enoent } from '../../../errors/fs.ts'
import {
  decompressInputs,
  gzipRatio,
  gzipSuffix,
  listInputs,
  suffixRefusal,
  walked,
} from './decompress.ts'
import { FaultRAM } from '../../../test-utils.ts'
import { gzip } from '../../../../tests/fixtures/gzip.ts'

const enc = new TextEncoder()
const dec = new TextDecoder()
const HELLO = await gzip(enc.encode('hello'))

function cat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(parts.flatMap((p) => [...p]))
}

function backend(files: Map<string, Uint8Array>) {
  const reads: string[] = []
  async function* read(path: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    reads.push(path.virtual)
    if (path.virtual.endsWith('/dir')) throw eisdir(path)
    const data = files.get(path.virtual)
    if (data === undefined) throw enoent(path)
    yield* yieldBytes(data)
  }
  return {
    reads,
    read,
    options: {
      write: async (path: PathSpec, data: ByteSource) => {
        files.set(path.virtual, await materialize(data))
      },
      unlink: (path: PathSpec) => {
        files.delete(path.virtual)
        return Promise.resolve()
      },
      stat: (path: PathSpec) => {
        if (!files.has(path.virtual)) return Promise.reject(enoent(path))
        return Promise.resolve(new FileStat({ name: path.virtual, type: FileType.FILE }))
      },
    },
  }
}

function typed(virtual: string, rawPath: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual.slice(0, virtual.lastIndexOf('/') + 1),
    vfsPath: virtual.replace(/^\/+/, ''),
    rawPath,
  })
}

// A buffered run's stderr is whole bytes by the time it is read.
function text(bytes: ByteSource | null): string | null {
  return bytes === null ? null : dec.decode(bytes as Uint8Array)
}

it.each([null, 'x', '\x1f'])('stops after fatal input: %j', async (suffix) => {
  const reads: string[] = []
  async function* read(path: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    reads.push(path.virtual)
    yield suffix === null ? new Uint8Array() : cat(HELLO, enc.encode(suffix))
  }
  async function* stdin(): AsyncIterable<Uint8Array> {
    reads.push('stdin')
    yield await gzip(enc.encode('hello'))
  }
  const paths = ['/a/bad.gz', '/b/missing.gz', '-'].map((p) => PathSpec.fromStrPath(p))
  const [body, io] = await decompressInputs(paths, read, { stdin: stdin(), toStdout: true })
  expect(await materialize(body)).toEqual(enc.encode(suffix === null ? '' : 'hello'))
  expect(reads).toEqual(['/a/bad.gz'])
  expect(io.exitCode).toBe(1)
  expect(text(io.stderr)).toBe('\ngzip: /a/bad.gz: unexpected end of file\n')
})

describe('the names gzip opens', () => {
  // gzip 1.13 opens the name, then the name with each suffix, and names the
  // -S one when every open misses.
  it.each([
    ['.gz', ['/d/x', '/d/x.gz', '/d/x.z', '/d/x-z', '/d/x.Z'], 'x.gz'],
    ['.y', ['/d/x', '/d/x.y', '/d/x.gz', '/d/x.z', '/d/x-z', '/d/x.Z'], 'x.y'],
  ])('retries a missing name with each suffix under -S %s', async (suffix, tried, shown) => {
    const { reads, read, options } = backend(new Map())
    const [body, io] = await decompressInputs([typed('/d/x', 'x')], read, {
      stdin: null,
      toStdout: true,
      suffix,
      ...options,
    })
    expect(await materialize(body)).toEqual(new Uint8Array())
    expect(reads).toEqual(tried)
    expect([io.exitCode, text(io.stderr)]).toEqual([
      1,
      `gzip: ${shown}: No such file or directory\n`,
    ])
  })

  it('does not retry a name with a known suffix', async () => {
    const { reads, read, options } = backend(new Map())
    const [, io] = await decompressInputs([typed('/d/x.GZ', 'x.GZ')], read, {
      stdin: null,
      ...options,
    })
    expect(reads).toEqual(['/d/x.GZ'])
    expect(text(io.stderr)).toBe('gzip: x.GZ: No such file or directory\n')
  })

  it('tries the suffixes themselves for the empty name', async () => {
    const reads: string[] = []
    // eslint-disable-next-line require-yield
    async function* read(path: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      reads.push(path.rawPath)
      throw enoent(path)
    }
    const empty = new PathSpec({
      virtual: '/d',
      directory: '/',
      vfsPath: 'd',
      rawPath: '',
      walkError: 'ENOENT',
    })
    const [, io] = await decompressInputs([empty], read, {
      stdin: null,
      ...backend(new Map()).options,
    })
    expect(reads).toEqual(['', '.gz', '.z', '-z', '.Z'])
    expect(text(io.stderr)).toBe('gzip: .gz: No such file or directory\n')
  })
})

describe('to stdout', () => {
  it('silences a directory warning under quiet but keeps exit 2', async () => {
    const { read, options } = backend(new Map())
    const [body, io] = await decompressInputs([PathSpec.fromStrPath('/d/dir')], read, {
      stdin: null,
      toStdout: true,
      quiet: true,
      ...options,
    })
    expect(await materialize(body)).toEqual(new Uint8Array())
    expect([text(io.stderr), io.exitCode]).toEqual([null, 2])
  })

  it.each([
    ['one byte', enc.encode('\x1f'), '\x1f'],
    ['trailing zeros', cat(HELLO, new Uint8Array(2)), 'hello\0\0'],
  ])('copies what is not gzip under -f: %s', async (_name, data, out) => {
    const { read, options } = backend(new Map([['/d/f', data]]))
    const [body, io] = await decompressInputs([PathSpec.fromStrPath('/d/f')], read, {
      stdin: null,
      toStdout: true,
      force: true,
      ...options,
    })
    expect([dec.decode(await materialize(body)), io.exitCode, text(io.stderr)]).toEqual([
      out,
      0,
      null,
    ])
  })
})

it.each(['', '.' + 'a'.repeat(30)])('refuses the -S suffix %j before any input', async (suffix) => {
  const { reads, read, options } = backend(new Map([['/d/x.gz', HELLO]]))
  const [, io] = await decompressInputs([PathSpec.fromStrPath('/d/x.gz')], read, {
    stdin: null,
    suffix,
    ...options,
  })
  expect(reads).toEqual([])
  expect([io.exitCode, text(io.stderr)]).toEqual([1, `gzip: invalid suffix '${suffix}'\n`])
})

it.each([
  ['a.GZ', '.gz', '.GZ'],
  ['a.Tgz', '.gz', '.Tgz'],
  ['a_z', '.gz', '_z'],
  ['.gz', '.gz', null],
  ['a.xy', '.XY', '.xy'],
])('reads the suffix of %s under -S %s as %s', (name, suffix, found) => {
  expect(gzipSuffix(name, suffix)).toBe(found)
})

it.each([
  ['.' + 'a'.repeat(29), false],
  ['.' + 'a'.repeat(30), true],
])('takes a -S suffix of one to thirty bytes: %j', (suffix, refused) => {
  expect(suffixRefusal(suffix) !== null).toBe(refused)
})

it.each([
  [18, 41, 24, '  5.6%'],
  [400, 351, 0, ' 12.2%'],
  [400, 349, 0, ' 12.8%'],
  [0, 22, 20, '  0.0%'],
  [1, 23, 20, '-200.0%'],
])('the ratio rounds a tie to even as printf does: %i %i %i', (size, compressed, header, shown) => {
  expect(gzipRatio(size, compressed, header)).toBe(shown)
})

it('a listing totals only once a row was printed', async () => {
  const { read, options } = backend(
    new Map([
      ['/d/a.gz', HELLO],
      ['/d/bad.gz', enc.encode('junk')],
    ]),
  )
  const bad = PathSpec.fromStrPath('/d/bad.gz')
  let [out, io] = await listInputs([bad, bad], read, { stdin: null, stat: options.stat })
  expect([text(out), io.exitCode]).toEqual(['', 1])
  ;[out, io] = await listInputs([PathSpec.fromStrPath('/d/a.gz'), bad], read, {
    stdin: null,
    stat: options.stat,
  })
  const rows = (text(out) ?? '').split('\n')
  expect(rows[1]?.split(/ +/).filter(Boolean)).toEqual(['25', '5', '-40.0%', '/d/a'])
  expect(rows[2]?.split(/ +/).filter(Boolean)).toEqual(['25', '5', '-400.0%', '(totals)'])
  expect(text(io.stderr)).toBe('\ngzip: /d/bad.gz: not in gzip format\n')
})

it('gzip -l checks the compressed body and trailer', async () => {
  const archive = await gzip(new Uint8Array(1024 * 1024).fill(97), '', 0)
  const damaged = archive.slice()
  const middle = damaged.indexOf(97, Math.floor(damaged.length / 2))
  expect(middle).toBeGreaterThan(0)
  damaged[middle] = 98
  const ram = new RAMVFS()
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
  try {
    await ram.write(PathSpec.fromStrPath('/good.gz'), archive)
    const good = await ws.shell('gzip -l /data/good.gz')
    expect(good.exitCode).toBe(0)
    expect(dec.decode(good.stderr)).toBe('')
    expect(dec.decode(good.stdout).split('\n')[1]?.trim().split(/ +/)).toEqual([
      String(archive.length),
      '1048576',
      '-0.0%',
      '/data/good',
    ])
    for (const [name, data, reason] of [
      ['damaged.gz', damaged, 'invalid compressed data--crc error'],
      ['truncated.gz', archive.subarray(0, -4), 'unexpected end of file'],
    ] as const) {
      await ram.write(PathSpec.fromStrPath(`/${name}`), data)
      const result = await ws.shell(`gzip -l /data/${name}`)
      expect(result.exitCode).toBe(1)
      expect(dec.decode(result.stdout)).toBe('')
      expect(dec.decode(result.stderr)).toBe(`\ngzip: /data/${name}: ${reason}\n`)
    }
  } finally {
    await ws.close()
  }
})

it('gzip -l uses the last member size on files and stdin', async () => {
  const archive = cat(HELLO, await gzip(enc.encode('x')))
  const ram = new RAMVFS()
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
  try {
    await ram.write(PathSpec.fromStrPath('/concat.gz'), archive)
    for (const [line, name] of [
      ['gzip -l /data/concat.gz', '/data/concat'],
      ['cat /data/concat.gz | gzip -l', 'stdout'],
    ] as const) {
      const result = await ws.shell(line)
      expect(result.exitCode).toBe(0)
      expect(dec.decode(result.stderr)).toBe('')
      expect(dec.decode(result.stdout).split('\n')[1]?.trim().split(/ +/)).toEqual([
        '46',
        '1',
        '-4500.0%',
        name,
      ])
    }
  } finally {
    await ws.close()
  }
})

it('-N restores the stored name and time', async () => {
  const stored = await gzip(enc.encode('hi\n'), 'orig.txt')
  stored.set([0x44, 0x43, 0x6d, 0x38], 4)
  const { read, options } = backend(new Map([['/d/x.gz', stored]]))
  const attrs: [string, unknown][] = []
  const [, io] = await decompressInputs([PathSpec.fromStrPath('/d/x.gz')], read, {
    stdin: null,
    restore: true,
    verbose: true,
    setAttrs: (path, fields) => {
      attrs.push([path.virtual, fields])
      return Promise.resolve()
    },
    ...options,
  })
  expect(io.exitCode).toBe(0)
  expect(attrs).toEqual([['/d/orig.txt', { mtime: '1999-12-31T23:59:00Z' }]])
  expect(text(io.stderr)).toMatch(/^\/d\/x\.gz:\t.* -- replaced with \/d\/orig\.txt\n$/)
})

// Outputs from gzip 1.13, bzip2 1.0.8 and xz 5.8.1 (debian:stable-slim), each
// line in a fresh directory. Mirrors test_decompress.py.
it.each([
  [
    "printf 'hello\\n' > f; gzip f; gunzip -v f.gz 2>&1 | sed 's/[0-9.]*%/N%/'; cat f",
    'f.gz:\t-N% -- replaced with f\nhello\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; gunzip -l f.gz | tail -1 | awk '{print $1, $2, $4}'",
    '28 6 f\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; gunzip -t f.gz; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'not gzip\\n' > f.gz; gunzip f.gz; echo rc=$?",
    'rc=1\n',
    '\ngzip: f.gz: not in gzip format\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gunzip f; echo rc=$?",
    'rc=2\n',
    'gzip: f: unknown suffix -- ignored\n',
    0,
  ],
  [
    'mkdir d; printf a > d/x; gzip d/x; gunzip d; echo rc=$?',
    'rc=2\n',
    'gzip: d is a directory -- ignored\n',
    0,
  ],
  ['mkdir -p d/e; printf a > d/e/x; gzip -r d; gunzip -r d; ls -R d', 'd:\ne\n\nd/e:\nx\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; gunzip -c f.gz; ls", 'hello\nf.gz\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip -k f; gunzip f.gz; echo rc=$?",
    'rc=2\n',
    'gzip: f already exists;\tnot overwritten\n',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -k f; gunzip -f f.gz; echo rc=$?; cat f", 'rc=0\nhello\n', '', 0],
  ["printf 'hello\\n' > f; gzip -S .x f; gunzip -S .x f.x; cat f", 'hello\n', '', 0],
  ['gunzip nope.gz; echo rc=$?', 'rc=1\n', 'gzip: nope.gz: No such file or directory\n', 0],
  ["printf 'hello\\n' > f; gzip f; zcat f.gz", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip -k f; gunzip -k f.gz 2>&1; ls",
    'gzip: f already exists;\tnot overwritten\nf\nf.gz\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; printf 'x' >> f.gz; gunzip f.gz; echo rc=$?",
    'rc=1\n',
    '\ngzip: f.gz: unexpected end of file\n',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; mv f.gz f.tgz; gunzip f.tgz; ls", 'f.tar\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; gunzip -q -t f.gz; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'hello\\n' > f; bzip2 f; bunzip2 -v f.bz2 2>&1; cat f",
    '  f.bz2:   done\nhello\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; bzip2 f; bunzip2 -t f.bz2; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'nope' > f.bz2; bunzip2 f.bz2; echo rc=$?",
    'rc=2\n',
    'bunzip2: f.bz2 is not a bzip2 file.\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; bzip2 -k f; bunzip2 f.bz2; echo rc=$?",
    'rc=1\n',
    'bunzip2: Output file f already exists.\n',
    0,
  ],
  [
    "printf 'nope' > f.xz; unxz f.xz; echo rc=$?",
    'rc=1\n',
    'unxz: f.xz: File format not recognized\n',
    0,
  ],
  ["printf 'hello\\n' > f; xz -k f; unxz f.xz; echo rc=$?", 'rc=1\n', 'unxz: f: File exists\n', 0],
  ["printf 'hello\\n' > f; gzip f; gunzip -N f.gz; ls", 'f\n', '', 0],
  [
    "printf 'hello\\n' > f; ln -s f l.gz; gunzip l.gz; echo rc=$?",
    'rc=1\n',
    'gzip: l.gz: Too many levels of symbolic links\n',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; gunzip -tv f.gz; echo rc=$?", 'rc=0\n', 'f.gz:\t OK\n', 0],
  ["printf 'hello\\n' > f; gzip f; gunzip -tv < f.gz; echo rc=$?", 'rc=0\n', ' OK\n', 0],
  [
    "printf 'hello\\n' > f; gzip f; gunzip -v f.gz 2>&1 | sed 's/[0-9.-]*%/N%/'",
    'f.gz:\tN% -- replaced with f\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -N f; mv f.gz g.gz; gunzip -N g.gz; ls", 'f\n', '', 0],
  [
    "printf 'hello\\n' > f; touch -d '2000-01-02 03:04:05' f; gzip -N f; gunzip -N f.gz; TZ=UTC ls -l --time-style=+%F f | awk '{print $6, $7}'",
    '2000-01-02 f\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip -n f; mv f.gz g.gz; gunzip -N g.gz; ls", 'g\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip f; mv f.gz f.zz; gunzip -v f.zz; echo rc=$?",
    'rc=2\n',
    'gzip: f.zz: unknown suffix -- ignored\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; mv f.gz f; gunzip f; echo rc=$?; ls",
    'rc=2\nf\n',
    'gzip: f: unknown suffix -- ignored\n',
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/e/x; gzip -r d; chmod 000 d/e 2>/dev/null; gunzip -r d; echo rc=$?; ls -R d',
    'rc=0\nd:\ne\n\nd/e:\nx\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; gunzip -lq f.gz | wc -l", '1\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip f; printf 'garbage' >> f.gz; gunzip -t f.gz; echo rc=$?",
    'rc=2\n',
    '\ngzip: f.gz: decompression OK, trailing garbage ignored\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; printf 'garbage' >> f.gz; gunzip -c f.gz; echo rc=$?",
    'hello\nrc=2\n',
    '\ngzip: f.gz: decompression OK, trailing garbage ignored\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; head -c 20 f.gz > cut.gz; gunzip -c cut.gz; echo rc=$?",
    'hello\nrc=1\n',
    '\ngzip: cut.gz: unexpected end of file\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; head -c 20 f.gz > cut.gz; gunzip cut.gz; echo rc=$?; ls",
    'rc=1\ncut.gz\nf.gz\n',
    '\ngzip: cut.gz: unexpected end of file\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; head -c 20 f.gz > cut.gz; gunzip -t cut.gz; echo rc=$?",
    'rc=1\n',
    '\ngzip: cut.gz: unexpected end of file\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip -c f > a.gz; gzip -c f >> a.gz; gunzip -c a.gz",
    'hello\nhello\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip -c f > a.gz; gzip -c f >> a.gz; gunzip -l a.gz | awk 'NR==2{print $2}'",
    '6\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; gunzip -c f.gz - < f.gz", 'hello\nhello\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; gunzip -f -c f.gz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; cp f.gz g.gz; gunzip f.gz g.gz; ls", 'f\ng\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip f; printf 'x' > f; gunzip f.gz < /dev/null; echo rc=$?; cat f",
    'rc=2\nx',
    'gzip: f already exists;\tnot overwritten\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; printf 'x' > f; gunzip -f f.gz; echo rc=$?; cat f",
    'rc=0\nhello\n',
    '',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; ln -s f.gz l.gz; gunzip -f l.gz; echo rc=$?; ls",
    'rc=0\nf.gz\nl\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; gunzip -S .gz -c f.gz", 'hello\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; gunzip --suffix=gz -c f.gz", 'hello\n', '', 0],
  [
    "printf 'hello\\n' > f; gzip f; gunzip -q f.gz.bogus; echo rc=$?",
    'rc=1\n',
    'gzip: f.gz.bogus.gz: No such file or directory\n',
    0,
  ],
  [
    "printf 'hello\\n' > f.tgz; gunzip f.tgz; echo rc=$?",
    'rc=1\n',
    '\ngzip: f.tgz: not in gzip format\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; gzip f; mv f.gz f.tgz; gunzip -v f.tgz 2>&1 | sed 's/[0-9.-]*%/N%/'; ls",
    'f.tgz:\tN% -- replaced with f.tar\nf.tar\n',
    '',
    0,
  ],
  ["printf 'hello\\n' > f; gzip f; mv f.gz f.taz; gunzip f.taz; ls", 'f.tar\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; mv f.gz f.z; gunzip f.z; ls", 'f\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; mv f.gz f-gz; gunzip f-gz; ls", 'f\n', '', 0],
  ["printf 'hello\\n' > f; gzip f; mv f.gz f_z; gunzip f_z; ls", 'f\n', '', 0],
  ["printf 'hello\\n' > f; bzip2 f; bunzip2 -tv f.bz2; echo rc=$?", 'rc=0\n', '  f.bz2:   ok\n', 0],
  [
    "printf 'hello\\n' > f; bzip2 f; bunzip2 -c f.bz2 nope.bz2; echo rc=$?",
    'hello\nrc=1\n',
    "bunzip2: Can't open input file nope.bz2: No such file or directory.\n",
    0,
  ],
  ["printf 'hello\\n' > f; bzip2 f; mv f.bz2 f.tbz2; bunzip2 f.tbz2; ls", 'f.tar\n', '', 0],
  [
    "printf 'hello\\n' > f; bzip2 f; mv f.bz2 f.bogus; bunzip2 f.bogus; echo rc=$?; ls",
    'rc=0\nf.bogus.out\n',
    "bunzip2: Can't guess original name for f.bogus -- using f.bogus.out\n",
    0,
  ],
  [
    "printf 'hello\\n' > f; bzip2 f; head -c 20 f.bz2 > cut.bz2; bunzip2 -t cut.bz2; echo rc=$?",
    'rc=2\n',
    "bunzip2: cut.bz2: file ends unexpectedly\n\nYou can use the `bzip2recover' program to attempt to recover\ndata from undamaged sections of corrupted files.\n\n",
    0,
  ],
  ["printf 'hello\\n' > f; xz f; unxz -t f.xz; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'hello\\n' > f; xz f; mv f.xz f.txz; unxz f.txz; ls", 'f.tar\n', '', 0],
  [
    "printf 'hello\\n' > f; xz f; mv f.xz f.bogus; unxz f.bogus; echo rc=$?",
    'rc=2\n',
    'unxz: f.bogus: Filename has an unknown suffix, skipping\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; xz f; head -c 20 f.xz > cut.xz; unxz -t cut.xz; echo rc=$?",
    'rc=1\n',
    'unxz: cut.xz: Unexpected end of input\n',
    0,
  ],
  [
    "printf 'hello\\n' > f; xz f; unxz -c f.xz nope.xz; echo rc=$?",
    'hello\nrc=1\n',
    'unxz: nope.xz: No such file or directory\n',
    0,
  ],
  ['printf a > x; gunzip -v x; echo rc=$?', 'rc=2\n', 'gzip: x: unknown suffix -- ignored\n', 0],
  ['printf a > x; gunzip x; echo rc=$?', 'rc=2\n', 'gzip: x: unknown suffix -- ignored\n', 0],
  ['printf a > f; gzip f; mv f.gz g.gz; gunzip -N g.gz; echo rc=$?; ls', 'rc=0\nf\n', '', 0],
  ['printf a > f; gzip f; mv f.gz g.gz; gunzip -n g.gz; echo rc=$?; ls', 'rc=0\ng\n', '', 0],
  [
    "printf a > f; touch -d 2001-02-03 f; gzip f; gunzip -N f.gz; echo rc=$?; ls -l --time-style=+%F f | cut -d' ' -f6-",
    'rc=0\n2001-02-03 f\n',
    '',
    0,
  ],
  [
    "printf a > f; touch -d 2001-02-03 f; gzip f; touch -d 2005-01-01 f.gz; gunzip -n f.gz; echo rc=$?; ls -l --time-style=+%F f | cut -d' ' -f6-",
    'rc=0\n2005-01-01 f\n',
    '',
    0,
  ],
  [
    'printf a > f; gzip f; head -c 10 f.gz > g.gz; gunzip -c g.gz; echo rc=$?',
    'rc=1\n',
    '\ngzip: g.gz: unexpected end of file\n',
    0,
  ],
  [
    'printf a > f; gzip f; head -c 10 f.gz > g.gz; gunzip g.gz; echo rc=$?; ls',
    'rc=1\nf.gz\ng.gz\n',
    '\ngzip: g.gz: unexpected end of file\n',
    0,
  ],
  [
    'printf a > f; gzip f; head -c 10 f.gz > g.gz; gunzip -t g.gz; echo rc=$?',
    'rc=1\n',
    '\ngzip: g.gz: unexpected end of file\n',
    0,
  ],
  [
    'printf a > f; gzip f; printf junk >> f.gz; gunzip -c f.gz; echo rc=$?',
    'arc=2\n',
    '\ngzip: f.gz: decompression OK, trailing garbage ignored\n',
    0,
  ],
  [
    'printf a > f; gzip f; printf junk >> f.gz; gunzip -tv f.gz; echo rc=$?',
    'rc=2\n',
    'f.gz:\t\ngzip: f.gz: decompression OK, trailing garbage ignored\n OK\n',
    0,
  ],
  [
    "printf a > f; gzip f; gunzip -lv f.gz | sed 's/  *[0-9a-f]\\{8\\} .*:[0-9][0-9]  */ X /'; echo rc=$?",
    'method  crc     date  time           compressed        uncompressed  ratio uncompressed_name\ndefla X 23                   1 -200.0% f\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; gzip -r d; gunzip -rv d 2>&1 | sed 's/[0-9.]*%/N%/'; echo rc=$?; ls d",
    'd/f.gz:\t-N% -- replaced with d/f\nrc=0\nf\n',
    '',
    0,
  ],
  [
    "printf a > f; gzip f; gunzip -S .gz -v f.gz 2>&1 | sed 's/[0-9.]*%/N%/'; echo rc=$?",
    'f.gz:\t-N% -- replaced with f\nrc=0\n',
    '',
    0,
  ],
  ['printf a > f; gzip -S .z f; gunzip -S .z f.z; echo rc=$?; ls', 'rc=0\nf\n', '', 0],
  ["printf a > f; gzip f; gunzip -S '' f.gz; echo rc=$?", 'rc=1\n', "gzip: invalid suffix ''\n", 0],
])('answers %s as gzip, bzip2 and xz do', async (line, stdout, stderr, status) => {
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

// Outputs from gzip 1.13 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_gunzip.py.
it.each([
  [
    [
      ['write', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a | gzip > d/f.gz; gunzip d/f.gz; echo rc=$?; ls d',
    'rc=1\nf.gz\n',
    '\ngzip: d/f: Permission denied\n',
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['stat', '/d/f.gz', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > d/f; gzip d/f; test -e .arm; gunzip -r d; echo rc=$?',
    'rc=1\n',
    'gzip: d: Permission denied\n',
    0,
  ],
  [
    [
      ['readdir', '/d/e', 'EACCES'],
      ['read_tree', '/d/e', 'EACCES'],
      ['stat', '/d/e/g.gz', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir -p d/e; printf a > d/f; printf b > d/e/g; gzip d/f d/e/g; test -e .arm; gunzip -r d; echo rc=$?; ls d',
    'rc=1\ne\nf\n',
    'gzip: d/e: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/f.gz', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; gzip f; test -e .arm; gunzip -l f.gz; echo rc=$?',
    'rc=1\n',
    'gzip: f.gz: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/f.gz', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; gzip f; test -e .arm; gunzip -t f.gz; echo rc=$?',
    'rc=1\n',
    'gzip: f.gz: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/f.gz', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; gzip f; test -e .arm; gunzip -c f.gz; echo rc=$?',
    'rc=1\n',
    'gzip: f.gz: Permission denied\n',
    0,
  ],
  [
    [
      ['unlink', '/f.gz', 'EACCES'],
      ['create', '/f', 'EACCES'],
      ['write', '/f', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; gzip f; test -e .arm; gunzip f.gz; echo rc=$?; ls',
    'rc=1\nf.gz\n',
    '\ngzip: f: Permission denied\n',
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

// The walk alone: a mount this deep would spend the test on its listings.
it('walks deeper than the stack', async () => {
  const leaf = '/deep' + '/d'.repeat(1100)
  const said: string[] = []
  const found: [string, boolean][] = []
  const files = walked([PathSpec.fromStrPath('/deep')], (line) => said.push(line), {
    recursive: true,
    stat: (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual,
          type: path.virtual === `${leaf}/f` ? FileType.FILE : FileType.DIRECTORY,
        }),
      ),
    readdir: (path) => Promise.resolve([`${path.virtual}/${path.virtual === leaf ? 'f' : 'd'}`]),
  })
  for await (const [path, below] of files) found.push([path.virtual, below])
  expect(found).toEqual([[`${leaf}/f`, true]])
  expect(said).toEqual([])
})
