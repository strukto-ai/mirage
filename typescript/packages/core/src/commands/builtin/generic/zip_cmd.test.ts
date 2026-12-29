import { expect, it } from 'vitest'
import type { ByteSource } from '../../../io/types.ts'
import { MountMode, type PathSpec } from '../../../types.ts'
import type { Handed } from '../../../vfs/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../test-utils.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

// A RAM mount whose read of `stall` hands out a byte, then waits until the
// read is withdrawn, as a slow store holds a read open.
class Stalled extends RAMVFS {
  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('/stall')) return held(signal)
    return super.read(path, handed, offset, size, signal)
  }
}

async function* held(signal?: AbortSignal): AsyncIterable<Uint8Array> {
  yield ENC.encode('x')
  await new Promise<void>((resolve) => {
    signal?.addEventListener('abort', () => {
      resolve()
    })
  })
}

// Poll until `done` holds, a bounded wait on the store rather than a sleep.
async function until(done: () => boolean): Promise<void> {
  for (let at = 0; at < 1000 && !done(); at++) await new Promise((r) => setTimeout(r, 10))
}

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

it('preserves binary stdout members on read-only mounts', async () => {
  const data = new RAMVFS()
  const source = new RAMVFS()
  const payload = Uint8Array.of(0, 255, 122, 105, 112, 10)
  const dash = ENC.encode('dash')
  data.loadState({ type: 'ram', files: { '/-': dash } })
  source.loadState({ type: 'ram', files: { '/file.bin': payload } })
  const ws = new Workspace(
    { '/data': data, '/source': source, '/out': [new RAMVFS(), MountMode.WRITE] },
    { mode: MountMode.READ },
  )
  try {
    const direct = await ws.shell('zip -q - /source/file.bin')
    expect([direct.exitCode, DEC.decode(direct.stderr)]).toEqual([0, ''])
    await ws.dispatch('write', '/out/direct.zip', [direct.stdout])
    const member = await ws.shell('unzip -p /out/direct.zip source/file.bin')
    expect(member.exitCode).toBe(0)
    expect(member.stdout).toEqual(payload)

    const piped = await ws.shell(
      'cd /data && set -o pipefail && zip -q - ./- /source/file.bin | cat > /out/piped.zip',
    )
    expect([piped.exitCode, DEC.decode(piped.stderr)]).toEqual([0, ''])
    const names = await ws.shell('unzip -Z1 /out/piped.zip')
    expect([names.exitCode, DEC.decode(names.stdout)]).toEqual([0, '-\nsource/file.bin\n'])
    const members = await ws.shell('unzip -p /out/piped.zip')
    expect(members.exitCode).toBe(0)
    expect(members.stdout).toEqual(Uint8Array.of(...dash, ...payload))

    expect((await ws.shell('test ! -e /-')).exitCode).toBe(0)
    expect(data.getState().files).toEqual({ '/-': dash })
    expect(source.getState().files).toEqual({ '/file.bin': payload })
  } finally {
    await ws.close()
  }
})

const ROWS: [string, string, [number, string, string]][] = [
  [
    'delete',
    'zip -q out.zip d/a d/b; zip -q -d out.zip d/a; echo rc=$?; unzip -Z1 out.zip',
    [0, 'rc=0\nd/b\n', ''],
  ],
  ['junk_paths', 'zip -qj out.zip d/a; unzip -Z1 out.zip', [0, 'a\n', '']],
  [
    'exclude_and_include',
    "zip -q out.zip d/a d/b -x d/b; unzip -Z1 out.zip; rm out.zip; zip -q out.zip d/a d/b -i 'd/b'; unzip -Z1 out.zip",
    [0, 'd/a\nd/b\n', ''],
  ],
  ['names_from_stdin', "printf 'd/a\\n' | zip -q -@ out.zip; unzip -Z1 out.zip", [0, 'd/a\n', '']],
  ['move', 'zip -qm out.zip d/a; echo rc=$?; ls d', [0, 'rc=0\nb\n', '']],
  ['no_directory_entries', 'zip -qrD out.zip d; unzip -Z1 out.zip | sort', [0, 'd/a\nd/b\n', '']],
  [
    'links_in_a_linked_folder',
    'mkdir c; echo c > c/n; ln -s nowhere c/gone; ln -s ../c d/c; ln -s ../d c/back; cd d; mkdir e; ln -s ../../c e/l; zip -r ../o.zip . 2>&1; unzip -p ../o.zip e/l/n',
    [
      0,
      '\tzip warning: name not matched: c/back\n\tzip warning: name not matched: c/gone\n\tzip warning: name not matched: e/l/back\n\tzip warning: name not matched: e/l/gone\n  adding: a (stored 0%)\n  adding: b (stored 0%)\n  adding: c/ (stored 0%)\n  adding: c/n (stored 0%)\n  adding: e/ (stored 0%)\n  adding: e/l/ (stored 0%)\n  adding: e/l/n (stored 0%)\nc\n',
      '',
    ],
  ],
  ['stdout_missing_member', 'zip -q - missing', [12, '', '\nzip error: Nothing to do! (-)\n']],
  [
    'stdout_cannot_delete',
    'zip -qd - a',
    [
      16,
      '',
      "\nzip error: Invalid command arguments (can't use -d, -f, -u, -U, or -g on stdout\n)\n",
    ],
  ],
]

