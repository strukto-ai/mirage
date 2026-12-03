import { expect, it } from 'vitest'
import { MountMode } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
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
