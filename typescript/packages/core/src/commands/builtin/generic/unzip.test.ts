import { expect, it } from 'vitest'
import { fsError } from '../../../errors/fs.ts'
import type { ByteSource } from '../../../io/types.ts'
import { type FileStat, MountMode, type PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { Handed } from '../../../vfs/types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../test-utils.ts'

const DEC = new TextDecoder()

async function shell(line: string): Promise<[number, string, string]> {
  const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      "cd /data && printf '1\\n' > a; mkdir d; printf '1\\n' > d/a; printf '2\\n' > d/b; " + line,
    )
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  } finally {
    await ws.close()
  }
}

const ROWS: [string, string, [number, string, string]][] = [
  ['junk_paths', 'zip -q z.zip d/a; unzip -qj z.zip -d o; ls o', [0, 'a\n', '']],
  [
    'lower_names',
    'mkdir U; echo 1 > U/F; zip -q z.zip U/F; unzip -qLL z.zip -d o; ls o o/u',
    [0, 'o:\nu\n\no/u:\nf\n', ''],
  ],
  [
    'ignore_case',
    'zip -q z.zip d/a; unzip -qC z.zip D/A -d o; echo rc=$?; cat o/d/a',
    [0, 'rc=0\n1\n', ''],
  ],
  ['comment', 'zip -q z.zip d/a; echo c | zip -zq z.zip; unzip -qz z.zip', [0, 'c\n', '']],
  [
    'update_keeps_newer',
    'zip -q z.zip d/a; mkdir -p o/d; echo NEW > o/d/a; touch -d 2030-01-01T00:00:00Z o/d/a; unzip -qu z.zip -d o; cat o/d/a',
    [0, 'NEW\n', ''],
  ],
]

it.each(ROWS)('unzip option %s', async (_name, line, expected) => {
  expect(await shell(line)).toEqual(expected)
})

class VersionedArchiveVFS extends RAMVFS {
  override pinsRanges(): boolean {
    return true
  }

  readonly reads: [number | null, string | undefined][] = []

  constructor(
    archive: Uint8Array,
    private readonly stale: boolean,
  ) {
    super()
    this.store.files.set('/archive.zip', archive)
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    return (await super.stat(path)).with({ fingerprint: 'archive-version' })
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push([size, handed?.version])
    if (this.stale && this.reads.length > 1)
      throw fsError(path, 'EIO', 'archive changed after stat')
    return super.read(path, handed, offset, size)
  }
}

async function archiveWithComment(commentSize: number): Promise<Uint8Array> {
  const seed = new RAMVFS()
  seed.store.files.set('/member.bin', new Uint8Array(256 * 1024))
  const ws = new Workspace({ '/m': seed }, { mode: MountMode.WRITE })
  try {
    const made = await ws.shell('cd /m && zip -0q archive.zip member.bin')
    expect(made.exitCode).toBe(0)
    const archive = seed.store.files.get('/archive.zip')
    if (archive === undefined) throw new Error('zip did not create the test archive')
    const body = new Uint8Array(archive.length + commentSize)
    body.set(archive)
    body.fill(67, archive.length)
    new DataView(body.buffer).setUint16(archive.length - 2, commentSize, true)
    return body
  } finally {
    await ws.close()
  }
}

it.each([
  [0, false],
  [65535, false],
  [65535, true],
] as const)(
  'lists versioned archive metadata with a %i-byte comment and stale=%s',
  async (commentSize, stale) => {
    const body = await archiveWithComment(commentSize)
    const vfs = new VersionedArchiveVFS(body, stale)
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.READ })
    try {
      const io = await ws.shell('unzip -l /m/archive.zip')
      const stdout = DEC.decode(io.stdout)
      const stderr = DEC.decode(io.stderr)
      expect(vfs.reads.length).toBeGreaterThan(0)
      expect(
        vfs.reads.every(([size, version]) => size !== null && version === 'archive-version'),
      ).toBe(true)
      expect(vfs.reads.reduce((total, [size]) => total + (size ?? 0), 0)).toBeLessThan(
        body.length / 2,
      )
      if (stale) {
        expect([io.exitCode, stdout]).toEqual([9, ''])
        expect(stderr).toContain('Input/output error')
      } else {
        expect([io.exitCode, stderr]).toEqual([0, ''])
        expect(stdout).toContain('member.bin')
        if (commentSize > 0) expect(stdout).toContain('C'.repeat(commentSize))
      }
    } finally {
      await ws.close()
    }
  },
)

it('tries the suffix when policy denies the initial archive range', async () => {
  const vfs = new VersionedArchiveVFS(await archiveWithComment(0), false)
  vfs.store.files.set('/archive', new Uint8Array(128 * 1024))
  const ws = new Workspace(
    { '/m': vfs },
    {
      policies: [
        {
          preVfs(ctx) {
            return ctx.call.name === 'read' && ctx.path.virtual === '/m/archive'
              ? { kind: 'deny', reason: 'no reads' }
              : null
          },
        },
      ],
    },
  )
  try {
    const result = await ws.shell('unzip -l /m/archive')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toContain('member.bin')
    expect(DEC.decode(result.stderr)).toContain('Permission denied')
    expect(vfs.reads).toEqual([[null, undefined]])
  } finally {
    await ws.close()
  }
})

// Outputs from UnZip 6.00 (Info-ZIP) (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_unzip.py.
it.each([
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; unzip f; echo rc=$?",
    'rc=9\n',
    'error:  cannot open zipfile [ f ]\n        Permission denied\nunzip:  cannot find or open f, f.zip or f.ZIP.\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; unzip -l f; echo rc=$?",
    'rc=9\n',
    'error:  cannot open zipfile [ f ]\n        Permission denied\nunzip:  cannot find or open f, f.zip or f.ZIP.\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; unzip -p f; echo rc=$?",
    'rc=9\n',
    'error:  cannot open zipfile [ f ]\n        Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; unzip -q f; echo rc=$?",
    'rc=9\n',
    'error:  cannot open zipfile [ f ]\n        Permission denied\nunzip:  cannot find or open f, f.zip or f.ZIP.\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; unzip -t f; echo rc=$?",
    'error:  cannot open zipfile [ f ]\n        Permission denied\nunzip:  cannot find or open f, f.zip or f.ZIP.\nrc=9\n',
    '',
    0,
  ],
  [
    [['read', '/f.zip', 'EACCES']],
    "printf 'a\\n' > f.zip; unzip f; echo rc=$?",
    'rc=9\n',
    'error:  cannot open zipfile [ f.zip ]\n        Permission denied\nunzip:  cannot find or open f, f.zip or f.ZIP.\n',
    0,
  ],
  [
    [
      ['read', '/f.zip', 'EACCES'],
      ['read', '/f', 'EACCES'],
    ],
    "printf 'x\\n' > f; printf 'x\\n' > f.zip; unzip f; echo rc=$?",
    'rc=9\n',
    'error:  cannot open zipfile [ f ]\n        Permission denied\nerror:  cannot open zipfile [ f.zip ]\n        Permission denied\nunzip:  cannot find or open f, f.zip or f.ZIP.\n',
    0,
  ],
  [
    [
      ['write', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
    ],
    'printf a > f; zip -q t.zip f; mkdir d; unzip -q t.zip -d d; echo rc=$?',
    'rc=50\n',
    'error:  cannot create d/f\n        Permission denied\n',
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