it.each(ROWS)('zip option %s', async (_name, line, expected) => {
  expect(await shell(line)).toEqual(expected)
})

async function mounted(line: string): Promise<[number, string, string]> {
  const ws = new Workspace(
    { '/data/': new RAMVFS(), '/m/': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    const io = await ws.shell(line)
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  } finally {
    await ws.close()
  }
}

it('refuses a mount root named on stdin like an operand', async () => {
  const line = 'cd /data; echo /m | zip -q -@ o.zip; echo rc=$?'
  expect(await mounted(line)).toEqual([
    0,
    'rc=1\n',
    "zip: cannot read '/m': Device or resource busy\n",
  ])
})

it('deletes a member named like a mount root', async () => {
  const line = 'cd /data; echo x > m; zip -q a.zip m; cd /; zip -q -d /data/a.zip m; echo rc=$?'
  expect((await mounted(line))[1]).toBe('rc=0\n')
})

it('carries names on stdin into a zip across mounts', async () => {
  const line =
    'cd /data; echo a > f; echo b > /m/g; echo f | zip -q -@ /data/o.zip /m/g; unzip -Z1 /data/o.zip | sort'
  expect((await mounted(line))[1]).toBe('f\nm/g\n')
})

it('keeps the root refusal for a d inside a temp path', async () => {
  const line = 'zip -r -bd /data/o.zip /m; echo rc=$?'
  expect(await mounted(line)).toEqual([
    0,
    'rc=1\n',
    "zip: cannot read '/m': Device or resource busy\n",
  ])
})

// Outputs from Info-ZIP Zip 3.0 and UnZip 6.00 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_zip.py.
it.each([
  [
    [
      ['read', '/f', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; zip a.zip f; test -e .arm; zip a.zip f; echo rc=$?; unzip -p a.zip',
    '  adding: f (stored 0%)\nupdating: f\n\tzip warning: could not open for reading: f\n\tzip warning: will just copy entry over: f\nrc=18\na',
    'f: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['read', '/h', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; printf c > h; test -e .arm; zip a.zip f g h; echo rc=$?; unzip -Z1 a.zip',
    '  adding: f (stored 0%)\n  adding: g\n\tzip warning: could not open for reading: g\n  adding: h\n\tzip warning: could not open for reading: h\n\nzip warning: Not all files were readable\n  files/entries read:  1 (1 bytes)  skipped:  2 (2 bytes)\nrc=18\nf\n',
    'zip warning: Permission denied\nzip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'head -c 100000 /dev/zero > f; head -c 5000 /dev/zero > g; test -e .arm; zip a.zip f g | tail -2; echo rc=$?',
    'zip warning: Not all files were readable\n  files/entries read:  1 (97K bytes)  skipped:  1 (4.8K bytes)\nrc=0\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'head -c 1023 /dev/zero > f; head -c 1024 /dev/zero > g; test -e .arm; zip a.zip f g | tail -2; echo rc=$?',
    'zip warning: Not all files were readable\n  files/entries read:  1 (0.9K bytes)  skipped:  1 (1.0K bytes)\nrc=0\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'head -c 10240 /dev/zero > f; head -c 1048576 /dev/zero > g; test -e .arm; zip a.zip f g | tail -2; echo rc=$?',
    'zip warning: Not all files were readable\n  files/entries read:  1 (10K bytes)  skipped:  1 (1.0M bytes)\nrc=0\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'head -c 12345678 /dev/zero > f; : > g; test -e .arm; zip a.zip f g | tail -2; echo rc=$?',
    'zip warning: Not all files were readable\n  files/entries read:  1 (11M bytes)  skipped:  1 (0 bytes)\nrc=0\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'head -c 2000000 /dev/zero > f; head -c 1500 /dev/zero > g; test -e .arm; zip a.zip f g | tail -2; echo rc=$?',
    'zip warning: Not all files were readable\n  files/entries read:  1 (1.9M bytes)  skipped:  1 (1.4K bytes)\nrc=0\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'head -c 999 /dev/zero > f; head -c 1000 /dev/zero > g; test -e .arm; zip a.zip f g | tail -2; echo rc=$?',
    'zip warning: Not all files were readable\n  files/entries read:  1 (999 bytes)  skipped:  1 (0.9K bytes)\nrc=0\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; zip -m a.zip f g; echo rc=$?; ls',
    '  adding: f (stored 0%)\n  adding: g\n\tzip warning: could not open for reading: g\n\nzip warning: Not all files were readable\n  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\nrc=18\na.zip\ng\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; zip -q a.zip f g; echo rc=$?; unzip -Z1 a.zip',
    'rc=18\nf\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; zip -v a.zip f g; echo rc=$?',
    '  adding: f\t(in=1) (out=1) (stored 0%)\n  adding: g\n\tzip warning: could not open for reading: g\n\nzip warning: Not all files were readable\n  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\ntotal bytes=1, compressed=1 -> 0% savings\nrc=18\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; zip a.zip f g 2>&1; echo rc=$?',
    '  adding: f (stored 0%)\n  adding: g\nzip warning: Permission denied\n\tzip warning: could not open for reading: g\n\nzip warning: Not all files were readable\n  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\nrc=18\n',
    '',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; zip a.zip f g; echo rc=$?; unzip -Z1 a.zip',
    '  adding: f (stored 0%)\n  adding: g\n\tzip warning: could not open for reading: g\n\nzip warning: Not all files were readable\n  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\nrc=18\nf\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; printf b > g; test -e .arm; zip a.zip g f; echo rc=$?; unzip -Z1 a.zip',
    '  adding: g\n\tzip warning: could not open for reading: g\n  adding: f (stored 0%)\n\nzip warning: Not all files were readable\n  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\nrc=18\nf\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf a > f; zip a.zip f; printf b > g; test -e .arm; zip a.zip g; echo rc=$?; unzip -Z1 a.zip',
    '  adding: f (stored 0%)\n  adding: g\n\tzip warning: could not open for reading: g\n\nzip warning: Not all files were readable\n  files/entries read:  0 (0 bytes)  skipped:  1 (1 bytes)\nrc=18\nf\n',
    'zip warning: Permission denied\n',
    0,
  ],
  [
    [
      ['read', '/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'printf b > g; test -e .arm; zip a.zip g; echo rc=$?; ls',
    '  adding: g\n\tzip warning: could not open for reading: g\n\nzip warning: Not all files were readable\n  files/entries read:  0 (0 bytes)  skipped:  1 (1 bytes)\n\tzip warning: zip file empty\nrc=18\na.zip\ng\n',
    'zip warning: Permission denied\n',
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

it('leaves no temporary file when a zip is aborted partway', async () => {
  const vfs = new Stalled()
  vfs.loadState({
    type: 'ram',
    files: { '/a': ENC.encode('alpha'), '/stall': ENC.encode('slow') },
    dirs: ['/'],
  })
  const names = (): string[] => Object.keys(vfs.getState().files ?? {}).sort()
  const ws = new Workspace({ '/data/': vfs }, { mode: MountMode.WRITE })
  try {
    const abort = new AbortController()
    const run = ws.shell('zip -q /data/z.zip /data/a /data/stall', { signal: abort.signal })
    await until(() => names().length === 3)
    expect(names()[2]).toMatch(/^\/zi/)
    abort.abort()
    await Promise.resolve(run).catch(() => undefined)
    await until(() => names().length === 2)
    expect(names()).toEqual(['/a', '/stall'])
  } finally {
    await ws.close()
  }
})
